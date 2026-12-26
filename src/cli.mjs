#!/usr/bin/env node
const cmd = process.argv[2];
const rest = process.argv.slice(3);

if (cmd === 'join') {
  process.argv = [process.argv[0], process.argv[1], ...rest];
  await import('./bench-join.mjs');
} else if (cmd === 'equivalency' || cmd === 'webrtc') {
  process.argv = [process.argv[0], process.argv[1], ...rest];
  await import('./bench-equivalency.mjs');
} else {
  console.log(`meeting-speed-benchmark

Usage:
  meeting-speed-bench join [--targets meetful,zoom,jitsi] [--profile broadband|mobile4g|poor3g] [--runs 3]
  meeting-speed-bench equivalency --roomUrl <URL> [--cap 150000|350000|none] [--windowSec 8]
`);
}
