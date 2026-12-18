# X Scroll Position Saver

A lightweight **Manifest V3** browser extension for **X (Twitter)** that remembers where
you stopped scrolling on **every profile, independently**, and puts you right back there
when you return — even after a refresh, a tab close, or a restart.

X is a single-page app with an infinite-scroll feed, so a naive "save `scrollY`, restore
`scrollY`" approach fails: the content simply isn't loaded yet. This extension solves that
by re-walking the feed until the saved position is reachable, then aligning to the exact
tweet you were looking at.

---

## Features

| | |
|---|---|
| 🧠 **Per-account memory** | Each handle (`@alice`, `@bob`, …) gets its own saved position. Profile sub-tabs (`/media`, `/likes`, `/with_replies`, …) are tracked separately too. |
| 💾 **Survives everything** | Refresh, SPA navigation, tab close, browser restart — positions live in `chrome.storage.local`. |
| ⚡ **Debounced & throttled** | Writes happen ~400 ms after you stop scrolling, and sub-40 px jitter is ignored, so there is essentially zero scroll overhead. |
| 🔗 **Tweet-anchored restore** | Alongside the pixel offset it remembers the top visible tweet's id, so restoration stays accurate even when the feed has changed. |
| ♾️ **Infinite-scroll aware** | Automatically nudges X's loader until enough tweets are rendered, then glides to the saved spot. |
| ✋ **Never fights the user** | Wheel / touch / arrow-key input instantly cancels an in-flight restore. |
| 🔀 **Robust SPA routing** | Detects navigation via the Navigation API, `popstate`/`hashchange`, a `<title>` observer and a fallback URL poll. |
| 🎛️ **Popup UI** | Search, jump to, delete individual accounts, clear all, and a master on/off switch. |
| 🌐 **Chrome + Firefox** | One codebase, one manifest. |

---

## Install

### Chrome / Edge / Brave (Chromium)

1. Open `chrome://extensions`.
2. Turn on **Developer mode** (top-right).
3. Click **Load unpacked** and select the extension folder (the repository root).
4. Pin the extension so you can reach the popup.

### Firefox

**Temporary (for development):**

1. Open `about:debugging#/runtime/this-firefox`.
2. Click **Load Temporary Add-on…**.
3. Pick `manifest.json` inside this folder.

**Packaged (`web-ext`):**

```bash
npx web-ext build --source-dir . --artifacts-dir dist
```

Then install the generated `.zip` via `about:addons` → gear → *Install Add-on From File*
(you may need `xpinstall.signatures.required = false` in `about:config` for unsigned builds).

---

## Usage

1. Open any profile, e.g. `https://x.com/jack`.
2. Scroll as far as you like — the position is saved automatically.
3. Navigate away, refresh, or close the tab.
4. Come back to that profile → you are dropped back exactly where you left off, with a
   small *"Resumed where you left off"* pill.

Click the toolbar icon to manage saved accounts:

- **Toggle** the extension on/off.
- **Filter** accounts by handle.
- **Click a handle** to open that profile in a new tab.
- **×** forgets a single account; **Clear all** wipes everything.
- **"Show the resumed toast"** toggles the on-page notification.

---

## How it works

```
content.js
├─ parseProfile()             /alice/media  →  key "alice/media"
├─ findAnchorId()             top visible tweet id (stable across reloads)
│
├─ SAVING                     scroll ──debounce 400ms──▶ chrome.storage.local
│                             + flush on pagehide / visibility:hidden
│
├─ RESTORING                  read key ─▶ wait for feed ─▶ walk the feed:
│                                • anchor tweet rendered?     → align to it
│                                • enough height loaded?      → jump to pixel offset
│                                • otherwise nudge to bottom  → trigger infinite scroll
│                             give up after 20s, fall back to deepest reachable point
│
└─ NAVIGATION                 Navigation API + popstate/hashchange + <title> observer + 250ms URL poll
```

### Storage structure

Everything lives under `chrome.storage.local`:

```json
{
  "scroll_positions": {
    "alice": 1450.5,
    "alice/media": 8200,
    "bob": 0
  },
  "last_updated": {
    "alice": 1718500000000,
    "alice/media": 1718500200000,
    "bob": 1718499000000
  },
  "anchors": {
    "alice": "1781234567890123456",
    "alice/media": "1781987654321098765"
  },
  "settings": {
    "enabled": true,
    "saveDebounceMs": 400,
    "minSaveDelta": 40,
    "restoreTimeoutMs": 20000,
    "restoreDelayMs": 250,
    "showToast": true
  }
}
```

- `scroll_positions` — pixel offset per key (profiles and sub-tabs).
- `last_updated` — epoch ms of the last write (used for sorting in the popup).
- `anchors` — the status id of the top visible tweet (optional accuracy boost).
- `settings` — shared with the popup; changes apply live via `storage.onChanged`.

---

## Project layout

```
manifest.json          Manifest V3 definition (Chrome + Firefox)
content.js             All tracking / restoration logic (the meat)
popup.html/.css/.js    Toolbar popup: list, filter, delete, toggles
icons/                 Generated PNG icons (16/32/48/128)
tools/make-icons.ps1   Regenerates the icons (Windows PowerShell)
```

### Regenerating icons

```powershell
powershell -ExecutionPolicy Bypass -File .\tools\make-icons.ps1
```

---

## Tuning

The defaults live in `DEFAULTS` at the top of **both** `content.js` and `popup.js`:

| Setting | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Master switch. |
| `saveDebounceMs` | `400` | Wait after scrolling stops before writing. |
| `minSaveDelta` | `40` | Ignore scroll movements smaller than this (px). |
| `restoreTimeoutMs` | `20000` | Give up walking the feed after this long. |
| `restoreDelayMs` | `250` | Grace period after the feed first renders. |
| `showToast` | `true` | Show the on-page confirmation pill. |

You can change them live from the popup (the two exposed ones) or by editing the defaults.

---

## Troubleshooting

**Nothing is restored / the popup stays empty.**
Make sure you are on a *profile* URL (`x.com/<handle>`). Utility routes such as `/home`,
`/explore`, `/notifications`, `/search`, `/i/...` and individual tweet pages
(`/<handle>/status/<id>`) are intentionally ignored.

**It restores to roughly the right place, not exactly.**
Deep positions depend on X having loaded enough tweets. Increase `restoreTimeoutMs`, or
scroll a moment longer before leaving so the anchor tweet is captured.

**The page jumps while restoring.**
That is the extension fast-forwarding the feed to trigger X's loader. It is cancelled the
moment you scroll yourself. You can lower `restoreTimeoutMs` if you would rather it settle
sooner.

**Chrome warns about `browser_specific_settings`.**
That key is for Firefox; Chrome ignores it and only logs a harmless notice.

---

## Notes & limitations

- Only the **main document** is instrumented (`all_frames: false`); X's feed lives there.
- X could change its DOM (`data-testid="cellInnerDiv"`); if restoration regresses, that is
  the first selector to check in `content.js`.
- No background service worker is required — keeping the extension portable and idle-free.

## License

MIT — do whatever you like.
