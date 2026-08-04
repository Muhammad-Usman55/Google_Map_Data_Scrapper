/**
 * content.js
 * ------------------------------------------------------------------
 * Runs on Google Maps pages. Responsibilities:
 *   1. Auto-scroll the [role="feed"] results panel until all lazy
 *      listings load (end-marker OR stagnant-count fallback).
 *   2. Extract per-listing data from the list cards.
 *   3. Optionally click through into each listing for detail fields
 *      (phone, website, full address, hours, category).
 *   4. Deduplicate on the place URL / embedded place id.
 *   5. Stream progress + results to the background service worker.
 *
 * All selectors come from selectors.js (global `GMS`), loaded first.
 * ------------------------------------------------------------------
 */

'use strict';

/* ============================ State ============================ */

const state = {
  running: false,
  stopRequested: false,
  phase: 'idle',            // idle | scrolling | details | done
  results: new Map(),       // dedupKey -> record
  maxResults: 200,
  detailScrape: false,
  delayMin: 800,            // set from the popup's speed preset
  delayMax: 2000
};

/**
 * Speed presets. "fast" still keeps a floor of 500 ms — going lower
 * dramatically raises the odds of Google rate-limiting the session.
 */
const SPEED_PRESETS = {
  safe:   { min: 1500, max: 3000 },
  normal: { min: 800,  max: 2000 },
  fast:   { min: 500,  max: 1200 }
};

/* ========================= Small utils ========================= */

