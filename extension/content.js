(() => {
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

  const MAX_VISITED_SUBS = 2000;
  const SCROLL_PAUSE_MS = 800;
  const MAX_AUTO_QUEUE = 12;
  const HOVER_OPEN_DELAY_MS = 220;
  const HOVER_CLOSE_DELAY_MS = 260;
  const TOP_SUBS_DISPLAY = 12;
  const IGNORED_USERS = new Set(['[deleted]', '[removed]', 'automoderator', 'reddit']);

  let settings = { ...DEFAULT_SETTINGS };
  let visitedSubs = {};
  const memCache = new Map(); // lowerUser -> entry (fast in-page mirror)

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

  function isEntryFresh(entry) {
    if (!entry || !entry.t) return false;
    const ttlMs = Math.max(1, Number(settings.refreshDays) || 7) * 24 * 60 * 60 * 1000;
    return Date.now() - entry.t <= ttlMs;
  }

  // --- Storage helpers ---

  async function loadInitialState() {
    const stored = await ext.storage.local.get(['rcb_settings', 'rcb_visited_subs']);
    if (stored.rcb_settings && typeof stored.rcb_settings === 'object') {
      settings = { ...DEFAULT_SETTINGS, ...stored.rcb_settings };
    }
    if (stored.rcb_visited_subs && typeof stored.rcb_visited_subs === 'object') {
      visitedSubs = stored.rcb_visited_subs;
    }
  }

  let lastRecordedPath = null;

  async function recordCurrentSubreddit() {
    if (location.pathname === lastRecordedPath) return;
    lastRecordedPath = location.pathname;
    const sub = extractSubredditFromPath(location.pathname);
    if (!sub) return;
    const lower = sub.toLowerCase();
    if (lower === 'all' || lower === 'popular' || lower === 'mod') return;
    const existing = visitedSubs[lower];
    visitedSubs[lower] = {
      name: existing ? existing.name : sub,
      visits: (existing ? existing.visits : 0) + 1,
      lastSeen: Date.now(),
    };
    const keys = Object.keys(visitedSubs);
    if (keys.length > MAX_VISITED_SUBS) {
      keys
        .sort((a, b) => (visitedSubs[a].lastSeen || 0) - (visitedSubs[b].lastSeen || 0))
        .slice(0, keys.length - MAX_VISITED_SUBS)
        .forEach((k) => delete visitedSubs[k]);
    }
    await ext.storage.local.set({ rcb_visited_subs: visitedSubs });
  }

  async function readCachedUser(username) {
    const lower = username.toLowerCase();
    if (memCache.has(lower)) {
      return memCache.get(lower);
    }
    const key = `u:${lower}`;
    const stored = await ext.storage.local.get(key);
    const entry = stored[key] || null;
    if (entry) {
      memCache.set(lower, entry);
    }
    return entry;
  }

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

  async function recordUserSighting(username, entry) {
    const sub = getCurrentSubreddit();
    if (!sub || !entry || entry.na) return entry;
    const obs = Array.isArray(entry.obs) ? entry.obs : [];
    const lowerSub = sub.toLowerCase();
    if (obs.some((s) => s.toLowerCase() === lowerSub)) return entry;
    const updated = { ...entry, obs: [...obs, sub] };
    const lowerUser = username.toLowerCase();
    memCache.set(lowerUser, updated);
    await ext.storage.local.set({ [`u:${lowerUser}`]: updated });
    return updated;
  }

  function getMutualSubreddits(data) {
    if (!data) return [];
    const mutual = [];
    const seen = new Set();
    if (Array.isArray(data.s)) {
      for (const [subName, count] of data.s) {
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

  // --- Viewport-first rate-limit-safe fetch queue ---

  const pendingQueue = [];
  const inFlight = new Set();
  const visibleUsers = new Set();
  const listenersByUser = new Map();
  let queueRunning = false;
  let backoffUntil = 0;
  let scrollingUntil = 0;
  let consecutiveRateLimits = 0;

  window.addEventListener(
    'scroll',
    () => {
      scrollingUntil = Date.now() + SCROLL_PAUSE_MS;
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
        // Ignore detached elements
      }
    }
  }

  function rerenderAllLoadedUsers() {
    for (const [lower, set] of listenersByUser.entries()) {
      const entry = memCache.get(lower) || null;
      if (!entry) continue;
      for (const cb of set) {
        try {
          cb(entry, 'ready', '');
        } catch {
          // Ignore detached elements
        }
      }
    }
  }

  function takeNextQueuedItem() {
    if (pendingQueue.length === 0) return null;
    const visIdx = pendingQueue.findIndex((item) => item.priority || visibleUsers.has(item.lower));
    if (visIdx > 0) {
      const [item] = pendingQueue.splice(visIdx, 1);
      return item;
    }
    return pendingQueue.shift();
  }

  async function enqueueUser(username, { priority = false, force = false } = {}) {
    const lower = username.toLowerCase();
    if (!force) {
      const cached = await readCachedUser(username);
      if (cached) {
        // Show cached data immediately (even if stale, age never changes)
        notifyUserUpdate(lower, cached, 'ready');
        if (isEntryFresh(cached)) return;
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
      if (pendingQueue.length >= MAX_AUTO_QUEUE) {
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
          continue;
        }
        if (!item.force) {
          const cached = await readCachedUser(item.username);
          if (cached && isEntryFresh(cached)) {
            notifyUserUpdate(item.lower, cached, 'ready');
            continue;
          }
        }
        inFlight.add(item.lower);
        const existingCached = memCache.get(item.lower) || null;
        if (!existingCached) {
          notifyUserUpdate(item.lower, null, 'loading');
        }
        try {
          const res = await ext.runtime.sendMessage({
            type: 'RUC_FETCH_USER',
            username: item.username,
            gapMs: settings.requestGapMs,
            observedSub: getCurrentSubreddit(),
          });
          if (res && res.rateLimited) {
            consecutiveRateLimits++;
            const waitSec = Math.max(
              res.retryAfterSec || 0,
              Math.min(60, 10 * Math.pow(2, consecutiveRateLimits - 1))
            );
            backoffUntil = Date.now() + waitSec * 1000;
            pendingQueue.unshift(item);
            if (!existingCached) {
              notifyUserUpdate(item.lower, null, 'rate_limited');
            }
          } else if (res && res.ok && res.entry) {
            consecutiveRateLimits = 0;
            memCache.set(item.lower, res.entry);
            notifyUserUpdate(item.lower, res.entry, 'ready');
          } else {
            const errMsg = (res && res.error) || 'Request failed';
            console.warn('[RUC] Profile fetch failed for', item.username, errMsg);
            if (!existingCached) {
              notifyUserUpdate(item.lower, null, 'error', errMsg);
            }
          }
        } catch (err) {
          const errMsg = err && err.message ? err.message : String(err);
          console.warn('[RUC] Unexpected error for', item.username, errMsg);
          if (!existingCached) {
            notifyUserUpdate(item.lower, null, 'error', errMsg);
          }
        } finally {
          inFlight.delete(item.lower);
        }
        if (pendingQueue.length > 0) {
          await sleep(Math.max(400, Number(settings.requestGapMs) || 1200));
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
    dialogHost.id = 'ruc-hover-dialog-host';
    dialogHost.style.cssText =
      'all:initial!important;position:fixed!important;top:0!important;left:0!important;z-index:2147483647!important;pointer-events:none!important;';
    dialogShadow = dialogHost.attachShadow({ mode: 'open' });

    const style = document.createElement('style');
    style.textContent = `
      .ruc-card {
        position: fixed;
        width: 325px;
        max-width: calc(100vw - 24px);
        max-height: 430px;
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
      .ruc-card.light {
        background: #ffffff;
        color: #1c1c1c;
        border: 1px solid #d4d7dc;
      }
      .ruc-card.dark {
        background: #1a1a1b;
        color: #e6e7e9;
        border: 1px solid #343536;
      }
      .ruc-header {
        display: flex;
        justify-content: space-between;
        align-items: baseline;
        gap: 8px;
        margin-bottom: 6px;
        padding-bottom: 6px;
        border-bottom: 1px solid rgba(128, 128, 128, 0.25);
      }
      .ruc-user {
        font-weight: 700;
        font-size: 13.5px;
        text-decoration: none;
        color: inherit;
      }
      .ruc-user:hover { text-decoration: underline; }
      .ruc-meta {
        font-size: 11.5px;
        opacity: 0.88;
        margin-bottom: 8px;
      }
      .ruc-meta-row {
        display: flex;
        flex-wrap: wrap;
        gap: 6px 12px;
      }
      .ruc-warn {
        display: inline-block;
        margin-top: 5px;
        padding: 2px 7px;
        border-radius: 4px;
        font-size: 11px;
        font-weight: 600;
      }
      .ruc-warn.red { background: #dc2626; color: #ffffff; }
      .ruc-warn.amber { background: #d97706; color: #ffffff; }
      .ruc-section-title {
        font-size: 11px;
        font-weight: 700;
        text-transform: uppercase;
        letter-spacing: 0.04em;
        opacity: 0.72;
        margin: 9px 0 5px;
      }
      .ruc-sub-list {
        display: flex;
        flex-wrap: wrap;
        gap: 5px;
      }
      .ruc-sub-chip {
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
      .ruc-sub-chip:hover { border-color: #3b82f6; }
      .ruc-sub-chip.mutual {
        background: rgba(59, 130, 246, 0.16);
        border-color: rgba(59, 130, 246, 0.55);
        font-weight: 600;
      }
      .ruc-count {
        opacity: 0.75;
        font-size: 10.5px;
      }
      .ruc-empty {
        font-size: 11.5px;
        opacity: 0.72;
        font-style: italic;
      }
      .ruc-more-btn {
        background: transparent;
        border: 1px dashed rgba(128, 128, 128, 0.45);
        border-radius: 999px;
        color: inherit;
        font-size: 11px;
        padding: 2px 8px;
        cursor: pointer;
        opacity: 0.85;
      }
      .ruc-more-btn:hover {
        border-color: #3b82f6;
        opacity: 1;
      }
      .ruc-footer {
        display: flex;
        justify-content: space-between;
        align-items: center;
        margin-top: 10px;
        padding-top: 6px;
        border-top: 1px solid rgba(128, 128, 128, 0.2);
        font-size: 11px;
        opacity: 0.78;
      }
      .ruc-btn {
        background: transparent;
        border: 1px solid rgba(128, 128, 128, 0.4);
        border-radius: 5px;
        color: inherit;
        font-size: 11px;
        padding: 2px 7px;
        cursor: pointer;
      }
      .ruc-btn:hover { border-color: #3b82f6; }
    `;

    dialogBox = document.createElement('div');
    dialogBox.className = 'ruc-card';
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
    const cardW = 325;
    const cardH = Math.min(430, dialogBox.offsetHeight || 260);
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
    dialogBox.className = `ruc-card ${isDarkTheme() ? 'dark' : 'light'}`;
    dialogBox.textContent = '';

    const header = makeEl('div', null, 'ruc-header');
    const userLink = makeEl('a', `u/${username}`, 'ruc-user');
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
      dialogBox.appendChild(makeEl('div', msg, 'ruc-empty'));
      if (status === 'error') {
        const footer = makeEl('div', null, 'ruc-footer');
        footer.appendChild(makeEl('span', 'Check console for [RUC] logs'));
        const retryBtn = makeEl('button', 'Retry', 'ruc-btn');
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

    if (data.na) {
      dialogBox.appendChild(makeEl('div', 'Account unavailable or deleted.', 'ruc-empty'));
      return;
    }

    const age = formatAge(data.c);
    const meta = makeEl('div', null, 'ruc-meta');
    const row1 = makeEl('div', null, 'ruc-meta-row');
    row1.appendChild(makeEl('span', `Age: ${age.full}`));
    meta.appendChild(row1);

    const row2 = makeEl('div', null, 'ruc-meta-row');
    row2.appendChild(
      makeEl(
        'span',
        `Karma: ${formatKarma(data.tk)} (${formatKarma(data.lk)} post / ${formatKarma(data.ck)} comment)`
      )
    );
    meta.appendChild(row2);

    if (data.susp) {
      meta.appendChild(makeEl('div', 'Account suspended', 'ruc-warn red'));
    } else if (age.days !== null && age.days < settings.newAccountRedDays) {
      meta.appendChild(makeEl('div', `New account (< ${settings.newAccountRedDays} days)`, 'ruc-warn red'));
    } else if (age.days !== null && age.days < settings.newAccountAmberDays) {
      meta.appendChild(makeEl('div', `Recent account (< ${settings.newAccountAmberDays} days)`, 'ruc-warn amber'));
    }
    dialogBox.appendChild(meta);

    const mutual = getMutualSubreddits(data);
    const visitedCount = Object.keys(visitedSubs).length;
    dialogBox.appendChild(makeEl('div', `Mutual subreddits (${mutual.length})`, 'ruc-section-title'));
    if (mutual.length > 0) {
      const list = makeEl('div', null, 'ruc-sub-list');
      for (const [subName, count, isObservedOnly] of mutual) {
        const chip = makeEl('a', null, 'ruc-sub-chip mutual');
        chip.href = `/r/${encodeURIComponent(subName)}`;
        chip.target = '_blank';
        chip.rel = 'noopener noreferrer';
        chip.appendChild(document.createTextNode(`r/${subName}`));
        chip.appendChild(makeEl('span', isObservedOnly ? '(seen)' : `(${count})`, 'ruc-count'));
        list.appendChild(chip);
      }
      dialogBox.appendChild(list);
    } else {
      dialogBox.appendChild(
        makeEl(
          'div',
          `None matched (${visitedCount} visited subreddit${visitedCount === 1 ? '' : 's'} tracked locally).`,
          'ruc-empty'
        )
      );
    }

    dialogBox.appendChild(
      makeEl('div', `Active subreddits (last ${data.n || 0} public items)`, 'ruc-section-title')
    );
    if (data.s && data.s.length > 0) {
      const list = makeEl('div', null, 'ruc-sub-list');
      const mutualSet = new Set(mutual.map(([s]) => s.toLowerCase()));
      const isExpanded = expandedDialogUser === username.toLowerCase();
      const visibleSubs = isExpanded ? data.s : data.s.slice(0, TOP_SUBS_DISPLAY);
      for (const [subName, count] of visibleSubs) {
        const isMut = mutualSet.has(subName.toLowerCase());
        const chip = makeEl('a', null, `ruc-sub-chip${isMut ? ' mutual' : ''}`);
        chip.href = `/r/${encodeURIComponent(subName)}`;
        chip.target = '_blank';
        chip.rel = 'noopener noreferrer';
        chip.appendChild(document.createTextNode(`r/${subName}`));
        chip.appendChild(makeEl('span', `(${count})`, 'ruc-count'));
        list.appendChild(chip);
      }
      if (data.s.length > TOP_SUBS_DISPLAY) {
        const moreBtn = makeEl(
          'button',
          isExpanded ? 'Show less' : `+${data.s.length - TOP_SUBS_DISPLAY} more`,
          'ruc-more-btn'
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
    } else if (data.h) {
      dialogBox.appendChild(
        makeEl('div', 'Public post/comment history is hidden or unavailable.', 'ruc-empty')
      );
      if (Array.isArray(data.obs) && data.obs.length > 0) {
        dialogBox.appendChild(
          makeEl('div', `Observed by you (${data.obs.length})`, 'ruc-section-title')
        );
        const obsList = makeEl('div', null, 'ruc-sub-list');
        for (const subName of data.obs.slice(0, TOP_SUBS_DISPLAY)) {
          const chip = makeEl('a', null, 'ruc-sub-chip mutual');
          chip.href = `/r/${encodeURIComponent(subName)}`;
          chip.target = '_blank';
          chip.rel = 'noopener noreferrer';
          chip.appendChild(document.createTextNode(`r/${subName}`));
          chip.appendChild(makeEl('span', '(seen)', 'ruc-count'));
          obsList.appendChild(chip);
        }
        dialogBox.appendChild(obsList);
      }
    } else {
      dialogBox.appendChild(makeEl('div', 'No recent public posts or comments.', 'ruc-empty'));
    }

    const footer = makeEl('div', null, 'ruc-footer');
    footer.appendChild(makeEl('span', `Updated ${formatCacheAge(data.t)}`));
    const refreshBtn = makeEl('button', 'Refresh', 'ruc-btn');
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

  async function showDialogFor(username, anchorEl) {
    ensureDialog();
    if (closeTimer) {
      clearTimeout(closeTimer);
      closeTimer = null;
    }
    activeDialogUser = username.toLowerCase();
    activeAnchorRect = anchorEl.getBoundingClientRect();
    const cached = await readCachedUser(username);
    renderDialogContent(username, cached, cached ? 'ready' : 'loading');
    dialogBox.style.display = 'block';
    positionDialog(activeAnchorRect);
    if (!cached || !isEntryFresh(cached)) {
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
    }, HOVER_OPEN_DELAY_MS);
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
    }, HOVER_CLOSE_DELAY_MS);
  }

  // --- Inline Badge Rendering ---

  function styleBadgeElement(supEl, pillEl, data, status) {
    const dark = isDarkTheme();

    let tier = 'neutral';
    let pillText = '...';
    let supText = '';

    if (!data) {
      if (status === 'rate_limited') {
        pillText = 'paused';
      } else if (status === 'error') {
        pillText = '?';
      }
    } else if (data.na) {
      pillText = 'n/a';
    } else {
      const age = formatAge(data.c);
      if (data.susp || (age.days !== null && age.days < settings.newAccountRedDays)) {
        tier = 'red';
      } else if (age.days !== null && age.days < settings.newAccountAmberDays) {
        tier = 'amber';
      }
      const mutual = getMutualSubreddits(data);
      if (settings.showMutualSup && mutual.length > 0) {
        supText = String(mutual.length);
      }
      const parts = [age.short];
      if (settings.showKarma) parts.push(formatKarma(data.tk));
      if (data.susp) parts.push('susp');
      else if (data.h) parts.push('hidden');
      pillText = parts.join(' | ');
    }

    // Skip DOM/style rewrites if nothing actually changed (prevents blinking loops with Dark Reader / themes)
    const renderKey = `${dark}|${tier}|${supText}|${pillText}`;
    if (pillEl.dataset.rucKey === renderKey) return;
    pillEl.dataset.rucKey = renderKey;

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
        if (href.includes(lowerTarget) && (a.textContent || '').trim().length > 0) {
          return a;
        }
      }
      return null;
    };
    return matchLink(hostEl) || matchLink(hostEl.shadowRoot);
  }

  async function attachBadgeToElement(hostEl) {
    if (!hostEl || hostEl.dataset.rucAttached === '1') return;
    const username = (hostEl.getAttribute('author') || '').trim();
    if (!username || IGNORED_USERS.has(username.toLowerCase())) return;

    const anchor = findAuthorAnchor(hostEl, username);
    if (!anchor || !anchor.parentNode) return;

    hostEl.dataset.rucAttached = '1';
    const lower = username.toLowerCase();

    const wrap = document.createElement('span');
    wrap.className = 'ruc-inline-wrap';
    wrap.style.cssText = 'display:inline-flex;align-items:center;vertical-align:baseline;';

    const supEl = document.createElement('sup');
    supEl.className = 'ruc-mutual-sup';
    supEl.style.display = 'none';

    const pillEl = document.createElement('span');
    pillEl.className = 'ruc-age-pill';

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
      styleBadgeElement(supEl, pillEl, data, status);
      if (activeDialogUser === lower && dialogBox && dialogBox.style.display === 'block') {
        renderDialogContent(username, data, status, detail);
        if (activeAnchorRect) positionDialog(activeAnchorRect);
      }
    };

    if (!listenersByUser.has(lower)) {
      listenersByUser.set(lower, new Set());
    }
    listenersByUser.get(lower).add(updateFn);

    const cached = await readCachedUser(username);
    if (cached) {
      const withSighting = await recordUserSighting(username, cached);
      updateFn(withSighting, 'ready');
      if (!isEntryFresh(withSighting)) {
        visibilityObserver.observe(hostEl);
      }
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
        if (!username || IGNORED_USERS.has(username.toLowerCase())) continue;
        const lower = username.toLowerCase();
        if (entry.isIntersecting) {
          visibleUsers.add(lower);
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
      if (node.dataset.rucAttached !== '1') {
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

  // Live settings/storage sync across tabs
  ext.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    let shouldRerender = false;
    if (changes.rcb_settings && changes.rcb_settings.newValue) {
      settings = { ...DEFAULT_SETTINGS, ...changes.rcb_settings.newValue };
      shouldRerender = true;
    }
    if (changes.rcb_visited_subs && changes.rcb_visited_subs.newValue) {
      const oldKeys = Object.keys(visitedSubs).sort().join(',');
      visitedSubs = changes.rcb_visited_subs.newValue;
      const newKeys = Object.keys(visitedSubs).sort().join(',');
      if (oldKeys !== newKeys) {
        shouldRerender = true;
      }
    }
    if (shouldRerender) {
      rerenderAllLoadedUsers();
    }
  });

  // Boot
  loadInitialState().then(() => {
    recordCurrentSubreddit().catch(() => {});

    let lastPath = location.pathname;
    setInterval(() => {
      if (location.pathname !== lastPath) {
        lastPath = location.pathname;
        recordCurrentSubreddit().catch(() => {});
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

    scanPage();
    setTimeout(scanPage, 1500);
  });
})();
