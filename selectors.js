/**
 * selectors.js
 * ------------------------------------------------------------------
 * EVERY Google Maps DOM selector lives in this one file so that when
 * Google inevitably changes its markup, you only have to repair here.
 *
 * Strategy: prefer STABLE hooks —
 *   - ARIA roles            (role="feed", role="main", role="img")
 *   - data-item-id attrs    (data-item-id="address" / "authority" / "phone:tel:…")
 *   - href patterns         (a[href*="/maps/place/"])
 *   - aria-labels           (parsed with regexes, language-tolerant where possible)
 * …and only fall back to obfuscated class names (which rotate often)
 * as a last resort. Fallbacks are listed in priority order; the
 * scraper tries each until one matches.
 *
 * Loaded before content.js (see manifest.json content_scripts order),
 * so `GMS` is a plain global available to the content script.
 * ------------------------------------------------------------------
 */

const GMS = {

  /* ================= RESULTS LIST (left panel) ================= */

  // The scrollable results container. role="feed" has been stable for years.
  feed: 'div[role="feed"]',

  // Anchor of each listing card. The /maps/place/ href pattern is the most
  // durable hook on the page; the aria-label on this anchor is the business name.
  resultLink: 'a[href*="/maps/place/"]',

  // Rating badge inside a card / detail panel. aria-label is like:
  //   "4.6 stars 1,234 Reviews"  (list)  or  "4.6 stars" (detail)
  ratingBadge: 'span[role="img"]',

  // End-of-results marker. Google renders a sentence like
  // "You've reached the end of the list." — the class rotates, so the
  // scraper ALSO does a text search using endOfListTexts below.
  endMarker: '.HlvSq, .PbZDve',
  endOfListTexts: [
    "you've reached the end of the list",
    'end of the list',
    'no results found'
  ],

  // "Website" action button rendered directly on some result cards —
  // lets fast (list-only) mode capture the site URL without clicking in.
  // data-value is an internal attribute and not localized.
  cardWebsite: 'a[data-value="Website"]',

  // Card metadata rows (category · address · hours). CLASS-BASED = FRAGILE.
  // Only used opportunistically for list-mode scraping; detail mode does not
  // rely on it. If this breaks, category/address simply come back empty in
  // fast (list-only) mode.
  cardMetaRow: '.W4Efsd',

  /* ================= DETAIL PANEL (after clicking a card) ================= */

  // Root of the detail pane. CAUTION: on a search results page there are
  // TWO div[role="main"] panels — the results list AND the detail pane —
  // so content.js must pick the one that does NOT contain the feed
  // (see getDetailPane), never just the first match.
  detailPane: 'div[role="main"]',

  // Business name heading (queried WITHIN the resolved detail pane).
  detailTitle: 'h1',

  // data-item-id attributes below are the most stable detail hooks Google has.
  detailAddress: 'button[data-item-id="address"]',
  detailWebsite: 'a[data-item-id="authority"]',
  detailPhone:   'button[data-item-id^="phone"]',       // data-item-id="phone:tel:+92423…"

  // Category chip, e.g. "Dentist". jsaction contains "category".
  detailCategory: 'button[jsaction*="category"]',

  /* ================= REGEXES (kept here: they parse Google's formats) ================= */

  regex: {
    // "4.6 stars 1,234 Reviews" → rating + review count (also matches "4.6 étoiles…" digits).
    rating: /([0-9][.,][0-9])\s/,
    reviewCount: /([\d.,\s]+)\s*review/i,
    reviewCountFallback: /\(([\d.,\s]+)\)/,          // list cards show "(1,234)"

    // Coordinates embedded in every /maps/place/ href: !3d<lat>!4d<lng>
    latLng: /!3d(-?\d+\.?\d*)!4d(-?\d+\.?\d*)/,

    // Stable place identifier inside the href, e.g. 0x3919…:0xabcd… — the best
    // dedup key. Falls back to the URL path if absent.
    placeId: /(0x[0-9a-f]+:0x[0-9a-f]+)/i,

    // "Phone: 042 111 222 333" aria-label → strip the localized prefix.
    phoneAria: /^[^:]*:\s*/,

    // tel: URI inside data-item-id="phone:tel:+9242…"
    phoneItemId: /phone:tel:(.+)$/
  }
};
