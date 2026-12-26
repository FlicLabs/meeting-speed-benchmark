#!/usr/bin/env node
const cmd = process.argv[2];
const rest = process.argv.slice(3);

if (cmd === 'join') {
  process.argv = [process.argv[0], process.argv[1], ...rest];
  await import('./bench-join.mjs');
} else if (cmd === 'v2' || cmd === 'real-video') {
  process.argv = [process.argv[0], process.argv[1], ...rest];
  await import('./bench-v2-real-video.mjs');
} else if (cmd === 'prepare-fixtures') {
  process.argv = [process.argv[0], process.argv[1], ...rest];
  await import('./prepare-fixtures.mjs');
} else if (cmd === 'equivalency' || cmd === 'webrtc') {
  process.argv = [process.argv[0], process.argv[1], ...rest];
  await import('./bench-equivalency.mjs');
} else {
  console.log(`meeting-speed-benchmark v2

Usage:
  meeting-speed-bench prepare-fixtures [--outDir ./fixtures]
  meeting-speed-bench v2 [--origin https://meetful.com] [--profiles hotel350k,severe150k,bufferbloat] [--windowSec 20] [--out results/run.json]
  meeting-speed-bench join [--targets meetful,zoom,jitsi] [--profile broadband|mobile4g|poor3g] [--runs 3]
  meeting-speed-bench equivalency --roomUrl <URL> [--cap 150000|350000|none] [--windowSec 8]   (legacy v1 synthetic diagnostic)
`);
}
