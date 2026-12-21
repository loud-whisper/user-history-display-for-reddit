# User History Display for Reddit

Show Reddit account age, karma, new-account highlights, mutual visited subreddits, and an active-subreddits hover card right next to usernames on new Reddit (`www.reddit.com`).

Everything runs locally in your browser. There is no external server, no tracking, and no API key required.

## Why I built this

Reddit threads increasingly attract extreme, polarizing comments designed to keep people angry or on edge. Checking every commenter's profile by hand is tedious, so this tool puts basic account context directly beside each username.

Seeing an account's age, karma, and active subreddits at a glance helps you judge whether a radical comment is coming from a regular community member, a fresh throwaway or bot account pushing hate and misinformation, or an older purchased account being used manually for the same purpose. It does not label anyone automatically; it just surfaces public context so you can decide how much weight to give a comment.

You can install it either as a **browser extension** (recommended, includes a settings GUI and a 50 MB local cache) or as a **userscript** (for Greasemonkey, Tampermonkey, or Violentmonkey).

## What it shows

- **Inline badge next to each username:** account age and total karma (for example, `20h | 39` or `8y 10m | 223`).
- **New-account color highlights:** red for accounts under 30 days (or suspended), amber for accounts under 90 days, neutral after that. Thresholds are customizable in the extension Options GUI.
- **Mutual subreddits superscript:** tracks subreddits you visit locally and shows a superscript count next to commenters who also participate in those communities.
- **Hover breakdown card:** hover over a username, superscript, or badge to view:
  - Join date, account age, and post/comment karma split.
  - **Mutual subreddits** (clickable links with activity counts).
  - **Active subreddits** from the user's last 100 public posts and comments, with a clickable **`+N more`** toggle to expand the full list.
  - **Local sightings `(seen)`** for users who turned on Reddit's "Curate your profile -> Hide All" setting: whenever you see them comment in a subreddit, that sighting is remembered locally.

## Option 1: Install as a Browser Extension (Recommended)

### Firefox (Desktop and Android)
- **Firefox Add-ons (AMO):** [Install from Firefox Add-ons](https://addons.mozilla.org/en-US/firefox/addon/reddit-user-context/)
- **Manual / temporary test load:**
  1. Download or clone this repository.
  2. Open `about:debugging#/runtime/this-firefox` in Firefox.
  3. Click **Load Temporary Add-on...** and select `extension/manifest.json`.

### Chrome, Edge, or Brave
1. Run `python3 scripts/build.py` to generate `dist/user-history-display-for-reddit-1.0.2-chrome.zip` (or copy `extension/manifest.chrome.json` over `manifest.json` in a copy of `extension/`).
2. Open `chrome://extensions`, enable **Developer mode**, and click **Load unpacked** pointing at the Chrome folder.

## Option 2: Install as a Userscript

Works in **Greasemonkey 4**, **Tampermonkey**, and **Violentmonkey** on desktop Firefox/Chrome (and mobile browsers that support userscript managers).

1. Install Greasemonkey, Tampermonkey, or Violentmonkey.
2. Click the direct install link: **[Install userscript (raw)](https://github.com/loud-whisper/user-history-display-for-reddit/raw/main/userscript/reddit-user-context.user.js)** and accept your manager's install prompt.
3. To inspect or copy the code manually instead, open [userscript/reddit-user-context.user.js](userscript/reddit-user-context.user.js).

Note: Use either the extension **or** the userscript, not both at the same time (running both will show two badges next to each username).

## What to expect at first

Context accumulates locally over time as you browse Reddit:
- **Stay signed in to Reddit:** logged-out sessions hit stricter anonymous rate limits and blocks from Reddit, so badges may not load when signed out.
- At the beginning, mutual subreddit counts will be small or zero until you have visited several subreddits you normally read.
- Brand-new threads briefly show `...` while visible commenters load one by one.
- To protect Reddit's own infinite scroll from rate limits, the tool does not auto-fetch on fast-scrolling main feeds (cached users still appear immediately, and uncached users load on hover), pauses background fetches while you scroll inside threads, and paces requests gently.

## Extension vs. Userscript

| Feature | Extension (`extension/`) | Userscript (`userscript/`) |
|---|---|---|
| Inline age, karma, new-account highlights | Yes | Yes |
| Mutual subreddits superscript + hover card | Yes | Yes |
| Clickable `+N more` + hidden-profile sightings | Yes | Yes |
| Options / Popup GUI | Yes | Edit constants in file |
| Local cache limit | 50 MB default (5 to 200 MB) | ~500 users (`localStorage`) |

## Building release zips

```bash
python3 scripts/build.py
```

Outputs clean Firefox and Chrome `.zip` packages inside `dist/`.

## Privacy, License, and Support

- Privacy policy: [PRIVACY.md](PRIVACY.md)
- License: [MIT](LICENSE)
- Issues and feedback: [open an issue](../../issues) with your browser, version, and what happened.

If you find this useful and want to support future projects, you can contribute through [GitHub Sponsors](https://github.com/sponsors/loud-whisper) or [Ko-fi](https://ko-fi.com/vm1700).

## Credits

Built by loud-whisper using mix of LLMs.
