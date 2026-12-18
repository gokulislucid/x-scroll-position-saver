/**
 * X Scroll Position Saver — popup UI
 * Lists every saved profile, lets you filter, jump to, delete or clear all.
 */
'use strict';

const DEFAULTS = {
  enabled: true,
  saveDebounceMs: 400,
  minSaveDelta: 40,
  restoreTimeoutMs: 20000,
  restoreDelayMs: 250,
  showToast: true
};

const STORE_KEYS = ['scroll_positions', 'last_updated', 'anchors', 'settings'];

const $ = (sel) => document.querySelector(sel);

function storeGet(keys) {
  return new Promise((r) => chrome.storage.local.get(keys, (res) => r(res || {})));
}
function storeSet(obj) {
  return new Promise((r) => chrome.storage.local.set(obj, () => r()));
}

const data = {
  scroll_positions: {},
  last_updated: {},
  anchors: {},
  settings: { ...DEFAULTS }
};

/* ------------------------------------------------------------ formatting */

function relativeTime(ts) {
  if (!ts) return '';
  const seconds = Math.round((Date.now() - ts) / 1000);
  if (seconds < 45) return 'just now';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} hr ago`;
  const days = Math.round(hours / 24);
  if (days < 30) return `${days} day${days === 1 ? '' : 's'} ago`;
  const months = Math.round(days / 30);
  if (months < 12) return `${months} mo ago`;
  return `${Math.round(months / 12)} yr ago`;
}

function formatPx(y) {
  return `${Math.round(y).toLocaleString()} px`;
}

/** "alice/media" -> { handle: "alice", section: "media" } */
function splitKey(key) {
  const idx = key.indexOf('/');
  if (idx === -1) return { handle: key, section: '' };
  return { handle: key.slice(0, idx), section: key.slice(idx + 1) };
}

const SECTION_LABELS = {
  with_replies: 'replies',
  media: 'media',
  likes: 'likes',
  highlights: 'highlights',
  articles: 'articles',
  following: 'following',
  followers: 'followers',
  verified_followers: 'verified followers',
  lists: 'lists',
  topics: 'topics',
  subscriptions: 'subscriptions'
};

/* ------------------------------------------------------------------ rows */

function makeRow(key) {
  const y = data.scroll_positions[key];
  const { handle, section } = splitKey(key);

  const li = document.createElement('li');
  li.className = 'row';

  const avatar = document.createElement('span');
  avatar.className = 'avatar';
  avatar.textContent = handle.charAt(0) || '?';

  const meta = document.createElement('div');
  meta.className = 'meta';

  const link = document.createElement('a');
  link.className = 'handle';
  link.href = `https://x.com/${key}`;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.textContent = `@${handle}`;
  link.title = `Open x.com/${key}`;
  link.addEventListener('click', (e) => {
    e.preventDefault();
    chrome.tabs.create({ url: link.href });
    window.close();
  });

  const detail = document.createElement('span');
  detail.className = 'detail';
  const parts = [];
  if (section && SECTION_LABELS[section]) parts.push(SECTION_LABELS[section]);
  if (typeof y === 'number') {
    const pos = document.createElement('span');
    pos.className = 'pos';
    pos.textContent = formatPx(y);
    parts.push(pos.outerHTML);
  }
  const when = relativeTime(data.last_updated[key]);
  if (when) parts.push(when);
  detail.innerHTML = parts.join(' · ');

  meta.appendChild(link);
  meta.appendChild(detail);

  const remove = document.createElement('button');
  remove.className = 'remove';
  remove.type = 'button';
  remove.textContent = '\u00d7';
  remove.title = `Forget @${handle}`;
  remove.setAttribute('aria-label', `Forget ${handle}`);
  remove.addEventListener('click', () => deleteKey(key));

  li.appendChild(avatar);
  li.appendChild(meta);
  li.appendChild(remove);
  return li;
}

function render() {
  const query = $('#filter').value.trim().toLowerCase();
  const keys = Object.keys(data.scroll_positions)
    .filter((k) => !query || k.toLowerCase().includes(query))
    .sort(
      (a, b) => (data.last_updated[b] || 0) - (data.last_updated[a] || 0)
    );

  const list = $('#list');
  list.textContent = '';
  keys.forEach((k) => list.appendChild(makeRow(k)));

  const total = Object.keys(data.scroll_positions).length;
  $('#count').textContent = `${total} account${total === 1 ? '' : 's'} saved`;
  $('#clear').disabled = total === 0;

  const noResults = keys.length === 0;
  $('#list').hidden = noResults;
  $('#empty').hidden = !noResults;
  $('#empty').querySelector('.empty-title').textContent = query
    ? 'No matching accounts'
    : 'Nothing saved yet';
}

/* --------------------------------------------------------------- actions */

async function persist() {
  await storeSet({
    scroll_positions: data.scroll_positions,
    last_updated: data.last_updated,
    anchors: data.anchors,
    settings: data.settings
  });
}

async function deleteKey(key) {
  delete data.scroll_positions[key];
  delete data.last_updated[key];
  delete data.anchors[key];
  await persist();
  render();
}

async function clearAll() {
  data.scroll_positions = {};
  data.last_updated = {};
  data.anchors = {};
  await persist();
  render();
}

/* ------------------------------------------------------------------ init */

async function load() {
  const res = await storeGet(STORE_KEYS);
  data.scroll_positions = res.scroll_positions || {};
  data.last_updated = res.last_updated || {};
  data.anchors = res.anchors || {};
  data.settings = { ...DEFAULTS, ...(res.settings || {}) };

  $('#enabled').checked = data.settings.enabled !== false;
  $('#toast').checked = data.settings.showToast !== false;

  render();
}

$('#filter').addEventListener('input', render);

$('#clear').addEventListener('click', () => {
  if (Object.keys(data.scroll_positions).length === 0) return;
  if (window.confirm('Forget the saved scroll position for every account?')) {
    clearAll();
  }
});

$('#enabled').addEventListener('change', (e) => {
  data.settings.enabled = e.target.checked;
  persist();
});

$('#toast').addEventListener('change', (e) => {
  data.settings.showToast = e.target.checked;
  persist();
});

load();