/** Random human-like delay; range comes from the active speed preset. */
function humanDelay(min = state.delayMin, max = state.delayMax) {
  const ms = min + Math.random() * (max - min);
  return new Promise(resolve => setTimeout(resolve, ms));
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/** Safe querySelector helpers — never throw, return null/'' on miss. */
function q(sel, root = document) {
  try { return root.querySelector(sel); } catch { return null; }
}
function qa(sel, root = document) {
  try { return Array.from(root.querySelectorAll(sel)); } catch { return []; }
}
function txt(el) {
  return el ? (el.textContent || '').trim() : '';
}
function aria(el) {
  return el ? (el.getAttribute('aria-label') || '').trim() : '';
}

/** Parse "1,234" / "1.234" / "1 234" into an integer. */
function parseCount(s) {
  if (!s) return null;
  const n = parseInt(String(s).replace(/[.,\s]/g, ''), 10);
  return Number.isFinite(n) ? n : null;
}

/**
 * Dedup key for a place URL. Prefer the embedded hex place id
 * (0x…:0x…) which survives URL cosmetics; fall back to the pathname
 * up to /data=.
 */
function dedupKey(href) {
  if (!href) return null;
  const id = href.match(GMS.regex.placeId);
  if (id) return id[1].toLowerCase();
  try {
    const u = new URL(href, location.origin);
    return u.pathname.split('/data=')[0];
  } catch {
    return href.split('?')[0];
  }
}

/** Extract lat/lng from the !3d<lat>!4d<lng> pattern in an href. */
function extractLatLng(href) {
  const m = (href || '').match(GMS.regex.latLng);
  return m ? { lat: parseFloat(m[1]), lng: parseFloat(m[2]) } : { lat: null, lng: null };
}

/** Parse a rating badge aria-label like "4.6 stars 1,234 Reviews". */
function parseRatingAria(label) {
  const out = { rating: null, reviewCount: null };
  if (!label) return out;
  const r = label.match(GMS.regex.rating);
  if (r) out.rating = parseFloat(r[1].replace(',', '.'));
  const c = label.match(GMS.regex.reviewCount) || label.match(GMS.regex.reviewCountFallback);
  if (c) out.reviewCount = parseCount(c[1]);
  return out;
}

/* ================== Messaging to background/popup ================== */

function reportProgress(extra = {}) {
  // Fire-and-forget; background persists, popup (if open) live-updates.
  chrome.runtime.sendMessage({
    type: 'SCRAPE_PROGRESS',
    count: state.results.size,
    phase: state.phase,
    running: state.running,
    results: Array.from(state.results.values()),
    ...extra
  }).catch(() => { /* popup/background may be asleep — fine */ });
}

/* ===================== List-card extraction ===================== */

/**
 * Extract what we can from a result card WITHOUT clicking it.
 * `link` is the a[href*="/maps/place/"] anchor; the card is its parent.
 * Every field is optional — a listing missing phone/website/etc. must
 * never crash the scrape.
 */
function extractFromCard(link) {
  const href = link.href || '';
  const key = dedupKey(href);
  if (!key) return null;

  const record = {
    name: aria(link) || null,
    address: null,
    phone: null,
    website: null,
    rating: null,
    reviewCount: null,
    category: null,
    latitude: null,
    longitude: null,
    placeUrl: href.split('&')[0] // strip volatile query params, keep place path
  };

  const { lat, lng } = extractLatLng(href);
  record.latitude = lat;
  record.longitude = lng;

  // The card wrapper is the nearest ancestor that holds the metadata rows.
  const card = link.closest('div[jsaction]') || link.parentElement;
  if (card) {
    // Rating + review count from the badge's aria-label.
    const badge = q(GMS.ratingBadge, card);
    const parsed = parseRatingAria(aria(badge));
    record.rating = parsed.rating;
    record.reviewCount = parsed.reviewCount;

    // Some cards render a "Website" action button — capture it so even
    // fast (list-only) mode gets the site URL when Google shows one.
    const site = q(GMS.cardWebsite, card);
    if (site && site.href) record.website = site.href;

    // Opportunistic category/address parse from metadata rows.
    // Rows typically look like: "Dentist · 123 Mall Road" and
    // "Open ⋅ Closes 9 PM ⋅ 042 111 222 333". FRAGILE (class-based) —
    // detail mode overwrites these with reliable values.
    for (const row of qa(GMS.cardMetaRow, card)) {
      const parts = txt(row).split('·').map(s => s.trim()).filter(Boolean);
      if (parts.length === 0) continue;
      if (!record.category && parts[0] && !/^\d/.test(parts[0]) &&
          !/open|close|24 hours/i.test(parts[0])) {
        record.category = parts[0];
        if (!record.address && parts[1]) record.address = parts.slice(1).join(', ');
      }
      // A part that looks like a phone number.
      if (!record.phone) {
        const tel = parts.find(p => /^\+?[\d\s()-]{7,}$/.test(p));
        if (tel) record.phone = tel;
      }
    }
  }

  return { key, record };
}

/* ======================= Auto-scroll loop ======================= */

/** True if Google rendered its "end of the list" sentence in the feed. */
function endOfListReached(feed) {
  if (q(GMS.endMarker, feed)) return true;
  const feedText = (feed.textContent || '').toLowerCase();
  return GMS.endOfListTexts.some(t => feedText.includes(t));
}

/**
 * Scroll the feed until: maxResults collected, end marker shown,
 * stop requested, or the result count stays stagnant for
 * STAGNANT_LIMIT consecutive scrolls (fallback for when Google
 * doesn't render the end marker).
 */
async function scrollAndCollect() {
  const STAGNANT_LIMIT = 4;
  let stagnantRounds = 0;
  let lastCount = -1;

  const feed = q(GMS.feed);
  if (!feed) {
    throw new Error(
      'Results feed not found. Make sure you are on a Google Maps SEARCH ' +
      'RESULTS page (e.g. search "dentists in Lahore" first).'
    );
  }

  state.phase = 'scrolling';

  while (!state.stopRequested) {
    // Harvest every card currently in the DOM.
    for (const link of qa(GMS.resultLink, feed)) {
      if (state.results.size >= state.maxResults) break;
      try {
        const extracted = extractFromCard(link);
        if (extracted && !state.results.has(extracted.key)) {
          state.results.set(extracted.key, extracted.record);
        }
      } catch {
        // One malformed card must never kill the run.
      }
    }

    reportProgress();

    if (state.results.size >= state.maxResults) break;
    if (endOfListReached(feed)) break;

    // Stagnant-count fallback.
    if (state.results.size === lastCount) {
      stagnantRounds += 1;
      if (stagnantRounds >= STAGNANT_LIMIT) break;
    } else {
      stagnantRounds = 0;
      lastCount = state.results.size;
    }

    // Scroll to the bottom of the feed to trigger lazy loading,
    // then wait a human-like random interval.
    feed.scrollTo({ top: feed.scrollHeight, behavior: 'smooth' });
    await humanDelay();
  }
}

/* ==================== Detail (click-through) ==================== */

/**
 * Resolve the DETAIL pane. A search results page has TWO
 * div[role="main"] panels — the results list and the detail view.
 * Grabbing the first match would return the list (whose h1 is
 * "Results") and every detail field would silently come back empty,
 * so pick the main panel that does NOT contain the results feed.
 */
function getDetailPane() {
  const panes = qa(GMS.detailPane);
  return panes.find(p => !q(GMS.feed, p)) || null;
}

/**
 * Wait until the detail pane shows the listing we just clicked
 * (its h1 matches the expected name), or time out.
 */
async function waitForDetailPane(expectedName, timeoutMs = 8000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (state.stopRequested) return null;
    const pane = getDetailPane();
    const title = pane ? q(GMS.detailTitle, pane) : null;
    if (title && txt(title) &&
        (!expectedName || txt(title).toLowerCase() === expectedName.toLowerCase() ||
         // Google sometimes appends suffixes; accept prefix match as “loaded”.
         txt(title).toLowerCase().startsWith(expectedName.toLowerCase().slice(0, 20)))) {
      // Give the panel a beat to finish rendering its buttons.
      await sleep(400);
      return pane;
    }
    await sleep(300);
  }
  // Timed out — return whatever detail pane exists so we still salvage fields.
  return getDetailPane();
}

