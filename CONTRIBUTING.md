# Contributing to meeting-speed-benchmark

This benchmark is only useful if anyone can challenge it, re-run it, or add their own platform.

## 1. Add a meeting platform adapter

Add an entry to `adapters/index.mjs`:

```js
myplatform: {
  name: 'My Platform',
  url: 'https://example.com/join',
  readySelector: 'button, input',
  notes: 'Any auth/guest caveats.',
}
```

Requirements:
- Must point to a real public URL (no private staging secrets).
- Document any login walls or mobile web restrictions honestly in `notes`.

## 2. Submit a benchmark run

Run either script on your machine and commit the JSON output under `results/YYYY-MM-DD-<platform-or-region>.json` along with:
- OS, CPU, and Chromium version (`npx playwright --version`)
- Geographic region & ISP / connection type
- Exact CLI command used

## 3. Challenge a methodology choice

If you think a selector, warmup window, bitrate clamp, or codec rule unfairly penalizes any platform (including Zoom, Google Meet, Microsoft Teams, Jitsi, Whereby, or Meetful), open an issue or PR. Fixing harness bugs is how we caught two real bugs in Meetful before publishing.
