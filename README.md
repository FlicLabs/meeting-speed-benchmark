# meeting-speed-benchmark (v2)

Open-source Playwright + Chromium CDP + Bidirectional UDP Packet-Shaper + `ffmpeg libvmaf` harness for measuring video meeting cold-load weight and low-bandwidth WebRTC performance:

1. **Live room cold-load benchmark (`src/bench-join.mjs`)**: Cold empty-cache measurements against an actual live room URL (`https://meetful.com/<room-code>` vs competitor join doors), reporting FCP, LCP, Join CTA visibility, bytes transferred at ready, full `load` time, total compressed weight, JS/CSS breakdown, and request count across broadband, 4G mobile (`1.6 Mbps / 150 ms / 4x CPU`), and 400 kbps 3G (`400 kbps / 300 ms / 4x CPU`).
2. **v2 real-video + bidirectional UDP packet-shaper + `libvmaf` harness (`src/bench-v2-real-video.mjs`)**: Feeds official **Xiph Johnny (`1280x720@30fps` Y4M)** talking-head video and **48 kHz mono human-cadence speech WAV** through a wire-byte-accurate bidirectional UDP packet shaper (`src/udp-shaper.mjs`: `pkt + 28 B` IPv4/UDP header, serialization timer, bounded FIFO queue / 1,500 ms bufferbloat, propagation RTT, seeded jitter, and seeded packet loss) over 20-second measured windows, scoring decoded frames via exact source-frame-aligned **`ffmpeg libvmaf` + `float_ssim` + `psnr`** alongside `requestVideoFrameCallback` temporal cadence and real-time frame age.

Live report & open telemetry: https://meetful.com/speed

**PRs adding platform adapters, Linux `tc netem` scripts, multi-clip Y4M tests, or challenging our methodology/numbers are welcome.**

---

## December 26, 2026 Methodology Upgrade (v1 Shorthand → v2 Real-Video Harness)

After we published v1 on December 25, 2026, feedback on Reddit (`r/WebRTC`) highlighted where several v1 headline summaries poorly represented what the scripts actually measured:

- `bench-join.mjs` originally pointed `meetful` at `https://meetful.com/` (the homepage) while comparing against signed-in Google Meet room LCP and desktop MS Teams, and our summary compressed unmatched milestones into an aggregate `54x` ratio.
- `bench-equivalency.mjs` (now kept strictly as a legacy v1 synthetic diagnostic) fed a synthetic canvas under a sender-only `setParameters()` cap over an 8-second lossless window without perceptual scoring (`VMAF` / `SSIM`), yet was summarized as `"720p at 150 kbps"`, `"16x sharper"` (equating pixel count with perceptual sharpness), and `"Zero freezes"`.
- Same-host 1:1 loopback latency (`30 ms`, ~0 ms wire RTT) reflected local pipeline latency rather than cloud-relayed WAN transit (`283 ms`).
- Google Meet's `1,495 kbps` downlink was observed on an uncapped receiver link without testing a throttled receiver.

We replaced those shorthand headlines on https://meetful.com/speed with exact route-matched numbers, fixed `adapters/index.mjs` to test a live Meetful room invitation URL (`POST /api/meeting`), and built the v2 real-video + packet-shaper + `libvmaf` harness below.

Running v2 immediately caught real bottlenecks in Meetful's own Dec 25 production stack (OpenH264 software fallback scoring `27.4 VMAF` at 350 kbps; loss-only congestion control pushing `552 kbps` into a `150 kbps` bottleneck with `1,240` queue drops; 8.0 s bufferbloat stalls at 0% loss) plus cold-load bloat (`632.6 KB / 66 requests`). All of those were fixed and shipped to production on Dec 26, 2026 — followed by Round 2 lazy module/CSS splitting and automated deploy-time speed budgets that pushed live rooms down to **`442.4 KB / 28 requests` (`1.74 s` on 400 kbps 3G)**.

---

## Quick start

```bash
git clone https://github.com/FlicLabs/meeting-speed-benchmark.git
cd meeting-speed-benchmark
npm install
npx playwright install chromium
```

### 1. Run live room cold-load benchmark (empty cache + CDP throttling)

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