/** Read the reliable detail-pane fields into an existing record. */
function extractFromDetailPane(pane, record) {
  if (!pane) return;

  const title = txt(q(GMS.detailTitle, pane));
  if (title) record.name = title;

  const addr = q(GMS.detailAddress, pane);
  if (addr) record.address = aria(addr).replace(GMS.regex.phoneAria, '') || txt(addr) || record.address;

  const site = q(GMS.detailWebsite, pane);
  if (site && site.href) record.website = site.href;

  const phoneBtn = q(GMS.detailPhone, pane);
  if (phoneBtn) {
    // Prefer the tel: URI baked into data-item-id — locale-independent.
    const idMatch = (phoneBtn.getAttribute('data-item-id') || '').match(GMS.regex.phoneItemId);
    record.phone = idMatch
      ? decodeURIComponent(idMatch[1])
      : (aria(phoneBtn).replace(GMS.regex.phoneAria, '') || txt(phoneBtn) || record.phone);
  }

  const cat = q(GMS.detailCategory, pane);
  if (cat) record.category = txt(cat) || record.category;

  // Rating and review count are SEPARATE badges in the current detail DOM
  // ("4.9 stars" + "519 reviews"), so scan them all, first match wins.
  for (const el of qa(GMS.ratingBadge, pane)) {
    const parsed = parseRatingAria(aria(el));
    if (parsed.rating != null && record.rating == null) record.rating = parsed.rating;
    if (parsed.reviewCount != null && record.reviewCount == null) record.reviewCount = parsed.reviewCount;
    if (record.rating != null && record.reviewCount != null) break;
  }

  // The page URL after clicking often carries fresher !3d/!4d coords.
  if (record.latitude == null) {
    const { lat, lng } = extractLatLng(location.href);
    record.latitude = lat;
    record.longitude = lng;
  }
}

/**
 * Click through each collected listing to harvest detail fields.
 * Clicking a card swaps the detail pane while the list stays put,
 * so no back-navigation is needed.
 */
async function scrapeDetails() {
  state.phase = 'details';
  const entries = Array.from(state.results.entries());
  let done = 0;

  for (const [key, record] of entries) {
    if (state.stopRequested) break;

    try {
      // Re-find the anchor by its place id — Google recycles card DOM
      // nodes while scrolling, so stored element refs go stale.
      const link = qa(GMS.resultLink).find(a => dedupKey(a.href) === key);
      if (!link) { done++; continue; }  // scrolled out of the virtual list — skip

      link.scrollIntoView({ block: 'center' });
      await sleep(250);
      link.click();

      const pane = await waitForDetailPane(record.name);
      extractFromDetailPane(pane, record);
    } catch {
      // Never let one listing abort the run.
    }

    done++;
    reportProgress({ detailDone: done, detailTotal: entries.length });
    await humanDelay(); // human-like pause between click-throughs
  }
}

/* ========================= Orchestration ========================= */

async function runScrape(options) {
  if (state.running) return;

  state.running = true;
  state.stopRequested = false;
  state.results.clear();
  state.maxResults = Math.max(1, parseInt(options.maxResults, 10) || 200);
  state.detailScrape = !!options.detailScrape;

  const preset = SPEED_PRESETS[options.speed] || SPEED_PRESETS.normal;
  state.delayMin = preset.min;
  state.delayMax = preset.max;

  let error = null;
  try {
    await scrollAndCollect();
    if (state.detailScrape && !state.stopRequested) {
      await scrapeDetails();
    }
  } catch (e) {
    error = e.message || String(e);
  }

  state.phase = 'done';
  state.running = false;

  chrome.runtime.sendMessage({
    type: 'SCRAPE_COMPLETE',
    count: state.results.size,
    results: Array.from(state.results.values()),
    stopped: state.stopRequested,
    error
  }).catch(() => {});
}

/* ========================= Message router ========================= */

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  switch (msg.type) {
    case 'START_SCRAPE':
      runScrape(msg.options || {});
      sendResponse({ ok: true });
      break;

    case 'STOP_SCRAPE':
      state.stopRequested = true;
      sendResponse({ ok: true });
      break;

    case 'GET_STATUS':
      sendResponse({
        ok: true,
        running: state.running,
        phase: state.phase,
        count: state.results.size
      });
      break;

    default:
      // Not for us.
      break;
  }
  return false; // all responses are synchronous
});
