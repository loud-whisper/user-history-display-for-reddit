# Privacy Policy

**User History Display for Reddit** sends zero telemetry, analytics, or personal information to any developer or third-party server. All network requests go directly from your browser to `www.reddit.com` using your existing Reddit session.

The extension (`browser.storage.local`) and userscript (`localStorage`) save three things on your own device:

- Subreddit names and visit counts from pages you open on `www.reddit.com`, used to calculate the mutual-subreddit badge.
- Public profile fields returned by Reddit (account creation date, karma totals, recent public subreddit counts) plus subreddits where you locally observed a commenter.
- Your chosen highlight thresholds, cache size limit, pacing delay, and display toggles.

To erase everything: click **Clear visited subs** and **Clear user cache** in the extension popup (or uninstall the extension). For the userscript, clear site data for `www.reddit.com` in your browser.
