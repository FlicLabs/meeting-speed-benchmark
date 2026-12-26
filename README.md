# meeting-speed-benchmark

Open-source Playwright + Chromium CDP + WebRTC `getStats()` harness for measuring real-world video meeting speed:

1. **Join-screen load weight & time** across broadband, 4G mobile (`1.6 Mbps / 150 ms / 4x CPU`), and bad hotel Wi-Fi / 3G (`400 kbps / 300 ms / 4x CPU`).
2. **Low-bandwidth call equivalency** (`clean`, `350 kbps`, and `150 kbps` symmetric uplink caps via `RTCRtpSender.setParameters()`, verified by `outbound-rtp` bytes sent) using the same synthetic `1280x720@30fps` moving talking-head canvas and `380 Hz` audio tone on every platform.

Live report & tables: https://meetful.com/speed

Built by the team behind Meetful because there was no public, reproducible benchmark comparing browser meeting platforms on bad Wi-Fi and 4G. Everything in this repo uses standard Chromium / WebRTC APIs only. **If you work on Zoom, Google Meet, Teams, Jitsi, Whereby, LiveKit, Daily, or any other WebRTC app, PRs adding adapters or challenging numbers are welcome.**

---

## Quick start

```bash
git clone https://github.com/FlicLabs/meeting-speed-benchmark.git
cd meeting-speed-benchmark
npm install
npx playwright install chromium
```

### 1. Run join-screen benchmark (cold cache + CDP throttling)

```bash
# Broadband desktop
node src/bench-join.mjs --targets meetful,zoom,jitsi --profile broadband --runs 3

# 4G mobile (1.6 Mbps down / 750 kbps up / 150 ms RTT / 4x CPU)
node src/bench-join.mjs --targets meetful,zoom,jitsi --profile mobile4g --runs 3

# Bad hotel Wi-Fi / 400 kbps 3G
node src/bench-join.mjs --targets meetful,zoom,jitsi --profile poor3g --runs 3

# Any custom meeting URL
node src/bench-join.mjs --url https://your-app.example/room --name YourApp --profile mobile4g --runs 3
```

### 2. Run 1:1 low-bandwidth WebRTC equivalency test

Opens two Chromium contexts pointed at the same live room URL, feeds both peers the identical synthetic moving `720p30` video + `380/440 Hz` audio stream, caps total video uplink bitrate, and diffs `RTCPeerConnection.getStats()` over an 8-second live window:

```bash
# 150 kbps severe 4G cap
node src/bench-equivalency.mjs --roomUrl "https://meetful.com/<room>" --cap 150000 --windowSec 8 --joinSelector "button:has-text('Join')"

# 350 kbps bad hotel Wi-Fi cap
node src/bench-equivalency.mjs --roomUrl "https://meetful.com/<room>" --cap 350000 --windowSec 8

# Uncapped broadband baseline
node src/bench-equivalency.mjs --roomUrl "https://meetful.com/<room>" --cap none --windowSec 8
```

---

## Latest published run (`2026-12-25`)

Full raw JSON: [`results/2026-12-25.json`](./results/2026-12-25.json)

### Join screen (cold, empty browser cache)

| Platform | Cold Weight (JS) | Desktop Cold | 4G Mobile Cold | 400 kbps / Bad Wi-Fi |
|---|---:|---:|---:|---:|
| **Meetful** | 481 KB (221 KB JS) | 0.65 s | 0.68 s | 1.97 s |
| **Zoom Web** | 3.10 MB (1.51 MB JS) | 2.41 s | 11.20 s | Timed out (>28 s) |
| **Google Meet** *(signed-in)* | 8.80 MB (16.8 MB decoded) | 5.73 s load | 30.60 s LCP | Sign-in wall / >60 s |
| **MS Teams Web** | 5.88 MB (5.78 MB JS) | 5.45 s | 36.74 s *(mobile blocked)* | Timed out (>60 s) |

### 1:1 low-bandwidth equivalency (`150 kbps` uplink cap, 8 s window)

| Platform | Decoded Video | Freezes | Uplink -> Downlink | Video Buffer |
|---|---|---:|---|---:|
| **Meetful 1:1 Direct** | 1280x720 @ 29.5 fps | 0 | 149 kbps -> 149 kbps | 8 ms |
| **Google Meet 1:1** | 1280x720 @ 28.6 fps | 0 | 148 kbps (H.265) -> **1,495 kbps (VP9)** | 118 ms (+26–68 ms RTT) |
| **MS Teams Web 1:1** | 320x180 @ 28.9 fps | 1 (0.25 s) | 139 kbps -> 140 kbps | 130 ms (+166 ms RTT) |

---

## Caveats & methodology notes

- **Same-host P2P vs WAN latency:** Both 1:1 peers ran on the same macOS host so glass-to-glass timestamps had zero clock skew. Meetful's `30 ms` 1:1 direct latency measures codec + browser pipeline time with near-zero local wire RTT; over real cross-country links, wire propagation adds on top. Meetful's 5-person edge SFU run (`122 ms` median) already includes real WAN transit to edge servers vs Google Meet's `283 ms` 1:1 cloud relay.
- **Auth walls:** Google Meet consumer rooms redirect unauthenticated guests to `accounts.google.com`, so Meet's room numbers were captured signed-in. Zoom Web requires host OAuth or its native client for live WebRTC media, so Zoom is only reported in directly measured join-screen tables and never estimated.
- **Numbers change:** Web apps ship updates every week. If a platform got faster or you spot a fairer setup, open an issue or PR with your JSON output and environment details.

## Submitting your platform or results

See [`CONTRIBUTING.md`](./CONTRIBUTING.md) to add an adapter in `adapters/index.mjs` or submit a dated JSON run under `results/`.

## License

MIT