### 2. Run v2 real-video + bidirectional UDP packet-shaper + `libvmaf` benchmark

Requires `ffmpeg` compiled with `libvmaf` (e.g. `brew install ffmpeg` on macOS).

```bash
# Step 1: Download official Xiph Johnny Y4M, tag frame-ID strip (rows 704..719, cropped out before VMAF),
#         extract clean 1280x704 reference PNGs, and generate 48 kHz human-cadence speech WAV
node src/prepare-fixtures.mjs

# Step 2: Run 20-second shaped runs against live meetful.com (or pass --appDir / --roomUrl)
node src/bench-v2-real-video.mjs \
  --origin https://meetful.com \
  --profiles hotel350k,bufferbloat,severe150k \
  --windowSec 20 \
  --warmupSec 6 \
  --out results/my-run.json

# Optional: compare codecs directly (--codec h264 | vp9 | av1)
node src/bench-v2-real-video.mjs --origin https://meetful.com --profiles hotel350k --codec vp9
```

---

## Latest published run (`2026-12-26`, v2)

Full raw JSON: [`results/2026-12-26-v2.json`](./results/2026-12-26-v2.json) (previous v1 archive: [`results/2026-12-25.json`](./results/2026-12-25.json))

### A. Real-Video (`Xiph Johnny 720p30` + `48 kHz` Speech) Bidirectional UDP Shaper (20 s windows, seed `20261226`)

*Scope note: compares Meetful's Dec 26 production build (AV1 `libaom` + BBR-style 10 s sliding-window min-RTT governor + Opus DTX) against Meetful's own Dec 25 baseline on identical hardware and seeds. Matched Linux `tc netem` cross-platform v2 runs against Google Meet, MS Teams, and Zoom are tracked in our v2 Roadmap issue.*

| Profile & Build | Spatial (`libvmaf` / SSIM / PSNR) | Temporal (Res / FPS / Freezes / Stale) | Latency & Shaper Queue | Audio & Wire |
|---|---|---|---|---|
| **Bad Hotel Wi-Fi** (`350k / 150ms / 20ms jit / 2% loss / 180ms q`) | | | | |
| Meetful Dec 25 Baseline (`H.264 OpenH264`) | 27.43 VMAF (P5 `0.0`) · 0.9175 · 28.97 dB | 320×180 · 19.9 fps · 10 freezes (3.70 s) · 15.0% stale | 173 ms age (323 P95) · 75 drops · 27.4 ms avg q | 0.00% concealed · 284 kbps wire |
| **Meetful Dec 26 v2 (`AV1 libaom` + BBR-RTT)** | **61.26 VMAF (+33.8)** (P5 `56.4`) · **0.9634** · **33.25 dB** | **640×360** · 12.9 fps · **4 freezes (1.20 s)** · **0.0% stale** | **0 queue drops** · **8.4 ms avg q** · 475 ms age | 2.73% concealed · **123 kbps wire** |
| **Router Bufferbloat** (`350k / 80ms / 10ms jit / 0% loss / 1,500ms q`) | | | | |
| Meetful Dec 25 Baseline (loss-only governor) | 37.14 VMAF (P5 `14.0`) · 0.9511 · 31.02 dB | 20.0 fps · 2 freezes (**8.00 s frozen!**) · 25.0% stale | 369 ms age (**3,347 P95!**) · 195 drops · 420 ms avg q | 1,409 ms audio buf · 365 kbps wire |
| **Meetful Dec 26 v2 (`AV1 libaom` + BBR-RTT)** | **56.63 VMAF (+19.5)** (P5 `43.5`) · **0.9648** · **32.65 dB** | **640×360** · 18.4 fps · 2 freezes (**2.51 s**, max gap 350 ms) · **5.0% stale** | **141 ms age (400 P95!)** · **0 drops** · **90 ms avg q** | **0.00% concealed** · **216 kbps wire** |
| **Severe 4G** (`150k / 200ms / 30ms jit / 5% loss / 220ms q`) | | | | |
| Meetful Dec 25 Baseline | 40.87 VMAF* (P5 `0.0`, only 66/80 matched) | 4.5 fps · 5 freezes (4.51 s, max 2.88 s) · **78.8% stale** | **2,219 ms age** (2,585 P95) · **1,240 queue drops** (44% loss!) | 2.17% concealed · 552 kbps sent |
| **Meetful Dec 26 v2 (`AV1 libaom` + BBR-RTT)** | 23.73 VMAF (P5 `6.7`, 80/80 matched) · 0.9303 | **320×180 · 10.9 fps** · max gap **449 ms** · **12.5% stale** | **211 ms age (530 P95!)** · **1 drop (-99.9%)** · 30.8 ms avg q | **0.16% concealed (99.84% speech)** · **107 kbps wire** |

