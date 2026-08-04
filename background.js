/**
 * background.js  (MV3 service worker)
 * ------------------------------------------------------------------
 * Responsibilities:
 *   - Persist scrape results/state to chrome.storage.local so nothing
 *     is lost when the popup closes or the worker sleeps.
 *   - Build CSV / JSON / real Excel (.xlsx) exports client-side — no
 *     libraries — and trigger downloads via chrome.downloads with
 *     data: URLs (service workers have no URL.createObjectURL in MV3).
 *   - Apply optional export filters (min rating / has phone / has website).
 *   - Show a live result-count badge on the toolbar icon.
 *   - Fire a desktop notification when a scrape finishes.
 * ------------------------------------------------------------------
 */

'use strict';

const STORAGE_KEY = 'gms_state';

/* ===================== Shared column layout ===================== */

const COLUMNS = [
  ['name',         'Name'],
  ['address',      'Address'],
  ['phone',        'Phone'],
  ['website',      'Website'],
  ['rating',       'Rating'],
  ['reviewCount',  'Review Count'],
  ['category',     'Category'],
  ['latitude',     'Latitude'],
  ['longitude',    'Longitude'],
  ['placeUrl',     'Place URL']
];

/* ===================== Export filters ===================== */

/**
 * filters = { minRating: number, requirePhone: bool, requireWebsite: bool }
 * Missing/zero filter values mean "no restriction".
 */
function applyFilters(records, filters) {
  if (!filters) return records;
  return records.filter(r => {
    if (filters.minRating > 0 && !(typeof r.rating === 'number' && r.rating >= filters.minRating)) return false;
    if (filters.requirePhone && !r.phone) return false;
    if (filters.requireWebsite && !r.website) return false;
    return true;
  });
}

/* ===================== CSV building (no libs) ===================== */

/**
 * RFC-4180-style escaping: wrap the field in double quotes when it
 * contains a comma, quote, or newline; double any embedded quotes.
 */
