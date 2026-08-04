/**
 * results.js
 * ------------------------------------------------------------------
 * Full-page results viewer:
 *   - Loads scraped records from the background (chrome.storage.local).
 *   - Free-text search across name / address / category / phone / website.
 *   - Min-rating + has-phone + has-website filters.
 *   - Click a column header to sort (toggles asc/desc).
 *   - Name links open the listing on Google Maps; website links open
 *     the business site.
 * Everything renders through DOM APIs (no innerHTML with scraped
 * text), so hostile strings in listings can't inject markup.
 * ------------------------------------------------------------------
 */

'use strict';

const COLUMNS = [
  { field: 'name',         label: 'Name' },
  { field: 'category',     label: 'Category' },
  { field: 'rating',       label: 'Rating',       numeric: true },
  { field: 'reviewCount',  label: 'Reviews',      numeric: true },
  { field: 'phone',        label: 'Phone' },
  { field: 'website',      label: 'Website' },
  { field: 'address',      label: 'Address' },
  { field: 'latitude',     label: 'Lat',          numeric: true },
  { field: 'longitude',    label: 'Lng',          numeric: true }
];

const el = {
  search:        document.getElementById('search'),
  minRating:     document.getElementById('minRating'),
  requirePhone:  document.getElementById('requirePhone'),
  requireWebsite:document.getElementById('requireWebsite'),
  headRow:       document.getElementById('headRow'),
  body:          document.getElementById('body'),
  empty:         document.getElementById('empty'),
  shown:         document.getElementById('shown'),
  total:         document.getElementById('total')
};

let allRecords = [];
let sortField = null;
let sortAsc = true;

/* ========================= Filtering ========================= */

function visibleRecords() {
  const needle = el.search.value.trim().toLowerCase();
  const minRating = parseFloat(el.minRating.value) || 0;

  let records = allRecords.filter(r => {
    if (minRating > 0 && !(typeof r.rating === 'number' && r.rating >= minRating)) return false;
    if (el.requirePhone.checked && !r.phone) return false;
    if (el.requireWebsite.checked && !r.website) return false;
    if (needle) {
      const haystack = [r.name, r.address, r.category, r.phone, r.website]
        .filter(Boolean).join(' ').toLowerCase();
      if (!haystack.includes(needle)) return false;
    }
    return true;
  });

  if (sortField) {
    const dir = sortAsc ? 1 : -1;
    records = records.slice().sort((a, b) => {
      const av = a[sortField], bv = b[sortField];
      // Nulls always sink to the bottom regardless of direction.
      if (av === null || av === undefined) return 1;
      if (bv === null || bv === undefined) return -1;
      if (typeof av === 'number' && typeof bv === 'number') return (av - bv) * dir;
      return String(av).localeCompare(String(bv)) * dir;
    });
  }

  return records;
}

/* ========================= Rendering ========================= */

function renderHead() {
  el.headRow.textContent = '';
  for (const col of COLUMNS) {
    const th = document.createElement('th');
    th.textContent = col.label + ' ';
    if (sortField === col.field) {
      const arrow = document.createElement('span');
      arrow.className = 'arrow';
      arrow.textContent = sortAsc ? '▲' : '▼';
      th.appendChild(arrow);
    }
    th.addEventListener('click', () => {
      if (sortField === col.field) {
        sortAsc = !sortAsc;
      } else {
        sortField = col.field;
        sortAsc = true;
      }
      render();
    });
    el.headRow.appendChild(th);
  }
}

function linkCell(href, text) {
  const a = document.createElement('a');
  a.href = href;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  a.textContent = text;
  return a;
}

function renderBody(records) {
  el.body.textContent = '';
  const frag = document.createDocumentFragment();

  for (const r of records) {
    const tr = document.createElement('tr');

    for (const col of COLUMNS) {
      const td = document.createElement('td');
      const v = r[col.field];

      if (col.field === 'name' && r.placeUrl) {
        td.appendChild(linkCell(r.placeUrl, v || '(unnamed)'));
      } else if (col.field === 'website' && v) {
        let label = v;
        try { label = new URL(v).hostname; } catch { /* keep raw */ }
        td.appendChild(linkCell(v, label));
      } else if (col.field === 'rating' && typeof v === 'number') {
        td.textContent = `★ ${v.toFixed(1)}`;
        td.className = 'rating num';
      } else if (col.numeric) {
        td.textContent = (v === null || v === undefined) ? '' : String(v);
        td.className = 'num';
      } else {
        td.textContent = v || '';
      }

      tr.appendChild(td);
    }
    frag.appendChild(tr);
  }

  el.body.appendChild(frag);
}

function render() {
  const records = visibleRecords();
  renderHead();
  renderBody(records);
  el.shown.textContent = records.length;
  el.total.textContent = allRecords.length;
  el.empty.hidden = records.length > 0;
}

/* ========================= Wiring ========================= */

for (const input of [el.search, el.minRating, el.requirePhone, el.requireWebsite]) {
  input.addEventListener('input', render);
}

// Live-refresh while a scrape is running in another tab.
chrome.runtime.onMessage.addListener((msg) => {
  if (msg.type === 'SCRAPE_PROGRESS' || msg.type === 'SCRAPE_COMPLETE') {
    allRecords = msg.results || allRecords;
    render();
  }
});

(async function init() {
  const res = await chrome.runtime.sendMessage({ type: 'GET_RESULTS' }).catch(() => null);
  allRecords = (res && res.ok && res.state.results) || [];
  render();
})();
