/**
 * popup.js
 * ------------------------------------------------------------------
 * Control panel logic:
 *   - Start/Stop the scrape (messages the content script in the
 *     active tab), with max-results, speed preset, and detail toggle.
 *   - Live progress counter (listens for SCRAPE_PROGRESS broadcasts;
 *     restores persisted state from the background on open).
 *   - Excel / CSV / JSON export with optional filters, results viewer,
 *     and clear (messages the background worker).
 *   - Remembers every setting in chrome.storage.local.
 * ------------------------------------------------------------------
 */

'use strict';

const SETTINGS_KEY = 'gms_settings';

const el = {
  maxResults:    document.getElementById('maxResults'),
  speed:         document.getElementById('speed'),
  detailScrape:  document.getElementById('detailScrape'),
  minRating:     document.getElementById('minRating'),
  requirePhone:  document.getElementById('requirePhone'),
  requireWebsite:document.getElementById('requireWebsite'),
  startBtn:      document.getElementById('startBtn'),
  stopBtn:       document.getElementById('stopBtn'),
  xlsxBtn:       document.getElementById('xlsxBtn'),
  csvBtn:        document.getElementById('csvBtn'),
  jsonBtn:       document.getElementById('jsonBtn'),
  viewBtn:       document.getElementById('viewBtn'),
  clearBtn:      document.getElementById('clearBtn'),
  count:         document.getElementById('count'),
  phase:         document.getElementById('phase'),
  msg:           document.getElementById('msg')
};

/* ========================= UI helpers ========================= */

function setRunning(running) {
  el.startBtn.disabled = running;
  el.stopBtn.disabled = !running;
  el.maxResults.disabled = running;
  el.speed.disabled = running;
  el.detailScrape.disabled = running;
}

function setPhase(text, cls = '') {
  el.phase.textContent = text;
  el.phase.className = cls;
}

function showMsg(text, ok = false) {
  el.msg.textContent = text || '';
  el.msg.className = ok ? 'ok' : '';
}

function phaseLabel(msg) {
  if (msg.phase === 'scrolling') return 'scrolling list…';
  if (msg.phase === 'details') {
    return msg.detailDone != null
      ? `details ${msg.detailDone}/${msg.detailTotal}…`
      : 'scraping details…';
  }
  if (msg.phase === 'done') return 'done';
  return msg.phase || 'idle';
}

/* ==================== Settings persistence ==================== */

function currentSettings() {
  return {
    maxResults: parseInt(el.maxResults.value, 10) || 100,
    speed: el.speed.value,
    detailScrape: el.detailScrape.checked,
    minRating: parseFloat(el.minRating.value) || 0,
    requirePhone: el.requirePhone.checked,
    requireWebsite: el.requireWebsite.checked
  };
}

function currentFilters() {
  const s = currentSettings();
  return {
    minRating: s.minRating,
    requirePhone: s.requirePhone,
    requireWebsite: s.requireWebsite
  };
}

async function saveSettings() {
  await chrome.storage.local.set({ [SETTINGS_KEY]: currentSettings() }).catch(() => {});
}

async function restoreSettings() {
  const { [SETTINGS_KEY]: s } = await chrome.storage.local.get(SETTINGS_KEY);
  if (!s) return;
  el.maxResults.value = s.maxResults ?? 100;
  el.speed.value = s.speed ?? 'normal';
  el.detailScrape.checked = s.detailScrape !== false;
  el.minRating.value = s.minRating ?? 0;
  el.requirePhone.checked = !!s.requirePhone;
  el.requireWebsite.checked = !!s.requireWebsite;
}

// Persist on every change.
for (const input of [el.maxResults, el.speed, el.detailScrape,
                     el.minRating, el.requirePhone, el.requireWebsite]) {
  input.addEventListener('change', saveSettings);
}

/* ==================== Talk to the content script ==================== */

async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

function isMapsUrl(url) {
  return /^https:\/\/(www\.google\.[a-z.]+\/maps|maps\.google\.[a-z.]+)/.test(url || '');
}

/** sendMessage to the tab; resolves null if no content script answers. */
function tabMessage(tabId, payload) {
  return chrome.tabs.sendMessage(tabId, payload).catch(() => null);
}

/* ========================= Button wiring ========================= */

el.startBtn.addEventListener('click', async () => {
  showMsg('');
  const tab = await activeTab();

  if (!tab || !isMapsUrl(tab.url)) {
    showMsg('Open a Google Maps search results page first (e.g. search "dentists in Lahore").');
    return;
  }

  const s = currentSettings();
  const res = await tabMessage(tab.id, {
    type: 'START_SCRAPE',
    options: {
      maxResults: s.maxResults,
      detailScrape: s.detailScrape,
      speed: s.speed
    }
  });

  if (!res) {
    showMsg('Content script not loaded — reload the Maps tab and try again.');
    return;
  }

  setRunning(true);
  setPhase('starting…', 'running');
});

el.stopBtn.addEventListener('click', async () => {
  const tab = await activeTab();
  if (tab) await tabMessage(tab.id, { type: 'STOP_SCRAPE' });
  setPhase('stopping…');
});

/** Shared handler for the three export buttons. */
function wireExport(button, type) {
  button.addEventListener('click', async () => {
    showMsg('');
    const res = await chrome.runtime
      .sendMessage({ type, filters: currentFilters() })
      .catch(() => null);
    if (!res) showMsg('Export failed — background worker unavailable.');
    else if (!res.ok) showMsg(res.error);
    else showMsg(`Exported ${res.exported} listing${res.exported === 1 ? '' : 's'}.`, true);
  });
}
wireExport(el.xlsxBtn, 'EXPORT_XLSX');
wireExport(el.csvBtn, 'EXPORT_CSV');
wireExport(el.jsonBtn, 'EXPORT_JSON');

el.viewBtn.addEventListener('click', () => {
  chrome.tabs.create({ url: chrome.runtime.getURL('results.html') });
});

el.clearBtn.addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'CLEAR_RESULTS' }).catch(() => null);
  el.count.textContent = '0';
  setPhase('idle');
  showMsg('');
});

/* ==================== Live progress listener ==================== */

chrome.runtime.onMessage.addListener((msg) => {
  if (msg.type === 'SCRAPE_PROGRESS') {
    el.count.textContent = msg.count;
    setRunning(true);
    setPhase(phaseLabel(msg), 'running');
  } else if (msg.type === 'SCRAPE_COMPLETE') {
    el.count.textContent = msg.count;
    setRunning(false);
    if (msg.error) {
      setPhase('error', 'error');
      showMsg(msg.error);
    } else {
      setPhase(msg.stopped ? 'stopped' : 'done');
    }
  }
});

/* ==================== Restore state on open ==================== */

(async function init() {
  await restoreSettings();

  // Persisted results (survive popup close / browser restart).
  const res = await chrome.runtime.sendMessage({ type: 'GET_RESULTS' }).catch(() => null);
  if (res && res.ok) {
    el.count.textContent = res.state.count || 0;
    if (res.state.lastError) {
      setPhase('error', 'error');
      showMsg(res.state.lastError);
    } else {
      setPhase(res.state.phase || 'idle');
    }
  }

  // Ask the live content script whether a run is in progress right now
  // (storage alone can claim "running" stale if the tab was closed mid-run).
  const tab = await activeTab();
  if (tab && isMapsUrl(tab.url)) {
    const status = await tabMessage(tab.id, { type: 'GET_STATUS' });
    if (status && status.ok) {
      setRunning(status.running);
      if (status.running) {
        el.count.textContent = status.count;
        setPhase(status.phase, 'running');
      }
    }
  }
})();