function csvEscape(value) {
  if (value === null || value === undefined) return '';
  const s = String(value);
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

function buildCsv(records) {
  const header = COLUMNS.map(([, label]) => csvEscape(label)).join(',');
  const rows = records.map(rec =>
    COLUMNS.map(([field]) => csvEscape(rec[field])).join(',')
  );
  // \r\n line endings + a UTF-8 BOM (U+FEFF) so Excel opens it cleanly.
  return String.fromCharCode(0xFEFF) + [header, ...rows].join('\r\n');
}

/* ================= XLSX building (no libs) =================
 * A real .xlsx is a ZIP of XML parts. We implement:
 *   1. The four minimum OOXML parts (content types, package rels,
 *      workbook, worksheet) with inline strings (no sharedStrings).
 *   2. A minimal ZIP writer using method 0 (stored, no compression)
 *      with a standard CRC-32.
 * Result opens natively in Excel, LibreOffice, and Google Sheets.
 * ============================================================ */

function xmlEscape(s) {
  return String(s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;')
    // Strip control chars that are illegal in XML 1.0.
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');
}

/** 0 -> "A", 1 -> "B", 26 -> "AA" … */
function colLetter(i) {
  let s = '';
  i += 1;
  while (i > 0) {
    const m = (i - 1) % 26;
    s = String.fromCharCode(65 + m) + s;
    i = Math.floor((i - 1) / 26);
  }
  return s;
}

function buildSheetXml(records) {
  const rows = [];

  // Header row.
  const headerCells = COLUMNS.map(([, label], c) =>
    `<c r="${colLetter(c)}1" t="inlineStr"><is><t>${xmlEscape(label)}</t></is></c>`
  ).join('');
  rows.push(`<row r="1">${headerCells}</row>`);

  // Data rows: numbers as native numeric cells, everything else inline strings.
  records.forEach((rec, i) => {
    const r = i + 2;
    const cells = COLUMNS.map(([field], c) => {
      const v = rec[field];
      if (v === null || v === undefined || v === '') return '';
      const ref = `${colLetter(c)}${r}`;
      if (typeof v === 'number' && Number.isFinite(v)) {
        return `<c r="${ref}"><v>${v}</v></c>`;
      }
      return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${xmlEscape(v)}</t></is></c>`;
    }).join('');
    rows.push(`<row r="${r}">${cells}</row>`);
  });

  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    `<sheetData>${rows.join('')}</sheetData></worksheet>`;
}

function buildXlsxParts(records) {
  return [
    ['[Content_Types].xml',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
      '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
      '</Types>'],
    ['_rels/.rels',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
      '</Relationships>'],
    ['xl/workbook.xml',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
      'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
      '<sheets><sheet name="Results" sheetId="1" r:id="rId1"/></sheets></workbook>'],
    ['xl/_rels/workbook.xml.rels',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
      '</Relationships>'],
    ['xl/worksheets/sheet1.xml', buildSheetXml(records)]
  ];
}

/* ---- Minimal ZIP writer (method 0 = stored) ---- */

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
  }
  return (c ^ 0xFFFFFFFF) >>> 0;
}

/** Little-endian byte pushers. */
function pushU16(arr, v) { arr.push(v & 0xFF, (v >>> 8) & 0xFF); }
function pushU32(arr, v) { arr.push(v & 0xFF, (v >>> 8) & 0xFF, (v >>> 16) & 0xFF, (v >>> 24) & 0xFF); }

/**
 * parts: [name, xmlString][] → Uint8Array of a valid ZIP archive.
 * Fixed DOS timestamp (2026-01-01) keeps output deterministic —
 * Date.now-free and irrelevant to spreadsheet apps.
 */
function buildZip(parts) {
  const enc = new TextEncoder();
  const DOS_DATE = ((2026 - 1980) << 9) | (1 << 5) | 1;
  const DOS_TIME = 0;

  const out = [];
  const central = [];
  let offset = 0;

  for (const [name, content] of parts) {
    const nameBytes = enc.encode(name);
    const data = enc.encode(content);
    const crc = crc32(data);

    // Local file header.
    const local = [];
    pushU32(local, 0x04034B50);
    pushU16(local, 20);            // version needed
    pushU16(local, 0);             // flags
    pushU16(local, 0);             // method: stored
    pushU16(local, DOS_TIME);
    pushU16(local, DOS_DATE);
    pushU32(local, crc);
    pushU32(local, data.length);   // compressed size (= raw, stored)
    pushU32(local, data.length);   // uncompressed size
    pushU16(local, nameBytes.length);
    pushU16(local, 0);             // extra len
    out.push(new Uint8Array(local), nameBytes, data);

    // Matching central-directory record.
    const cd = [];
    pushU32(cd, 0x02014B50);
    pushU16(cd, 20);               // version made by
    pushU16(cd, 20);               // version needed
    pushU16(cd, 0);
    pushU16(cd, 0);
    pushU16(cd, DOS_TIME);
    pushU16(cd, DOS_DATE);
    pushU32(cd, crc);
    pushU32(cd, data.length);
    pushU32(cd, data.length);
    pushU16(cd, nameBytes.length);
    pushU16(cd, 0);                // extra
    pushU16(cd, 0);                // comment
    pushU16(cd, 0);                // disk number
    pushU16(cd, 0);                // internal attrs
    pushU32(cd, 0);                // external attrs
    pushU32(cd, offset);           // local header offset
    central.push(new Uint8Array(cd), nameBytes);

    offset += local.length + nameBytes.length + data.length;
  }

  const cdStart = offset;
  let cdSize = 0;
  for (const chunk of central) cdSize += chunk.length;

  // End-of-central-directory record.
  const eocd = [];
  pushU32(eocd, 0x06054B50);
  pushU16(eocd, 0);
  pushU16(eocd, 0);
  pushU16(eocd, parts.length);
  pushU16(eocd, parts.length);
  pushU32(eocd, cdSize);
  pushU32(eocd, cdStart);
  pushU16(eocd, 0);

  const chunks = [...out, ...central, new Uint8Array(eocd)];
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const zip = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) { zip.set(c, pos); pos += c.length; }
  return zip;
}

function buildXlsx(records) {
  return buildZip(buildXlsxParts(records));
}

/* One entry per export message type; the router indexes this by msg.type. */
const EXPORT_FORMATS = {
  EXPORT_CSV:  { ext: 'csv',  mime: 'text/csv', build: buildCsv },
  EXPORT_JSON: { ext: 'json', mime: 'application/json', build: r => JSON.stringify(r, null, 2) },
  EXPORT_XLSX: { ext: 'xlsx', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', build: buildXlsx }
};

/* ======================= Download helpers ======================= */

function timestamp() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function bytesToBase64(bytes) {
  let bin = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

/** content: string or Uint8Array. */
async function download(content, mime, filename) {
  const bytes = typeof content === 'string' ? new TextEncoder().encode(content) : content;
  await chrome.downloads.download({
    url: `data:${mime};base64,${bytesToBase64(bytes)}`,
    filename,
    saveAs: true
  });
}

/* ======================== Storage helpers ======================== */

async function saveState(patch) {
  const { [STORAGE_KEY]: current = {} } = await chrome.storage.local.get(STORAGE_KEY);
  await chrome.storage.local.set({ [STORAGE_KEY]: { ...current, ...patch } });
}

async function loadState() {
  const { [STORAGE_KEY]: current = {} } = await chrome.storage.local.get(STORAGE_KEY);
  return {
    results: [],
    count: 0,
    running: false,
    phase: 'idle',
    lastError: null,
    ...current
  };
}

/* ======================== Toolbar badge ======================== */

function updateBadge(count) {
  const text = count > 0 ? (count > 999 ? '999+' : String(count)) : '';
  chrome.action.setBadgeText({ text }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ color: '#114EA8' }).catch(() => {});
}

// Restore the badge whenever the worker (re)starts.
loadState().then(s => updateBadge(s.count)).catch(() => {});

/* ====================== Completion notification ====================== */

function notifyComplete(count, stopped, error) {
  const message = error
    ? `Scrape failed: ${error}`
    : stopped
      ? `Stopped — ${count} listing${count === 1 ? '' : 's'} kept. Ready to export.`
      : `Finished — ${count} listing${count === 1 ? '' : 's'} scraped. Ready to export.`;

  chrome.notifications.create({
    type: 'basic',
    iconUrl: 'icons/icon128.png',
    title: 'Google Maps Lead Scraper',
    message
  }, () => void chrome.runtime.lastError); // swallow "notifications disabled"
}

/* ========================= Message router ========================= */

/** Shared guard for the three export handlers. */
async function getExportRecords(filters) {
  const s = await loadState();
  if (!s.results.length) return { error: 'No results to export.' };
  const records = applyFilters(s.results, filters);
  if (!records.length) return { error: 'All results were excluded by your filters.' };
  return { records };
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    switch (msg.type) {

      // ---- From content.js: live progress (also carries partial results
      // so a Stop mid-run still leaves exportable data). ----
      case 'SCRAPE_PROGRESS':
        await saveState({
          results: msg.results,
          count: msg.count,
          running: msg.running,
          phase: msg.phase,
          lastError: null
        });
        updateBadge(msg.count);
        sendResponse({ ok: true });
        break;

      // ---- From content.js: run finished (or stopped / errored). ----
      case 'SCRAPE_COMPLETE':
        await saveState({
          results: msg.results,
          count: msg.count,
          running: false,
          phase: 'done',
          lastError: msg.error || null
        });
        updateBadge(msg.count);
        notifyComplete(msg.count, msg.stopped, msg.error);
        sendResponse({ ok: true });
        break;

      // ---- From popup / results page: read persisted state. ----
      case 'GET_RESULTS': {
        sendResponse({ ok: true, state: await loadState() });
        break;
      }

      // ---- From popup: wipe stored results. ----
      case 'CLEAR_RESULTS':
        await saveState({ results: [], count: 0, phase: 'idle', lastError: null });
        updateBadge(0);
        sendResponse({ ok: true });
        break;

      // ---- Exports (msg.filters is optional). ----
      case 'EXPORT_CSV':
      case 'EXPORT_JSON':
      case 'EXPORT_XLSX': {
        const { records, error } = await getExportRecords(msg.filters);
        if (error) { sendResponse({ ok: false, error }); break; }
        const fmt = EXPORT_FORMATS[msg.type];
        await download(fmt.build(records), fmt.mime, `maps-scrape-${timestamp()}.${fmt.ext}`);
        sendResponse({ ok: true, exported: records.length });
        break;
      }

      default:
        sendResponse({ ok: false, error: 'Unknown message type' });
    }
  })().catch(err => sendResponse({ ok: false, error: err.message || String(err) }));

  return true; // async sendResponse
});
