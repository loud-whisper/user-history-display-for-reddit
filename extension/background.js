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

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchJson(url) {
  try {
    const resp = await fetch(url, {
      method: 'GET',
      credentials: 'include',
      headers: { Accept: 'application/json' },
    });
    if (resp.status === 429) {
      const retryAfter = parseInt(resp.headers.get('Retry-After') || '0', 10);
      return { rateLimited: true, retryAfterSec: Number.isFinite(retryAfter) ? retryAfter : 0 };
    }
    if (resp.status === 404) {
      return { notFound: true, status: 404 };
    }
    if (!resp.ok) {
      return { error: `HTTP ${resp.status}` };
    }
    const text = await resp.text();
    try {
      return { ok: true, data: JSON.parse(text) };
    } catch {
      return { error: `Non-JSON response (HTTP ${resp.status})` };
    }
  } catch (err) {
    return { error: err && err.message ? err.message : 'Network request failed' };
  }
}

async function fetchUserProfile(username, gapMs) {
  const encoded = encodeURIComponent(username);
  const aboutRes = await fetchJson(`https://www.reddit.com/user/${encoded}/about.json`);
  if (aboutRes.rateLimited) {
    return { rateLimited: true, retryAfterSec: aboutRes.retryAfterSec };
  }
  if (aboutRes.notFound) {
    return {
      ok: true,
      entry: {
        u: username,
        na: true,
        c: null,
        lk: 0,
        ck: 0,
        tk: 0,
        s: [],
        n: 0,
        h: true,
        t: Date.now(),
      },
    };
  }
  if (!aboutRes.ok || !aboutRes.data || !aboutRes.data.data) {
    return { error: aboutRes.error || 'Invalid about response' };
  }

  const d = aboutRes.data.data;
  const isSuspended = Boolean(d.is_suspended);
  let subs = [];
  let totalItems = 0;
  let hiddenHistory = false;

  if (!isSuspended) {
    await sleep(Math.max(400, Number(gapMs) || 1200));
    const overviewRes = await fetchJson(
      `https://www.reddit.com/user/${encoded}/overview.json?limit=100&raw_json=1`
    );
    if (overviewRes.rateLimited) {
      return { rateLimited: true, retryAfterSec: overviewRes.retryAfterSec };
    }
    if (overviewRes.ok && overviewRes.data && overviewRes.data.data) {
      const children = Array.isArray(overviewRes.data.data.children)
        ? overviewRes.data.data.children
        : [];
      totalItems = children.length;
      const counts = new Map();
      const displayNames = new Map();
      for (const child of children) {
        const item = child && child.data;
        if (!item || !item.subreddit) continue;
        const subName = String(item.subreddit);
        if (subName.toLowerCase().startsWith('u_')) continue;
        const lowerSub = subName.toLowerCase();
        if (!displayNames.has(lowerSub)) displayNames.set(lowerSub, subName);
        counts.set(lowerSub, (counts.get(lowerSub) || 0) + 1);
      }
      subs = [...counts.entries()]
        .sort((a, b) => b[1] - a[1])
        .map(([lowerSub, count]) => [displayNames.get(lowerSub), count]);

      const totalKarma =
        typeof d.total_karma === 'number'
          ? d.total_karma
          : (d.link_karma || 0) + (d.comment_karma || 0);
      if (totalItems === 0 && totalKarma > 0) {
        hiddenHistory = true;
      }
    } else if (overviewRes.notFound) {
      hiddenHistory = true;
    }
  }

  const linkKarma = Number(d.link_karma || 0);
  const commentKarma = Number(d.comment_karma || 0);
  const totalKarma =
    typeof d.total_karma === 'number' ? d.total_karma : linkKarma + commentKarma;

  return {
    ok: true,
    entry: {
      u: d.name || username,
      c: d.created_utc || null,
      lk: linkKarma,
      ck: commentKarma,
      tk: totalKarma,
      susp: isSuspended || undefined,
      s: subs,
      n: totalItems,
      h: hiddenHistory || undefined,
      t: Date.now(),
    },
  };
}

let writesSincePrune = 0;

