/**
 * X Scroll Position Saver — content script
 * ---------------------------------------------------------------------------
 * Remembers where you were on every X / Twitter profile and puts you back
 * there when you return, even though X is a single-page app that lazy-loads
 * its feed through infinite scroll.
 *
 * Design notes
 *  - Pure content script: reads/writes chrome.storage.local directly, no
 *    background service worker required (keeps it portable to Firefox MV3).
 *  - Saves are debounced (default 400 ms after scrolling stops) and ignored
 *    for sub-pixel jitter, so scrolling never causes storage thrash.
 *  - SPA navigation is detected through the Navigation API (when present),
 *    popstate/hashchange, a <title> MutationObserver and a cheap URL poll.
 *  - Restoring walks the feed downwards (nudging to the bottom to trigger
 *    X's infinite scroll) until the saved height is available, then aligns
 *    to the exact saved tweet when possible, falling back to raw pixels.
 *  - Anything the user does (wheel / touch / keys) cancels an in-flight
 *    restore so we never fight the user.
 */
(() => {
  'use strict';

  /* ----------------------------------------------------------------------- *
   * Configuration
   * ----------------------------------------------------------------------- */

  const DEFAULTS = {
    enabled: true,
    saveDebounceMs: 400, // wait this long after scrolling stops before writing
    minSaveDelta: 40, // ignore scroll deltas smaller than this (px)
    restoreTimeoutMs: 20000, // give up restoring after this long
    restoreDelayMs: 250, // small grace period once the feed first appears
    showToast: true // little "resumed where you left off" pill
  };

  // The three maps written into chrome.storage.local.
  const STORE_KEYS = ['scroll_positions', 'last_updated', 'anchors'];

  // Top-level paths on x.com that are NOT user profiles.
  const RESERVED = new Set([
    'home', 'explore', 'notifications', 'messages', 'search', 'settings',
    'compose', 'i', 'intent', 'share', 'login', 'logout', 'signup', 'tos',
    'privacy', 'about', 'help', 'account', 'ads', 'business', 'developers',
    'download', 'embed', 'en', 'follow', 'following', 'followers', 'hashtag',
    'topics', 'lists', 'bookmarks', 'communities', 'jobs', 'flight', 'grok',
    'premium', 'verified', 'creator', 'monetization', 'tweet', 'status',
    'media', 'photo', 'oauth', 'widgets', 'connect', 'auth', 'signin',
    'session', 'welcome', 'tips', 'rules', 'about-x', 'accessibility'
  ]);

  // Second path segment that identifies a sub-tab of a profile.
  const SECTIONS = new Set([
    'with_replies', 'media', 'likes', 'highlights', 'articles', 'following',
    'followers', 'verified_followers', 'lists', 'topics', 'photo',
    'subscriptions'
  ]);

  /* ----------------------------------------------------------------------- *
   * Tiny helpers
   * ----------------------------------------------------------------------- */

  const now = () => Date.now();
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

  /** chrome.storage.local.get wrapped as a promise (callback form = portable). */
  function storeGet(keys) {
    return new Promise((resolve) => {
      try {
        chrome.storage.local.get(keys, (res) => resolve(res || {}));
      } catch (err) {
        resolve({});
      }
    });
  }

  /* ----------------------------------------------------------------------- *
   * Scrolling primitives
   * ----------------------------------------------------------------------- */

  const scrollerEl = () => document.scrollingElement || document.documentElement;
  const scrollY = () =>
    window.scrollY || window.pageYOffset || scrollerEl().scrollTop || 0;
  const maxScroll = () =>
    Math.max(0, scrollerEl().scrollHeight - window.innerHeight);

  /* ----------------------------------------------------------------------- *
   * Profile detection  (SPA-aware, pure URL parsing)
   * ----------------------------------------------------------------------- */

  /**
   * @returns {{handle:string, section:string, key:string}|null}
   *  `key` is the storage key: "alice" for the main profile,
   *  "alice/media" for a sub-tab.
   */
  function parseProfile() {
    const parts = location.pathname.split('/').filter(Boolean);
    if (!parts.length) return null;

    let raw;
    try {
      raw = decodeURIComponent(parts[0]);
    } catch (err) {
      raw = parts[0];
    }
    const handle = raw.toLowerCase();

    if (RESERVED.has(handle)) return null;
    if (!/^[a-z0-9_]{1,15}$/.test(handle)) return null;

    const sub = (parts[1] || '').toLowerCase();
    if (sub === 'status') return null; // individual tweet permalink

    let key = handle;
    let section = 'posts';
    if (SECTIONS.has(sub)) {
      section = sub;
      key = `${handle}/${sub}`;
    }
    return { handle, section, key };
  }

  /* ----------------------------------------------------------------------- *
   * Tweet anchors — a more robust target than raw pixels
   * ----------------------------------------------------------------------- */

  const CELL_SEL = '[data-testid="cellInnerDiv"]';
  const STATUS_RE = /\/status\/(\d+)/;

  function statusIdOf(node) {
    const a = node.querySelector('a[href*="/status/"]');
    if (!a) return null;
    const m = STATUS_RE.exec(a.getAttribute('href') || '');
    return m ? m[1] : null;
  }

  /** Status id of the first tweet visible at the top of the viewport. */
  function findAnchorId() {
    const cells = document.querySelectorAll(CELL_SEL);
    for (let i = 0; i < cells.length; i += 1) {
      const rect = cells[i].getBoundingClientRect();
      if (rect.bottom <= 8) continue; // already scrolled past
      if (rect.top > window.innerHeight) break; // below the fold
      const id = statusIdOf(cells[i]);
      if (id) return id;
    }
    return null;
  }

  /** The feed cell that owns a given status id, if it is currently rendered. */
  function findCellByStatusId(id) {
    const links = document.querySelectorAll('a[href*="/status/"]');
    for (let i = 0; i < links.length; i += 1) {
      const m = STATUS_RE.exec(links[i].getAttribute('href') || '');
      if (m && m[1] === id) {
        return (
          links[i].closest(CELL_SEL) || links[i].closest('article') || links[i]
        );
      }
    }
    return null;
  }

  /* ----------------------------------------------------------------------- *
   * State
   * ----------------------------------------------------------------------- */

  const state = {
    settings: { ...DEFAULTS },
    key: null, // storage key of the profile we are currently on
    savedY: -Infinity, // last value handed to storage (delta guard)
    restoring: false,
    restoreToken: 0, // bumped to cancel an in-flight restore
    interrupted: false, // user scrolled during a restore
    saveTimer: 0
  };

  // Writes are chained so overlapping saves cannot clobber each other.
  let writeChain = Promise.resolve();

  function persist(key, y, anchor) {
    writeChain = writeChain
      .then(
        () =>
          new Promise((resolve) => {
            chrome.storage.local.get(STORE_KEYS, (res) => {
              const data = res || {};
              const positions = data.scroll_positions || {};
              const updated = data.last_updated || {};
              const anchors = data.anchors || {};

              positions[key] = Math.round(y * 10) / 10;
              updated[key] = now();
              if (anchor) anchors[key] = anchor;
              else delete anchors[key];

              chrome.storage.local.set(
                {
                  scroll_positions: positions,
                  last_updated: updated,
                  anchors
                },
                () => resolve()
              );
            });
          })
      )
      .catch(() => {});
    return writeChain;
  }

  /* ----------------------------------------------------------------------- *
   * Saving (debounced + throttled by delta)
   * ----------------------------------------------------------------------- */

  function saveNow(force) {
    if (!state.key || state.restoring) return;
    const y = scrollY();
    if (!force && Math.abs(y - state.savedY) < state.settings.minSaveDelta) {
      return;
    }
    state.savedY = y;
    persist(state.key, y, findAnchorId());
  }

  function scheduleSave() {
    if (!state.key || state.restoring) return;
    const key = state.key;
    clearTimeout(state.saveTimer);
    state.saveTimer = setTimeout(() => {
      state.saveTimer = 0;
      // The route may have changed while we waited — never write a stale
      // position to whatever profile the user is looking at now.
      if (key !== state.key) return;
      saveNow(false);
    }, state.settings.saveDebounceMs);
  }

  function cancelPendingSave() {
    clearTimeout(state.saveTimer);
    state.saveTimer = 0;
  }

  /** Write immediately — used when leaving a page / hiding the tab. */
  function flushSave() {
    cancelPendingSave();
    if (state.key && !state.restoring) saveNow(true);
  }

  /* ----------------------------------------------------------------------- *
   * Reading saved positions (with sub-tab -> profile fallback)
   * ----------------------------------------------------------------------- */

  async function readSaved(key) {
    const res = await storeGet(STORE_KEYS);
    const positions = res.scroll_positions || {};
    const anchors = res.anchors || {};

    let y = positions[key];
    let anchor = anchors[key];

    if (typeof y !== 'number' && anchor === undefined) {
      const base = key.split('/')[0];
      if (base !== key) {
        y = positions[base];
        anchor = anchors[base];
      }
    }

    if (typeof y !== 'number' && !anchor) return null;
    return { y: typeof y === 'number' ? y : 0, anchor: anchor || null };
  }

  /* ----------------------------------------------------------------------- *
   * Waiting helpers
   * ----------------------------------------------------------------------- */

  /** Resolve once the feed has rendered at least one cell (or we time out). */
  function waitForFeed(token, timeoutMs) {
    return new Promise((resolve) => {
      const hasFeed = () => !!document.querySelector(CELL_SEL);
      if (hasFeed()) return resolve(true);

      let done = false;
      const started = now();
      const finish = (ok) => {
        if (done) return;
        done = true;
        try {
          obs.disconnect();
        } catch (err) {}
        clearInterval(poll);
        resolve(ok);
      };

      const obs = new MutationObserver(() => {
        if (hasFeed()) finish(true);
      });
      obs.observe(document.documentElement, { childList: true, subtree: true });

      const poll = setInterval(() => {
        if (token !== state.restoreToken) finish(false);
        else if (hasFeed()) finish(true);
        else if (now() - started > timeoutMs) finish(false);
      }, 200);
    });
  }

  /** Resolve when the scroller grows past `startHeight`, or after `timeoutMs`. */
  function waitForGrowth(startHeight, timeoutMs) {
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        try {
          obs.disconnect();
        } catch (err) {}
        clearTimeout(timer);
        resolve(scrollerEl().scrollHeight > startHeight);
      };

      const obs = new MutationObserver(() => {
        if (scrollerEl().scrollHeight > startHeight) finish();
      });
      try {
        obs.observe(document.body, { childList: true, subtree: true });
      } catch (err) {}

      const timer = setTimeout(finish, timeoutMs);
    });
  }

  /* ----------------------------------------------------------------------- *
   * Restoration
   * ----------------------------------------------------------------------- */

  function finalScroll(top) {
    const target = clamp(top, 0, Math.max(0, maxScroll()));
    const current = scrollY();
    if (Math.abs(current - target) > 600) {
      // Teleport most of the way, then glide the last stretch smoothly.
      window.scrollTo(0, target > current ? target - 500 : target + 500);
    }
    window.scrollTo({ top: target, behavior: 'smooth' });
  }

  function alignCell(cell) {
    const rect = cell.getBoundingClientRect();
    finalScroll(scrollY() + rect.top);
  }

  /**
   * Walk the feed until the saved position is reachable, then jump to it.
   * X only renders a few screens of tweets, so we repeatedly nudge to the
   * bottom to provoke its infinite-scroll loader.
   */
  async function runRestoreLoop(token, saved) {
    const deadline = now() + state.settings.restoreTimeoutMs;
    const target = saved.y;
    let lastHeight = -1;
    let stalled = 0;

    while (now() < deadline) {
      if (token !== state.restoreToken || state.interrupted) return;

      // 1. Best case: the exact tweet we anchored to is rendered.
      if (saved.anchor) {
        const cell = findCellByStatusId(saved.anchor);
        if (cell) {
          alignCell(cell);
          return;
        }
      }

      // 2. Enough content loaded to honour the pixel target.
      if (scrollerEl().scrollHeight - window.innerHeight >= target - 2) {
        finalScroll(target);
        return;
      }

      // 3. Not enough content — nudge to the bottom to trigger loading.
      const height = scrollerEl().scrollHeight;
      if (height === lastHeight) {
        stalled += 1;
        if (stalled >= 5) break; // feed stopped growing (end / error)
      } else {
        stalled = 0;
        lastHeight = height;
      }

      window.scrollTo(0, height);
      await waitForGrowth(height, 800);
    }

    // Fallback: go as deep as the loaded content allows.
    if (token === state.restoreToken && !state.interrupted) {
      finalScroll(Math.min(target, maxScroll()));
    }
  }

  async function restoreFor(info) {
    const token = ++state.restoreToken;
    try {
      const saved = await readSaved(info.key);
      if (!saved || !state.settings.enabled) return;
      if (token !== state.restoreToken || state.key !== info.key) return;
      if (saved.y < 24 && !saved.anchor) return; // nothing meaningful saved

      await waitForFeed(token, 8000);
      if (token !== state.restoreToken || state.key !== info.key) return;

      if (state.settings.restoreDelayMs) {
        await wait(state.settings.restoreDelayMs);
      }
      if (token !== state.restoreToken) return;

      // Only input received *during* the loop aborts the restore; incidental
      // scroll activity while the page was loading is ignored.
      state.interrupted = false;

      const html = document.documentElement;
      const prevScrollBehavior = html.style.scrollBehavior;
      html.style.scrollBehavior = 'auto'; // make the loading nudges instant

      try {
        await runRestoreLoop(token, saved);
        await wait(420); // let the final smooth glide settle
      } finally {
        html.style.scrollBehavior = prevScrollBehavior;
      }

      if (state.settings.showToast && token === state.restoreToken) {
        showToast(saved.y);
      }
    } finally {
      // Hand scrolling back to the user (and the saver) exactly once.
      if (token === state.restoreToken) {
        const wasInterrupted = state.interrupted;
        state.restoring = false;
        state.savedY = -Infinity;
        // If the user grabbed the page mid-restore, their scroll events were
        // suppressed — persist where they actually ended up.
        if (wasInterrupted) saveNow(true);
      }
    }
  }

  /* ----------------------------------------------------------------------- *
   * "Resumed where you left off" toast (isolated in a shadow root)
   * ----------------------------------------------------------------------- */

  let toastHost = null;
  let toastTimer = 0;

  function showToast(y) {
    try {
      if (!toastHost) {
        toastHost = document.createElement('div');
        toastHost.id = 'xss-toast-host';
        toastHost.style.cssText =
          'position:fixed;left:16px;bottom:16px;z-index:2147483647;pointer-events:none;';
        const root = toastHost.attachShadow({ mode: 'open' });
        root.innerHTML =
          '<style>' +
          '.t{display:flex;align-items:center;gap:8px;font:600 13px/1.35 ' +
          '-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;' +
          'background:rgba(0,0,0,.82);color:#fff;padding:8px 13px;border-radius:999px;' +
          'box-shadow:0 6px 18px rgba(0,0,0,.4);backdrop-filter:blur(6px);' +
          'opacity:0;transform:translateY(6px);transition:opacity .18s ease,transform .18s ease;}' +
          '.t.on{opacity:1;transform:none;}' +
          '.d{width:7px;height:7px;border-radius:50%;background:#1d9bf0;flex:none;}' +
          '</style><div class="t" role="status"><span class="d"></span><span class="m"></span></div>';
        toastHost.__msg = root.querySelector('.m');
        toastHost.__box = root.querySelector('.t');
        (document.body || document.documentElement).appendChild(toastHost);
      }

      toastHost.__msg.textContent =
        'Resumed where you left off \u00b7 ' + Math.round(y).toLocaleString() + ' px';
      toastHost.__box.classList.add('on');
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => {
        try {
          toastHost.__box.classList.remove('on');
        } catch (err) {}
      }, 2600);
    } catch (err) {
      /* never let the toast break the page */
    }
  }

  /* ----------------------------------------------------------------------- *
   * Navigation — detect SPA route changes and (re)start tracking
   * ----------------------------------------------------------------------- */

  function refresh() {
    const info = state.settings.enabled ? parseProfile() : null;
    const key = info ? info.key : null;
    if (key === state.key) return;

    // Drop the outgoing page's pending debounce so it cannot land on the new
    // route. (The position itself was already saved while the user scrolled;
    // X resets scroll to 0 on route change, so flushing here would clobber it.)
    cancelPendingSave();

    state.key = key;
    state.restoreToken += 1; // cancel any restore still running
    state.restoring = !!info; // suppress saves until the new profile settles
    state.interrupted = false;
    state.savedY = -Infinity;

    if (info) restoreFor(info);
  }

  /* ----------------------------------------------------------------------- *
   * Boot
   * ----------------------------------------------------------------------- */

  let lastHref = location.href;

  function init() {
    storeGet(['settings']).then((res) => {
      state.settings = { ...DEFAULTS, ...(res.settings || {}) };
      refresh();
    });

    // --- saving -----------------------------------------------------------
    window.addEventListener(
      'scroll',
      () => {
        if (state.key && !state.restoring) scheduleSave();
      },
      { passive: true }
    );

    window.addEventListener('pagehide', flushSave);
    window.addEventListener('beforeunload', flushSave);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') flushSave();
    });

    // --- cancel a restore if the user takes over --------------------------
    const interrupt = () => {
      if (state.restoring) state.interrupted = true;
    };
    window.addEventListener('wheel', interrupt, {
      passive: true,
      capture: true
    });
    window.addEventListener('touchstart', interrupt, {
      passive: true,
      capture: true
    });
    window.addEventListener(
      'keydown',
      (e) => {
        if (!state.restoring) return;
        if (
          ['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].indexOf(
            e.key
          ) !== -1
        ) {
          state.interrupted = true;
        }
      },
      true
    );

    // --- navigation detection --------------------------------------------
    window.addEventListener('popstate', refresh);
    window.addEventListener('hashchange', refresh);

    try {
      if (window.navigation && window.navigation.addEventListener) {
        window.navigation.addEventListener('navigatesuccess', refresh);
      }
    } catch (err) {}

    // X updates <title> on every route change — a cheap extra trigger.
    try {
      const titleEl = document.querySelector('title');
      if (titleEl) {
        new MutationObserver(() => {
          if (location.href !== lastHref) {
            lastHref = location.href;
            refresh();
          }
        }).observe(titleEl, { childList: true, characterData: true, subtree: true });
      }
    } catch (err) {}

    // Belt-and-braces URL poll (catches anything the above might miss).
    setInterval(() => {
      if (location.href !== lastHref) {
        lastHref = location.href;
        refresh();
      }
    }, 250);

    // --- react to settings changes from the popup ------------------------
    try {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== 'local' || !changes.settings) return;
        state.settings = { ...DEFAULTS, ...(changes.settings.newValue || {}) };
        refresh();
      });
    } catch (err) {}
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})();