### B. Empirical Codec Shootout (`350k / 150ms / 20ms jit / 2% loss`, Johnny 720p30 Y4M)

| Codec (Chromium) | Mean VMAF (P5) | SSIM | Resolution | Freezes (Duration) | Stale % | Encode ms/frame |
|---|---:|---:|---|---:|---:|---:|
| H.264 (`OpenH264`) | 27.43 (`0.00`) | 0.9175 | 320×180 | 10 (`3.70 s`) | 15.0% | 0.48 ms |
| VP9 (`libvpx`) | 31.37 (`0.00`) | 0.9384 | 480×270 | 4 (`2.32 s`) | 11.1% | 1.53 ms |
| **AV1 (`libaom` RT)** | **41.85 (`15.84`)** | **0.9544** | **480×270** | **3 (`0.76 s`)** | **5.6%** | **1.43 ms** |
| **AV1 + BBR-RTT Gov** | **61.26 (`56.39`)** | **0.9634** | **640×360** | 4 (`1.20 s`) | **0.0%** | 0.61–11.5 ms across profiles |

### C. Live Production Room Cold Load (`https://meetful.com/<room-code>`, empty cache, Dec 26 Round 2)

| Profile | FCP / LCP | Join Button Ready (`#gstartM`) | Full `load` / `/app.js` Ready | Total Weight & Requests |
|---|---|---|---|---|
| **Broadband Desktop** | **232 ms** direct (`908 ms` cross-US replay) | **234 ms** (`32.0 KB` at ready) | **469 ms – 1.23 s** (`/app.js` `187 KB br`, was `207 KB`) | **442.4 KB** · **28 reqs** (was `632.6 KB / 66 reqs`) |
| **4G Mobile (`1.6M/150ms/4x`)** | **484 – 600 ms** (`620 ms` LCP) | **563 – 712 ms** (`41.6 KB` at ready) | **2.03 – 2.30 s** (`/app.js` `@2.62 s`, was `3.48 s`) | **442.4 KB** · **28 reqs** (`218.3 KB` JS · `75.1 KB` CSS · `2` imgs) |
| **Poor 3G (`400k/300ms/4x`)** | **1.42 s / 1.44 s** (median `1.94 s`) | **1.74 s** (`42.7 KB` at ready, was `3.57 s` — **2.1× faster**) | **7.27 s** (was `11.51 s`, **`-4.24 s`**) | **442.4 KB** · **28 reqs** (`0` leaked auth/landing/stage assets) |

---

## Known Limitations & v2 Roadmap

1. **Cross-platform OS-level shaping (`tc netem`):** `src/udp-shaper.mjs` intercepts P2P host ICE candidates cleanly without `sudo`, which works great for direct P2P platforms like Meetful. Cloud-SFU platforms (Google Meet, MS Teams, Zoom) require OS-level network namespaces + `tc netem` bidirectional shaping on Linux — tracked in our public GitHub Issue so we can publish matched cross-platform v2 `libvmaf` tables.
2. **Clip diversity & statistical confidence:** v2 currently runs 20-second windows on Xiph Johnny; expanding to 60–120 s runs across multiple clips (high-motion, low-light) and 10+ randomized trials with confidence intervals is on the roadmap.
3. **Two-machine WAN latency & open handover harness:** Same-host latency tests measure local pipeline only; matched two-machine WAN latency tests and an open 30+ trial Wi-Fi→5G handover harness (separating audio gap from video frame freshness) are next.

## License

MIT
