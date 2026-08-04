# Google Maps Lead Scraper (Chrome Extension, MV3)

A DOM-only Google Maps scraper — no APIs, no paid services, no libraries.
Given a Maps search results page (e.g. **"dentists in Lahore"**), it auto-scrolls
the results feed until everything lazy-loads, extracts each business, deduplicates
on the place URL, and exports **Excel (.xlsx)** / **CSV** / **JSON**.

## Features

- **Auto-scroll** of the results feed with end-marker detection + stagnant-count fallback
- **Detail mode** — clicks into each listing for phone, website, address, category
- **Excel export** — a real `.xlsx` workbook built entirely client-side (hand-rolled
  ZIP writer + SpreadsheetML, zero libraries); numbers land as native numeric cells
- **CSV / JSON export** — RFC-4180 escaping, UTF-8 BOM for Excel compatibility
- **Results viewer page** — sortable, searchable, filterable table of everything scraped
- **Export filters** — minimum rating, only-with-phone, only-with-website
- **Speed presets** — Safe / Normal / Fast delay ranges (all randomized, human-like)
- **Live toolbar badge** — the extension icon shows the current result count
- **Desktop notification** when a scrape finishes or stops
- **Persistent everything** — results and settings survive popup close and browser restart

## Fields extracted

| Field | List mode | Detail mode |
|---|---|---|
| Name | ✅ (anchor `aria-label`) | ✅ (`h1`) |
| Place URL | ✅ | ✅ |
| Latitude / Longitude | ✅ (`!3d…!4d…` in href) | ✅ |
| Rating / Review count | ✅ (badge `aria-label`) | ✅ |
| Category | ⚠️ best-effort | ✅ |
| Address | ⚠️ best-effort | ✅ (`data-item-id="address"`) |
| Phone | ⚠️ rarely | ✅ (`data-item-id="phone:tel:…"`) |
| Website | ✅ when the card shows a Website button (`a[data-value="Website"]`) | ✅ (`data-item-id="authority"`) |

**Detail mode** (the "Scrape details" checkbox) clicks into every listing after
the scroll phase — much more complete, proportionally slower (~1–2 s per listing
by design, to look human).

## Files

| File | Role |
|---|---|
| `manifest.json` | MV3 manifest — permissions, icons, content script wiring |
| `selectors.js` | **Every** Google Maps selector + parsing regex, in one repairable place |
| `content.js` | Scrolling, extraction, click-through, dedup, speed presets — all DOM work |
| `background.js` | Service worker: persists results, builds XLSX/CSV/JSON (incl. the ZIP writer), applies export filters, badge, notifications, `chrome.downloads` |
| `popup.html` / `popup.js` | Control panel: max results, speed, detail toggle, filters, start/stop, live counter, exports, viewer link |
| `results.html` / `results.js` | Full-page results table: search, sort, filter, clickable links |
| `icons/` | Extension logo (map pin) at 16/32/48/128 px |

## How to load unpacked

1. Open Chrome and go to `chrome://extensions`.
2. Toggle **Developer mode** on (top-right).
3. Click **Load unpacked** and select this folder (`Google_Map_Data_Scrapping`).
4. Pin the extension from the puzzle-piece menu.
5. Go to [google.com/maps](https://www.google.com/maps), search e.g. `dentists in Lahore`,
   and wait for the left-hand results list to appear.
6. Click the extension icon → set **Max results** → click **Start**.
7. Watch the live counter (also shown as a badge on the toolbar icon); press
   **Stop** anytime — partial results are kept.
8. Click **⬇ Excel**, **⬇ CSV**, or **⬇ JSON** to download, or **📋 View results**
   to browse the data in a sortable table first. The export filters (min rating /
   has phone / has website) apply to all three formats.

> Results persist in `chrome.storage.local`, so you can close the popup (or Chrome)
> and export later. **🗑** clears them.

## Known fragility points

1. **Selector drift.** Google ships obfuscated, frequently-rotating class names.
   Everything here prefers roles / `aria-label`s / `data-item-id`s / href patterns,
   but two hooks are class-based and WILL rot first:
   - `cardMetaRow` (`.W4Efsd`) — list-mode category/address parsing. Breaking it
     only degrades fast mode; detail mode is unaffected.
   - `endMarker` (`.HlvSq`) — backed up by a text search *and* the stagnant-count
     fallback, so scrolling still terminates.
   All repairs happen in `selectors.js` only.

2. **Unreliable end-of-list marker.** Google sometimes never renders
   "You've reached the end of the list" (infinite-ish feeds, some locales).
   Mitigation: if the result count doesn't grow for **4 consecutive scrolls**,
   the scroll phase ends. On slow connections this can end a run early —
   raise `STAGNANT_LIMIT` in `content.js` if needed.

3. **Rate limiting / bot detection.** Google throttles or CAPTCHA-gates
   aggressive automation. The extension inserts randomized 800–2000 ms delays
   between scrolls and clicks, but large runs (hundreds of detail click-throughs,
   back-to-back searches) still risk a temporary block. Keep runs modest, space
   them out, and don't run multiple tabs in parallel. If Maps shows a CAPTCHA,
   solve it yourself and pause scraping for a while.

4. **Localization.** Review-count parsing leans on English-ish aria-labels
   ("Reviews"). On non-English Google UIs that field may come back empty;
   phone/website/address use locale-independent `data-item-id` hooks and keep
   working. Extend the regexes in `selectors.js` for other locales.

5. **Virtualized list.** Google recycles card DOM nodes while scrolling, so the
   detail phase re-finds each card by place-id instead of holding element
   references. A card scrolled far out of the virtual window can occasionally be
   skipped (it's logged as done without details).

6. **Match patterns.** Manifest match patterns can't wildcard TLDs. Common
   Google country domains are listed in `manifest.json`; add yours if Maps
   serves you from a different one.

## Legal note

Scraping Google Maps may violate Google's Terms of Service. Use for personal
research at your own risk; be respectful with volume.
