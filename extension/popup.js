'use strict';

const ext = globalThis.browser || globalThis.chrome;

const DEFAULT_SETTINGS = {
  newAccountRedDays: 30,
  newAccountAmberDays: 90,
  maxCacheMb: 50,
  refreshDays: 7,
  requestGapMs: 1200,
  showMutualSup: true,
  showKarma: true,
};

const el = (id) => document.getElementById(id);

let statusTimer = null;
function setStatus(msg) {
  el('statusMsg').textContent = msg;
  if (statusTimer) clearTimeout(statusTimer);
  statusTimer = setTimeout(() => {
    el('statusMsg').textContent = 'Context builds locally as you browse.';
  }, 2500);
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 KB';
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function clampInt(val, min, max, fallback) {
  const n = parseInt(val, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function populateForm(s) {
  el('newAccountRedDays').value = s.newAccountRedDays;
  el('newAccountAmberDays').value = s.newAccountAmberDays;
  el('maxCacheMb').value = s.maxCacheMb;
  el('refreshDays').value = s.refreshDays;
  el('requestGapMs').value = s.requestGapMs;
  el('showMutualSup').checked = Boolean(s.showMutualSup);
  el('showKarma').checked = Boolean(s.showKarma);
}

function readForm() {
  const red = clampInt(el('newAccountRedDays').value, 1, 3650, DEFAULT_SETTINGS.newAccountRedDays);
  const amber = Math.max(
    red,
    clampInt(el('newAccountAmberDays').value, 1, 3650, DEFAULT_SETTINGS.newAccountAmberDays)
  );
  return {
    newAccountRedDays: red,
    newAccountAmberDays: amber,
    maxCacheMb: clampInt(el('maxCacheMb').value, 5, 200, DEFAULT_SETTINGS.maxCacheMb),
    refreshDays: clampInt(el('refreshDays').value, 1, 90, DEFAULT_SETTINGS.refreshDays),
    requestGapMs: clampInt(el('requestGapMs').value, 250, 5000, DEFAULT_SETTINGS.requestGapMs),
    showMutualSup: el('showMutualSup').checked,
    showKarma: el('showKarma').checked,
  };
}

async function refreshStats() {
  try {
    const res = await ext.runtime.sendMessage({ type: 'RUC_GET_STATS' });
    if (res && res.ok && res.stats) {
      el('statUsers').textContent = String(res.stats.cachedUsers);
      el('statSize').textContent = formatBytes(res.stats.cacheBytes);
      el('statSubs').textContent = String(res.stats.visitedSubsCount);
    }
  } catch {
    el('statUsers').textContent = '-';
    el('statSize').textContent = '-';
    el('statSubs').textContent = '-';
  }
}

async function saveSettings() {
  const next = readForm();
  populateForm(next);
  await ext.storage.local.set({ rcb_settings: next });
  setStatus('Settings saved (open Reddit tabs updated).');
  ext.runtime.sendMessage({ type: 'RUC_PRUNE_NOW', maxCacheMb: next.maxCacheMb }).catch(() => {});
}

async function init() {
  const stored = await ext.storage.local.get('rcb_settings');
  const current = { ...DEFAULT_SETTINGS, ...(stored.rcb_settings || {}) };
  populateForm(current);
  await refreshStats();

  for (const id of [
    'newAccountRedDays',
    'newAccountAmberDays',
    'maxCacheMb',
    'refreshDays',
    'requestGapMs',
    'showMutualSup',
    'showKarma',
  ]) {
    el(id).addEventListener('change', saveSettings);
  }

  el('btnClearVisited').addEventListener('click', async () => {
    await ext.runtime.sendMessage({ type: 'RUC_CLEAR_VISITED' });
    setStatus('Cleared visited subreddits.');
    await refreshStats();
  });

  el('btnClearCache').addEventListener('click', async () => {
    const res = await ext.runtime.sendMessage({ type: 'RUC_CLEAR_CACHE' });
    const n = (res && res.removed) || 0;
    setStatus(`Cleared ${n} cached user${n === 1 ? '' : 's'}.`);
    await refreshStats();
  });

  el('btnReset').addEventListener('click', async () => {
    populateForm(DEFAULT_SETTINGS);
    await ext.storage.local.set({ rcb_settings: DEFAULT_SETTINGS });
    setStatus('Settings reset to defaults.');
  });
}

init();