async function pruneCacheIfNeeded(maxCacheMb) {
  const limitBytes = Math.max(1, Number(maxCacheMb) || 50) * 1024 * 1024;
  const all = await ext.storage.local.get(null);
  const userEntries = [];
  let totalBytes = 0;

  for (const [key, val] of Object.entries(all)) {
    const size = key.length + JSON.stringify(val).length;
    totalBytes += size;
    if (key.startsWith('u:')) {
      userEntries.push({ key, fetchedAt: (val && val.t) || 0, size });
    }
  }

  if (totalBytes <= limitBytes) return;

  userEntries.sort((a, b) => a.fetchedAt - b.fetchedAt);
  const toRemove = [];
  let current = totalBytes;
  const targetBytes = Math.floor(limitBytes * 0.88);
  for (const item of userEntries) {
    if (current <= targetBytes) break;
    toRemove.push(item.key);
    current -= item.size;
  }
  if (toRemove.length > 0) {
    await ext.storage.local.remove(toRemove);
  }
}

async function computeStats() {
  const all = await ext.storage.local.get(null);
  let cachedUsers = 0;
  let cacheBytes = 0;
  let visitedSubsCount = 0;

  for (const [key, val] of Object.entries(all)) {
    const size = key.length + JSON.stringify(val).length;
    if (key.startsWith('u:')) {
      cachedUsers++;
      cacheBytes += size;
    } else if (key === 'rcb_visited_subs' && val && typeof val === 'object') {
      visitedSubsCount = Object.keys(val).length;
      cacheBytes += size;
    }
  }

  return { cachedUsers, cacheBytes, visitedSubsCount };
}

async function clearUserCache() {
  const all = await ext.storage.local.get(null);
  const keys = Object.keys(all).filter((k) => k.startsWith('u:'));
  if (keys.length > 0) {
    await ext.storage.local.remove(keys);
  }
  return { removed: keys.length };
}

ext.runtime.onInstalled.addListener(async () => {
  const stored = await ext.storage.local.get('rcb_settings');
  if (!stored.rcb_settings) {
    await ext.storage.local.set({ rcb_settings: DEFAULT_SETTINGS });
  }
});

ext.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || typeof msg !== 'object') return false;

  if (msg.type === 'RUC_FETCH_USER') {
    (async () => {
      const res = await fetchUserProfile(msg.username, msg.gapMs);
      if (res.ok && res.entry) {
        const key = `u:${msg.username.toLowerCase()}`;
        const prev = await ext.storage.local.get(key);
        const existingObs = (prev[key] && Array.isArray(prev[key].obs)) ? [...prev[key].obs] : [];
        if (msg.observedSub) {
          const lowerObs = msg.observedSub.toLowerCase();
          if (!existingObs.some((s) => s.toLowerCase() === lowerObs)) {
            existingObs.push(msg.observedSub);
          }
        }
        if (existingObs.length > 0) {
          res.entry.obs = existingObs;
        }
        await ext.storage.local.set({ [key]: res.entry });
        writesSincePrune++;
        if (writesSincePrune >= 50) {
          writesSincePrune = 0;
          const stored = await ext.storage.local.get('rcb_settings');
          const maxMb = (stored.rcb_settings && stored.rcb_settings.maxCacheMb) || 50;
          pruneCacheIfNeeded(maxMb).catch(() => {});
        }
      }
      sendResponse(res);
    })();
    return true;
  }

  if (msg.type === 'RUC_GET_STATS') {
    computeStats()
      .then((stats) => sendResponse({ ok: true, stats }))
      .catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }

  if (msg.type === 'RUC_CLEAR_CACHE') {
    clearUserCache()
      .then((result) => sendResponse({ ok: true, ...result }))
      .catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }

  if (msg.type === 'RUC_CLEAR_VISITED') {
    ext.storage.local
      .set({ rcb_visited_subs: {} })
      .then(() => sendResponse({ ok: true }))
      .catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }

  if (msg.type === 'RUC_PRUNE_NOW') {
    pruneCacheIfNeeded(msg.maxCacheMb)
      .then(() => sendResponse({ ok: true }))
      .catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }

  return false;
});
