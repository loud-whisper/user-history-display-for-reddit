// ==UserScript==
// @name         User History Display for Reddit
// @namespace    https://github.com/loud-whisper/user-history-display-for-reddit
// @version      0.1.6
// @description  Shows Reddit account age, karma, new-account highlights, mutual visited subreddits count, and a hover breakdown of active subreddits on new Reddit.
// @match        https://www.reddit.com/*
// @grant        GM.xmlHttpRequest
// @connect      www.reddit.com
// @run-at       document-idle
// ==/UserScript==

(() => {
  'use strict';

  const CONFIG = {
    CACHE_KEY: 'rcb_user_cache_v1',
    VISITED_KEY: 'rcb_visited_subs_v1',
    CACHE_TTL_MS: 24 * 60 * 60 * 1000, // 24 hours
    MAX_CACHED_USERS: 500,
    MAX_VISITED_SUBS: 1000,
    NEW_ACCOUNT_RED_DAYS: 30,
    NEW_ACCOUNT_AMBER_DAYS: 90,
    REQUEST_GAP_MS: 1200,
    SCROLL_PAUSE_MS: 800,
    MAX_AUTO_QUEUE: 12,
    OVERVIEW_LIMIT: 100,
    HOVER_OPEN_DELAY_MS: 220,
    HOVER_CLOSE_DELAY_MS: 260,
    TOP_SUBS_DISPLAY: 12,
    IGNORED_USERS: new Set(['[deleted]', '[removed]', 'automoderator', 'reddit']),
  };

  // --- Formatting helpers ---

  function formatAge(createdUtc, nowSec = Math.floor(Date.now() / 1000)) {
    if (!Number.isFinite(createdUtc) || createdUtc <= 0) {
      return { short: '?', full: 'Unknown', days: null };
    }
    const diffSec = Math.max(0, nowSec - createdUtc);
    const days = Math.floor(diffSec / 86400);
    const createdDate = new Date(createdUtc * 1000);
    const dateStr = createdDate.toLocaleDateString('en-US', {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    });

    if (days < 1) {
      const hours = Math.max(1, Math.floor(diffSec / 3600));
      return { short: `${hours}h`, full: `${hours}h (joined ${dateStr})`, days };
    }
    if (days < 30) {
      return { short: `${days}d`, full: `${days}d (joined ${dateStr})`, days };
    }
    if (days < 365) {
      const months = Math.floor(days / 30);
      return { short: `${months}mo`, full: `${months}mo (joined ${dateStr})`, days };
    }
    const years = Math.floor(days / 365);
    const remMonths = Math.floor((days % 365) / 30);
    const short = remMonths > 0 ? `${years}y ${remMonths}m` : `${years}y`;
    return { short, full: `${short} (joined ${dateStr})`, days };
  }

  function formatKarma(num) {
    if (!Number.isFinite(num)) return '?';
    const abs = Math.abs(num);
    const sign = num < 0 ? '-' : '';
    if (abs >= 1_000_000) return `${sign}${(abs / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
    if (abs >= 1_000) return `${sign}${(abs / 1_000).toFixed(1).replace(/\.0$/, '')}k`;
    return `${num}`;
  }

  function formatCacheAge(fetchedAt) {
    if (!fetchedAt) return 'just now';
    const mins = Math.floor((Date.now() - fetchedAt) / 60000);
    if (mins < 1) return 'just now';
    if (mins < 60) return `${mins}m ago`;
    const hours = Math.floor(mins / 60);
    if (hours < 24) return `${hours}h ago`;
    return `${Math.floor(hours / 24)}d ago`;
  }

  function extractSubredditFromPath(pathname) {
    const m = /^\/r\/([A-Za-z0-9_]{2,32})(?:\/|$)/i.exec(pathname || '');
    return m ? m[1] : null;
  }

  function isDarkTheme() {
    const html = document.documentElement;
    if (html.classList.contains('theme-dark')) return true;
    if (html.classList.contains('theme-light')) return false;
    const bg = getComputedStyle(document.body).backgroundColor;
    const m = bg && bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
    if (m) {
      const lum = 0.299 * +m[1] + 0.587 * +m[2] + 0.114 * +m[3];
      return lum < 128;
    }
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
  }

  // --- Local Storage: Visited Subreddits & User Cache ---

  function loadJson(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      if (!raw) return fallback;
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : fallback;
    } catch {
      return fallback;
    }
  }

  function saveJson(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      // Ignore quota errors
    }
  }

  let visitedSubs = loadJson(CONFIG.VISITED_KEY, {});
  let userCache = loadJson(CONFIG.CACHE_KEY, {});

  let lastRecordedPath = null;

  function isCommentThread() {
    return /\/comments\//i.test(location.pathname || '');
  }

  function getCurrentSubreddit() {
    const sub = extractSubredditFromPath(location.pathname);
    if (!sub) return null;
    const lower = sub.toLowerCase();
    if (lower === 'all' || lower === 'popular' || lower === 'mod') return null;
    return sub;
  }

  function recordCurrentSubreddit() {
    if (location.pathname === lastRecordedPath) return;
    lastRecordedPath = location.pathname;
    const sub = getCurrentSubreddit();
    if (!sub) return;
    const lower = sub.toLowerCase();
    const existing = visitedSubs[lower];
    visitedSubs[lower] = {
      name: existing ? existing.name : sub,
      visits: (existing ? existing.visits : 0) + 1,
      lastSeen: Date.now(),
    };
    const keys = Object.keys(visitedSubs);
    if (keys.length > CONFIG.MAX_VISITED_SUBS) {
      keys
        .sort((a, b) => (visitedSubs[a].lastSeen || 0) - (visitedSubs[b].lastSeen || 0))
        .slice(0, keys.length - CONFIG.MAX_VISITED_SUBS)
        .forEach((k) => delete visitedSubs[k]);
    }
    saveJson(CONFIG.VISITED_KEY, visitedSubs);
  }

  function recordUserSighting(username, entry) {
    const sub = getCurrentSubreddit();
    if (!sub || !entry || entry.unavailable) return entry;
    const obs = Array.isArray(entry.obs) ? entry.obs : [];
    const lowerSub = sub.toLowerCase();
    if (obs.some((s) => s.toLowerCase() === lowerSub)) return entry;
    const updated = { ...entry, obs: [...obs, sub] };
    setCachedUser(username, updated);
    return updated;
  }

  function getCachedUser(username) {
    const key = username.toLowerCase();
    const entry = userCache[key];
    if (!entry) return null;
    if (Date.now() - entry.fetchedAt > CONFIG.CACHE_TTL_MS) return null;
    return entry;
  }

  function setCachedUser(username, entry) {
    const key = username.toLowerCase();
    userCache[key] = entry;
    const keys = Object.keys(userCache);
    if (keys.length > CONFIG.MAX_CACHED_USERS) {
      keys
        .sort((a, b) => (userCache[a].fetchedAt || 0) - (userCache[b].fetchedAt || 0))
        .slice(0, keys.length - CONFIG.MAX_CACHED_USERS)
        .forEach((k) => delete userCache[k]);
    }
    saveJson(CONFIG.CACHE_KEY, userCache);
  }

  function getMutualSubreddits(data) {
    if (!data) return [];
    const mutual = [];
    const seen = new Set();
    if (Array.isArray(data.subs)) {
      for (const [subName, count] of data.subs) {
        const lower = subName.toLowerCase();
        if (visitedSubs[lower] && !seen.has(lower)) {
          seen.add(lower);
          mutual.push([subName, count, false]);
        }
      }
    }
    if (Array.isArray(data.obs)) {
      for (const subName of data.obs) {
        const lower = subName.toLowerCase();
        if (visitedSubs[lower] && !seen.has(lower)) {
          seen.add(lower);
          mutual.push([subName, null, true]);
        }
      }
    }
    return mutual;
  }

  // --- Rate-Limit-Safe Fetch Queue ---

  const pendingQueue = [];
  const inFlight = new Set();
  const visibleUsers = new Set();
  const listenersByUser = new Map(); // lowerUsername -> Set<callback>
  let queueRunning = false;
  let backoffUntil = 0;
  let scrollingUntil = 0;
  let consecutiveRateLimits = 0;

  window.addEventListener(
    'scroll',
    () => {
      scrollingUntil = Date.now() + CONFIG.SCROLL_PAUSE_MS;
    },
    { passive: true }
  );

  function notifyUserUpdate(lowerUser, data, status = 'ready', detail = '') {
    const set = listenersByUser.get(lowerUser);
    if (!set) return;
    for (const cb of set) {
      try {
        cb(data, status, detail);
      } catch {
        // Ignore stale node errors
      }
    }
  }

  function takeNextQueuedItem() {
    if (pendingQueue.length === 0) return null;
    // Always prioritize users currently visible in the viewport over scrolled-past users
    const visIdx = pendingQueue.findIndex((item) => item.priority || visibleUsers.has(item.lower));
    if (visIdx > 0) {
      const [item] = pendingQueue.splice(visIdx, 1);
      return item;
    }
    return pendingQueue.shift();
  }

  function enqueueUser(username, { priority = false, force = false } = {}) {
    const lower = username.toLowerCase();
    if (!force) {
      const cached = getCachedUser(username);
      if (cached) {
        notifyUserUpdate(lower, cached, 'ready');
        return;
      }
    }
    if (inFlight.has(lower)) return;
    const existingIdx = pendingQueue.findIndex((item) => item.lower === lower);
    if (existingIdx !== -1) {
      if (priority) {
        const [item] = pendingQueue.splice(existingIdx, 1);
        item.priority = true;
        item.force = item.force || force;
        pendingQueue.unshift(item);
      }
      return;
    }
    const item = { username, lower, force, priority };
    if (priority) {
      pendingQueue.unshift(item);
    } else {
      // Keep auto-queue small and focused on currently visible commenters
      if (pendingQueue.length >= CONFIG.MAX_AUTO_QUEUE) {
        const dropIdx = pendingQueue.findIndex((q) => !q.priority && !visibleUsers.has(q.lower));
        if (dropIdx !== -1) pendingQueue.splice(dropIdx, 1);
        else return;
      }
      pendingQueue.push(item);
    }
    if (!queueRunning) {
      runQueue();
    }
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function parseJsonResponse(status, text, retryAfterHeader) {
    if (status === 429) {
      const retryAfter = parseInt(retryAfterHeader || '0', 10);
      return { rateLimited: true, retryAfterSec: Number.isFinite(retryAfter) ? retryAfter : 0 };
    }
    if (status === 404) {
      return { notFound: true, status };
    }
    if (status < 200 || status >= 300) {
      return { error: `HTTP ${status}` };
    }
    try {
      const data = JSON.parse(text);
      return { ok: true, data };
    } catch {
      return { error: `Non-JSON response (HTTP ${status})` };
    }
  }

  function gmRequestJson(fullUrl) {
    return new Promise((resolve) => {
      try {
        GM.xmlHttpRequest({
          method: 'GET',
          url: fullUrl,
          anonymous: false,
          timeout: 15000,
          headers: { Accept: 'application/json' },
          onload(r) {
            const m = /retry-after:\s*(\d+)/i.exec(r.responseHeaders || '');
            resolve(parseJsonResponse(r.status, r.responseText || '', m ? m[1] : ''));
          },
          onerror() {
            resolve({ error: 'Network error (GM.xmlHttpRequest)' });
          },
          ontimeout() {
            resolve({ error: 'Request timed out' });
          },
        });
      } catch (err) {
        resolve({ error: `GM request failed: ${err && err.message ? err.message : String(err)}` });
      }
    });
  }

  async function fetchJsonSafe(path) {
    const fullUrl = path.startsWith('http') ? path : `https://www.reddit.com${path}`;
    if (typeof GM !== 'undefined' && typeof GM.xmlHttpRequest === 'function') {
      return gmRequestJson(fullUrl);
    }
    try {
      const resp = await window.fetch(fullUrl, { credentials: 'same-origin' });
      const text = await resp.text();
      return parseJsonResponse(resp.status, text, resp.headers.get('Retry-After') || '');
    } catch (err) {
      return { error: `Fetch failed: ${err && err.message ? err.message : String(err)}` };
    }
  }

  async function fetchUserProfile(username) {
    const encoded = encodeURIComponent(username);
    const aboutRes = await fetchJsonSafe(`/user/${encoded}/about.json`);
    if (aboutRes.rateLimited) return { rateLimited: true, retryAfterSec: aboutRes.retryAfterSec };
    if (aboutRes.notFound) {
      return {
        ok: true,
        entry: {
          username,
          unavailable: true,
          createdUtc: null,
          linkKarma: 0,
          commentKarma: 0,
          totalKarma: 0,
          subs: [],
          totalItems: 0,
          hiddenHistory: true,
          fetchedAt: Date.now(),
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
      await sleep(CONFIG.REQUEST_GAP_MS);
      const overviewRes = await fetchJsonSafe(
        `/user/${encoded}/overview.json?limit=${CONFIG.OVERVIEW_LIMIT}&raw_json=1`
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
        username: d.name || username,
        createdUtc: d.created_utc || null,
        linkKarma,
        commentKarma,
        totalKarma,
        isSuspended,
        subs,
        totalItems,
        hiddenHistory,
        fetchedAt: Date.now(),
      },
    };
  }

  async function runQueue() {
    if (queueRunning) return;
    queueRunning = true;
    try {
      while (pendingQueue.length > 0) {
        const now = Date.now();
        if (backoffUntil > now) {
          await sleep(backoffUntil - now);
        }
        const peek = pendingQueue[0];
        if (peek && !peek.priority && scrollingUntil > Date.now()) {
          await sleep(scrollingUntil - Date.now());
          continue;
        }
        const item = takeNextQueuedItem();
        if (!item) break;
        if (!item.priority && !visibleUsers.has(item.lower)) {
          // User already scrolled past this commenter; skip to save Reddit rate limit
          continue;
        }
        if (!item.force) {
          const cached = getCachedUser(item.username);
          if (cached) {
            notifyUserUpdate(item.lower, cached, 'ready');
            continue;
          }
        }
        inFlight.add(item.lower);
        notifyUserUpdate(item.lower, null, 'loading');
        try {
          const res = await fetchUserProfile(item.username);
          if (res.rateLimited) {
            consecutiveRateLimits++;
            const waitSec = Math.max(
              res.retryAfterSec || 0,
              Math.min(60, 10 * Math.pow(2, consecutiveRateLimits - 1))
            );
            backoffUntil = Date.now() + waitSec * 1000;
            pendingQueue.unshift(item);
            notifyUserUpdate(item.lower, null, 'rate_limited');
          } else if (res.ok && res.entry) {
            consecutiveRateLimits = 0;
            const prev = userCache[item.lower];
            const existingObs = prev && Array.isArray(prev.obs) ? [...prev.obs] : [];
            const curSub = getCurrentSubreddit();
            if (curSub && !existingObs.some((s) => s.toLowerCase() === curSub.toLowerCase())) {
              existingObs.push(curSub);
            }
            if (existingObs.length > 0) {
              res.entry.obs = existingObs;
            }
            setCachedUser(item.username, res.entry);
            notifyUserUpdate(item.lower, res.entry, 'ready');
          } else {
            const errMsg = res.error || 'Unknown error';
            console.warn('[RCB] Profile fetch failed for', item.username, errMsg);
            notifyUserUpdate(item.lower, null, 'error', errMsg);
          }
        } catch (err) {
          const errMsg = err && err.message ? err.message : String(err);
          console.warn('[RCB] Unexpected error for', item.username, errMsg);
          notifyUserUpdate(item.lower, null, 'error', errMsg);
        } finally {
          inFlight.delete(item.lower);
        }
        if (pendingQueue.length > 0) {
          await sleep(CONFIG.REQUEST_GAP_MS);
        }
      }
    } finally {
      queueRunning = false;
    }
  }

  // --- Floating Hover Dialog (Shadow DOM isolated) ---

  let dialogHost = null;
  let dialogShadow = null;
  let dialogBox = null;
  let activeDialogUser = null;
  let expandedDialogUser = null;
  let openTimer = null;
  let closeTimer = null;
  let activeAnchorRect = null;

  function ensureDialog() {
    if (dialogHost && document.body.contains(dialogHost)) return;
    dialogHost = document.createElement('div');
    dialogHost.id = 'rcb-hover-dialog-host';
    dialogHost.style.cssText =
      'all:initial!important;position:fixed!important;top:0!important;left:0!important;z-index:2147483647!important;pointer-events:none!important;';
    dialogShadow = dialogHost.attachShadow({ mode: 'open' });

    const style = document.createElement('style');
    style.textContent = `
      .rcb-card {
        position: fixed;
        width: 320px;
        max-width: calc(100vw - 24px);
        max-height: 420px;
        overflow-y: auto;
        border-radius: 10px;
        padding: 12px 14px;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        font-size: 12.5px;
        line-height: 1.4;
        box-shadow: 0 10px 30px rgba(0, 0, 0, 0.28);
        pointer-events: auto;
        display: none;
        box-sizing: border-box;
      }
      .rcb-card.light {
        background: #ffffff;
        color: #1c1c1c;
        border: 1px solid #d4d7dc;
      }
      .rcb-card.dark {
        background: #1a1a1b;
        color: #e6e7e9;
        border: 1px solid #343536;
      }
      .rcb-header {
        display: flex;
        justify-content: space-between;
        align-items: baseline;
        gap: 8px;
        margin-bottom: 6px;
        padding-bottom: 6px;
        border-bottom: 1px solid rgba(128, 128, 128, 0.25);
      }
      .rcb-user {
        font-weight: 700;
        font-size: 13.5px;
        text-decoration: none;
        color: inherit;
      }
      .rcb-user:hover { text-decoration: underline; }
      .rcb-meta {
        font-size: 11.5px;
        opacity: 0.85;
        margin-bottom: 8px;
      }
      .rcb-meta-row {
        display: flex;
        flex-wrap: wrap;
        gap: 6px 12px;
      }
      .rcb-warn {
        display: inline-block;
        margin-top: 4px;
        padding: 2px 6px;
        border-radius: 4px;
        font-size: 11px;
        font-weight: 600;
      }
      .rcb-warn.red { background: #dc2626; color: #ffffff; }
      .rcb-warn.amber { background: #d97706; color: #ffffff; }
      .rcb-section-title {
        font-size: 11px;
        font-weight: 700;
        text-transform: uppercase;
        letter-spacing: 0.04em;
        opacity: 0.72;
        margin: 9px 0 5px;
      }
      .rcb-sub-list {
        display: flex;
        flex-wrap: wrap;
        gap: 5px;
      }
      .rcb-sub-chip {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        padding: 2px 7px;
        border-radius: 999px;
        font-size: 11.5px;
        text-decoration: none;
        border: 1px solid rgba(128, 128, 128, 0.3);
        color: inherit;
      }
      .rcb-sub-chip:hover {
        border-color: #3b82f6;
      }
      .rcb-sub-chip.mutual {
        background: rgba(59, 130, 246, 0.16);
        border-color: rgba(59, 130, 246, 0.55);
        font-weight: 600;
      }
      .rcb-count {
        opacity: 0.75;
        font-size: 10.5px;
      }
      .rcb-empty {
        font-size: 11.5px;
        opacity: 0.72;
        font-style: italic;
      }
      .rcb-more-btn {
        background: transparent;
        border: 1px dashed rgba(128, 128, 128, 0.45);
        border-radius: 999px;
        color: inherit;
        font-size: 11px;
        padding: 2px 8px;
        cursor: pointer;
        opacity: 0.85;
      }
      .rcb-more-btn:hover {
        border-color: #3b82f6;
        opacity: 1;
      }
      .rcb-footer {
        display: flex;
        justify-content: space-between;
        align-items: center;
        margin-top: 10px;
        padding-top: 6px;
        border-top: 1px solid rgba(128, 128, 128, 0.2);
        font-size: 11px;
        opacity: 0.75;
      }
      .rcb-btn {
        background: transparent;
        border: 1px solid rgba(128, 128, 128, 0.4);
        border-radius: 5px;
        color: inherit;
        font-size: 11px;
        padding: 2px 7px;
        cursor: pointer;
      }
      .rcb-btn:hover {
        border-color: #3b82f6;
      }
    `;

    dialogBox = document.createElement('div');
    dialogBox.className = 'rcb-card';
    dialogBox.addEventListener('mouseenter', () => {
      if (closeTimer) {
        clearTimeout(closeTimer);
        closeTimer = null;
      }
    });
    dialogBox.addEventListener('mouseleave', () => {
      scheduleHideDialog();
    });

    dialogShadow.appendChild(style);
    dialogShadow.appendChild(dialogBox);
    document.body.appendChild(dialogHost);
  }

  function positionDialog(rect) {
    if (!dialogBox || !rect) return;
    const pad = 10;
    const cardW = 320;
    const cardH = Math.min(420, dialogBox.offsetHeight || 260);
    let left = rect.left;
    if (left + cardW > window.innerWidth - pad) {
      left = Math.max(pad, window.innerWidth - cardW - pad);
    }
    let top = rect.bottom + 6;
    if (top + cardH > window.innerHeight - pad) {
      top = Math.max(pad, rect.top - cardH - 6);
    }
    dialogBox.style.left = `${Math.round(left)}px`;
    dialogBox.style.top = `${Math.round(top)}px`;
  }

  function makeEl(tag, text, className) {
    const el = document.createElement(tag);
    if (text != null) el.textContent = text;
    if (className) el.className = className;
    return el;
  }

  function renderDialogContent(username, data, status, detail = '') {
    ensureDialog();
    dialogBox.className = `rcb-card ${isDarkTheme() ? 'dark' : 'light'}`;
    dialogBox.textContent = '';

    const header = makeEl('div', null, 'rcb-header');
    const userLink = makeEl('a', `u/${username}`, 'rcb-user');
    userLink.href = `/user/${encodeURIComponent(username)}`;
    userLink.target = '_blank';
    userLink.rel = 'noopener noreferrer';
    header.appendChild(userLink);
    dialogBox.appendChild(header);

    if (!data) {
      const msg =
        status === 'rate_limited'
          ? 'Reddit rate limit active. Waiting briefly before retrying...'
          : status === 'error'
          ? `Could not load profile (${detail || 'request failed'}).`
          : 'Loading account age and subreddit activity...';
      dialogBox.appendChild(makeEl('div', msg, 'rcb-empty'));
      if (status === 'error') {
        const footer = makeEl('div', null, 'rcb-footer');
        footer.appendChild(makeEl('span', 'Check browser console for [RCB] logs'));
        const retryBtn = makeEl('button', 'Retry', 'rcb-btn');
        retryBtn.type = 'button';
        retryBtn.addEventListener('click', (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          enqueueUser(username, { priority: true, force: true });
          renderDialogContent(username, null, 'loading');
        });
        footer.appendChild(retryBtn);
        dialogBox.appendChild(footer);
      }
      return;
    }

    if (data.unavailable) {
      dialogBox.appendChild(makeEl('div', 'Account unavailable or deleted.', 'rcb-empty'));
      return;
    }

    const age = formatAge(data.createdUtc);
    const meta = makeEl('div', null, 'rcb-meta');
    const row1 = makeEl('div', null, 'rcb-meta-row');
    row1.appendChild(makeEl('span', `Age: ${age.full}`));
    meta.appendChild(row1);

    const row2 = makeEl('div', null, 'rcb-meta-row');
    row2.appendChild(
      makeEl(
        'span',
        `Karma: ${formatKarma(data.totalKarma)} (${formatKarma(data.linkKarma)} post / ${formatKarma(data.commentKarma)} comment)`
      )
    );
    meta.appendChild(row2);

    if (data.isSuspended) {
      meta.appendChild(makeEl('div', 'Account suspended', 'rcb-warn red'));
    } else if (age.days !== null && age.days < CONFIG.NEW_ACCOUNT_RED_DAYS) {
      meta.appendChild(makeEl('div', `New account (< ${CONFIG.NEW_ACCOUNT_RED_DAYS} days)`, 'rcb-warn red'));
    } else if (age.days !== null && age.days < CONFIG.NEW_ACCOUNT_AMBER_DAYS) {
      meta.appendChild(makeEl('div', `Recent account (< ${CONFIG.NEW_ACCOUNT_AMBER_DAYS} days)`, 'rcb-warn amber'));
    }
    dialogBox.appendChild(meta);

    // Section 1: Mutual subreddits
    const mutual = getMutualSubreddits(data);
    const visitedCount = Object.keys(visitedSubs).length;
    dialogBox.appendChild(
      makeEl('div', `Mutual subreddits (${mutual.length})`, 'rcb-section-title')
    );
    if (mutual.length > 0) {
      const list = makeEl('div', null, 'rcb-sub-list');
      for (const [subName, count, isObservedOnly] of mutual) {
        const chip = makeEl('a', null, 'rcb-sub-chip mutual');
        chip.href = `/r/${encodeURIComponent(subName)}`;
        chip.target = '_blank';
        chip.rel = 'noopener noreferrer';
        chip.appendChild(document.createTextNode(`r/${subName}`));
        chip.appendChild(makeEl('span', isObservedOnly ? '(seen)' : `(${count})`, 'rcb-count'));
        list.appendChild(chip);
      }
      dialogBox.appendChild(list);
    } else {
      dialogBox.appendChild(
        makeEl(
          'div',
          `None matched (${visitedCount} visited subreddit${visitedCount === 1 ? '' : 's'} tracked locally).`,
          'rcb-empty'
        )
      );
    }

    // Section 2: Active subreddits
    dialogBox.appendChild(
      makeEl(
        'div',
        `Active subreddits (last ${data.totalItems} public items)`,
        'rcb-section-title'
      )
    );
    if (data.subs && data.subs.length > 0) {
      const list = makeEl('div', null, 'rcb-sub-list');
      const mutualSet = new Set(mutual.map(([s]) => s.toLowerCase()));
      const isExpanded = expandedDialogUser === username.toLowerCase();
      const visibleSubs = isExpanded ? data.subs : data.subs.slice(0, CONFIG.TOP_SUBS_DISPLAY);
      for (const [subName, count] of visibleSubs) {
        const isMut = mutualSet.has(subName.toLowerCase());
        const chip = makeEl('a', null, `rcb-sub-chip${isMut ? ' mutual' : ''}`);
        chip.href = `/r/${encodeURIComponent(subName)}`;
        chip.target = '_blank';
        chip.rel = 'noopener noreferrer';
        chip.appendChild(document.createTextNode(`r/${subName}`));
        chip.appendChild(makeEl('span', `(${count})`, 'rcb-count'));
        list.appendChild(chip);
      }
      if (data.subs.length > CONFIG.TOP_SUBS_DISPLAY) {
        const moreBtn = makeEl(
          'button',
          isExpanded ? 'Show less' : `+${data.subs.length - CONFIG.TOP_SUBS_DISPLAY} more`,
          'rcb-more-btn'
        );
        moreBtn.type = 'button';
        moreBtn.addEventListener('click', (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          expandedDialogUser = isExpanded ? null : username.toLowerCase();
          renderDialogContent(username, data, status, detail);
          if (activeAnchorRect) positionDialog(activeAnchorRect);
        });
        list.appendChild(moreBtn);
      }
      dialogBox.appendChild(list);
    } else if (data.hiddenHistory) {
      dialogBox.appendChild(
        makeEl('div', 'Public post/comment history is hidden or unavailable.', 'rcb-empty')
      );
      if (Array.isArray(data.obs) && data.obs.length > 0) {
        dialogBox.appendChild(
          makeEl('div', `Observed by you (${data.obs.length})`, 'rcb-section-title')
        );
        const obsList = makeEl('div', null, 'rcb-sub-list');
        for (const subName of data.obs.slice(0, CONFIG.TOP_SUBS_DISPLAY)) {
          const chip = makeEl('a', null, 'rcb-sub-chip mutual');
          chip.href = `/r/${encodeURIComponent(subName)}`;
          chip.target = '_blank';
          chip.rel = 'noopener noreferrer';
          chip.appendChild(document.createTextNode(`r/${subName}`));
          chip.appendChild(makeEl('span', '(seen)', 'rcb-count'));
          obsList.appendChild(chip);
        }
        dialogBox.appendChild(obsList);
      }
    } else {
      dialogBox.appendChild(makeEl('div', 'No recent public posts or comments.', 'rcb-empty'));
    }

    // Footer
    const footer = makeEl('div', null, 'rcb-footer');
    footer.appendChild(makeEl('span', `Updated ${formatCacheAge(data.fetchedAt)}`));
    const refreshBtn = makeEl('button', 'Refresh', 'rcb-btn');
    refreshBtn.type = 'button';
    refreshBtn.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      enqueueUser(username, { priority: true, force: true });
      renderDialogContent(username, null, 'loading');
    });
    footer.appendChild(refreshBtn);
    dialogBox.appendChild(footer);
  }

  function showDialogFor(username, anchorEl) {
    ensureDialog();
    if (closeTimer) {
      clearTimeout(closeTimer);
      closeTimer = null;
    }
    activeDialogUser = username.toLowerCase();
    activeAnchorRect = anchorEl.getBoundingClientRect();
    const cached = getCachedUser(username);
    renderDialogContent(username, cached, cached ? 'ready' : 'loading');
    dialogBox.style.display = 'block';
    positionDialog(activeAnchorRect);
    if (!cached) {
      enqueueUser(username, { priority: true });
    }
  }

  function scheduleShowDialog(username, anchorEl) {
    if (closeTimer) {
      clearTimeout(closeTimer);
      closeTimer = null;
    }
    if (openTimer) clearTimeout(openTimer);
    openTimer = setTimeout(() => {
      showDialogFor(username, anchorEl);
    }, CONFIG.HOVER_OPEN_DELAY_MS);
  }

  function scheduleHideDialog() {
    if (openTimer) {
      clearTimeout(openTimer);
      openTimer = null;
    }
    if (closeTimer) clearTimeout(closeTimer);
    closeTimer = setTimeout(() => {
      if (dialogBox) dialogBox.style.display = 'none';
      activeDialogUser = null;
      expandedDialogUser = null;
    }, CONFIG.HOVER_CLOSE_DELAY_MS);
  }

  // --- Inline Badge Rendering ---

  function styleBadgeElement(badgeWrap, supEl, pillEl, data, status) {
    const dark = isDarkTheme();

    let tier = 'neutral';
    let pillText = '...';
    let supText = '';

    if (!data) {
      if (status === 'rate_limited') pillText = 'paused';
      else if (status === 'error') pillText = '?';
    } else if (data.unavailable) {
      pillText = 'n/a';
    } else {
      const age = formatAge(data.createdUtc);
      if (data.isSuspended || (age.days !== null && age.days < CONFIG.NEW_ACCOUNT_RED_DAYS)) {
        tier = 'red';
      } else if (age.days !== null && age.days < CONFIG.NEW_ACCOUNT_AMBER_DAYS) {
        tier = 'amber';
      }
      const mutual = getMutualSubreddits(data);
      if (mutual.length > 0) {
        supText = String(mutual.length);
      }
      const karmaText = formatKarma(data.totalKarma);
      const suffix = data.isSuspended ? ' | susp' : data.hiddenHistory ? ' | hidden' : '';
      pillText = `${age.short} | ${karmaText}${suffix}`;
    }

    const renderKey = `${dark}|${tier}|${supText}|${pillText}`;
    if (pillEl.dataset.rcbKey === renderKey) return;
    pillEl.dataset.rcbKey = renderKey;

    if (supText) {
      supEl.style.cssText = [
        'display:inline-flex',
        'align-items:center',
        'justify-content:center',
        'font-size:10px',
        'font-weight:700',
        'line-height:1',
        'min-width:14px',
        'height:14px',
        'position:relative',
        'top:-5px',
        'margin:0 3px 0 2px',
        'padding:0 4px',
        'border-radius:999px',
        'box-sizing:border-box',
        'cursor:pointer',
        dark ? 'background:#1d4ed8;color:#eff6ff;' : 'background:#dbeafe;color:#1e40af;',
      ].join(';');
      supEl.textContent = supText;
    } else {
      supEl.style.display = 'none';
      supEl.textContent = '';
    }

    let bg = dark ? '#272729' : '#f1f3f5';
    let fg = dark ? '#b8bcc2' : '#495057';
    let border = dark ? '#3f4144' : '#d8dde2';
    if (tier === 'red') {
      bg = dark ? '#7f1d1d' : '#fee2e2';
      fg = dark ? '#fecaca' : '#991b1b';
      border = dark ? '#b91c1c' : '#fca5a5';
    } else if (tier === 'amber') {
      bg = dark ? '#78350f' : '#fef3c7';
      fg = dark ? '#fde68a' : '#92400e';
      border = dark ? '#b45309' : '#fcd34d';
    }

    pillEl.style.cssText = [
      'display:inline-flex',
      'align-items:center',
      'gap:4px',
      'margin-left:5px',
      'padding:1px 6px',
      'border-radius:999px',
      'font-size:11px',
      'font-weight:600',
      'line-height:1.35',
      'vertical-align:middle',
      'cursor:pointer',
      'white-space:nowrap',
      `background:${bg}`,
      `color:${fg}`,
      `border:1px solid ${border}`,
    ].join(';');
    pillEl.textContent = pillText;
  }

  function findAuthorAnchor(hostEl, username) {
    const lowerTarget = `/user/${username.toLowerCase()}`;
    const matchLink = (root) => {
      if (!root) return null;
      const links = root.querySelectorAll('a[href*="/user/"]');
      for (const a of links) {
        const href = (a.getAttribute('href') || '').toLowerCase();
        if (href.includes(lowerTarget)) {
          // Prefer the text username link over an avatar image link
          if ((a.textContent || '').trim().length > 0) return a;
        }
      }
      return null;
    };
    return matchLink(hostEl) || matchLink(hostEl.shadowRoot);
  }

  function attachBadgeToElement(hostEl) {
    if (!hostEl || hostEl.dataset.rcbAttached === '1') return;
    const username = (hostEl.getAttribute('author') || '').trim();
    if (!username || CONFIG.IGNORED_USERS.has(username.toLowerCase())) return;

    const anchor = findAuthorAnchor(hostEl, username);
    if (!anchor || !anchor.parentNode) return;

    hostEl.dataset.rcbAttached = '1';
    const lower = username.toLowerCase();

    const wrap = document.createElement('span');
    wrap.className = 'rcb-inline-wrap';
    wrap.style.cssText = 'display:inline-flex;align-items:center;vertical-align:baseline;';

    const supEl = document.createElement('sup');
    supEl.className = 'rcb-mutual-sup';
    supEl.style.display = 'none';

    const pillEl = document.createElement('span');
    pillEl.className = 'rcb-age-pill';

    wrap.appendChild(supEl);
    wrap.appendChild(pillEl);

    anchor.insertAdjacentElement('afterend', wrap);

    const onEnter = () => scheduleShowDialog(username, wrap);
    const onLeave = () => scheduleHideDialog();
    wrap.addEventListener('mouseenter', onEnter);
    wrap.addEventListener('mouseleave', onLeave);
    anchor.addEventListener('mouseenter', onEnter);
    anchor.addEventListener('mouseleave', onLeave);

    const updateFn = (data, status, detail = '') => {
      styleBadgeElement(wrap, supEl, pillEl, data, status);
      if (activeDialogUser === lower && dialogBox && dialogBox.style.display === 'block') {
        renderDialogContent(username, data, status, detail);
        if (activeAnchorRect) positionDialog(activeAnchorRect);
      }
    };

    if (!listenersByUser.has(lower)) {
      listenersByUser.set(lower, new Set());
    }
    listenersByUser.get(lower).add(updateFn);

    const cached = getCachedUser(username);
    if (cached) {
      const withSighting = recordUserSighting(username, cached);
      updateFn(withSighting, 'ready');
    } else {
      updateFn(null, 'queued');
      visibilityObserver.observe(hostEl);
    }
  }

  // --- Visibility Observer & DOM Mutation Watcher ---

  const visibilityObserver = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        const el = entry.target;
        const username = (el.getAttribute('author') || '').trim();
        if (!username || CONFIG.IGNORED_USERS.has(username.toLowerCase())) continue;
        const lower = username.toLowerCase();
        if (entry.isIntersecting) {
          visibleUsers.add(lower);
          // Only auto-fetch on comment threads; on fast-scrolling feeds, load on hover to protect infinite scroll
          if (isCommentThread()) {
            enqueueUser(username);
          }
        } else {
          visibleUsers.delete(lower);
        }
      }
    },
    { rootMargin: '80px 0px' }
  );

  function scanPage() {
    const nodes = document.querySelectorAll('shreddit-comment[author], shreddit-post[author]');
    for (const node of nodes) {
      if (node.dataset.rcbAttached !== '1') {
        attachBadgeToElement(node);
      }
    }
  }

  let scanTimer = null;
  function scheduleScan() {
    if (scanTimer) return;
    scanTimer = setTimeout(() => {
      scanTimer = null;
      scanPage();
    }, 300);
  }

  // Track SPA route changes on Reddit
  let lastPath = location.pathname;
  setInterval(() => {
    if (location.pathname !== lastPath) {
      lastPath = location.pathname;
      recordCurrentSubreddit();
      scheduleScan();
    }
  }, 1000);

  const domObserver = new MutationObserver((mutations) => {
    for (const m of mutations) {
      if (m.addedNodes && m.addedNodes.length > 0) {
        scheduleScan();
        break;
      }
    }
  });
  domObserver.observe(document.body, { childList: true, subtree: true });

  // Initial pass
  recordCurrentSubreddit();
  scanPage();
  setTimeout(scanPage, 1500);
})();
