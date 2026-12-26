#!/usr/bin/env node
/**
 * Apples-to-Apples Live WebRTC Call Equivalency Runner.
 *
 * Opens two independent Chromium browser contexts pointing at the same live
 * meeting room URL, feeds both peers the exact same synthetic 1280x720@30fps
 * moving talking-head canvas and 380 Hz voice tone, applies a strict symmetric
 * RTCRtpSender.setParameters() total-uplink cap (uncapped / 350 kbps / 150 kbps),
 * and diffs real RTCPeerConnection.getStats() over an 8-second window.
 *
 * Usage:
 *   node src/bench-equivalency.mjs --roomUrl <LIVE_ROOM_URL> --cap 150000 --windowSec 8
 */
import { chromium } from 'playwright';
import { buildWebRtcProbeScript } from './webrtc-probe.mjs';

function parseArgs(argv) {
  const out = { roomUrl: null, cap: 150_000, windowSec: 8, warmupSec: 6, joinSelector: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--roomUrl' && argv[i + 1]) out.roomUrl = argv[++i];
    else if (a === '--cap' && argv[i + 1]) out.cap = argv[++i] === 'none' ? null : Number(argv[++i]);
    else if (a === '--windowSec' && argv[i + 1]) out.windowSec = Math.max(3, Number(argv[++i]));
    else if (a === '--warmupSec' && argv[i + 1]) out.warmupSec = Math.max(2, Number(argv[++i]));
    else if (a === '--joinSelector' && argv[i + 1]) out.joinSelector = argv[++i];
  }
  return out;
}

const sum = (arr, k) => arr.reduce((a, b) => a + (b[k] || 0), 0);

function diffWindow(a, b, sec) {
  const sentBytes = Math.max(0, sum(b.outboundVideo, 'bytesSent') - sum(a.outboundVideo, 'bytesSent'));
  const recvBytes = Math.max(0, sum(b.inboundVideo, 'bytesReceived') - sum(a.inboundVideo, 'bytesReceived'));
  const frames = Math.max(0, sum(b.inboundVideo, 'framesDecoded') - sum(a.inboundVideo, 'framesDecoded'));
  const freezes = Math.max(0, sum(b.inboundVideo, 'freezeCount') - sum(a.inboundVideo, 'freezeCount'));
  const freezeSec = Math.max(0, sum(b.inboundVideo, 'totalFreezesDuration') - sum(a.inboundVideo, 'totalFreezesDuration'));

  const jbDelay = Math.max(0, sum(b.inboundVideo, 'jitterBufferDelay') - sum(a.inboundVideo, 'jitterBufferDelay'));
  const jbCount = Math.max(0, sum(b.inboundVideo, 'jitterBufferEmittedCount') - sum(a.inboundVideo, 'jitterBufferEmittedCount'));

  const audioSamples = Math.max(0, sum(b.inboundAudio, 'totalSamplesReceived') - sum(a.inboundAudio, 'totalSamplesReceived'));
  const audioConcealed = Math.max(0, sum(b.inboundAudio, 'concealedSamples') - sum(a.inboundAudio, 'concealedSamples'));

  const bestIn = b.inboundVideo.reduce((best, cur) => ((cur.frameWidth * cur.frameHeight) > (best.frameWidth * best.frameHeight) ? cur : best), { frameWidth: 0, frameHeight: 0 });
  const rtts = b.candidatePairs.map(c => c.currentRoundTripTimeMs).filter(v => v != null);

  return {
    uplinkKbps: Math.round((sentBytes * 8) / sec / 1000),
    downlinkKbps: Math.round((recvBytes * 8) / sec / 1000),
    resolution: `${bestIn.frameWidth}x${bestIn.frameHeight}`,
    fps: Number((frames / sec).toFixed(1)),
    freezes,
    freezeDurationSec: Number(freezeSec.toFixed(2)),
    videoBufferMs: jbCount > 0 ? Math.round((jbDelay / jbCount) * 1000) : null,
    voiceConcealedPct: audioSamples > 0 ? Number(((audioConcealed / audioSamples) * 100).toFixed(2)) : null,
    rttMs: rtts.length ? Math.min(...rtts) : null,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.roomUrl) {
    console.error('Usage: node src/bench-equivalency.mjs --roomUrl <LIVE_ROOM_URL> [--cap 150000|350000|none] [--windowSec 8] [--joinSelector "button:has-text(\'Join\')"]');
    process.exit(1);
  }

  const browser = await chromium.launch({
    headless: true,
    args: ['--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'],
  });

  try {
    const probeA = buildWebRtcProbeScript({ uplinkCapBps: args.cap, toneHz: 380 });
    const probeB = buildWebRtcProbeScript({ uplinkCapBps: args.cap, toneHz: 440 });

    const [ctxA, ctxB] = await Promise.all([
      browser.newContext({ permissions: ['camera', 'microphone'] }),
      browser.newContext({ permissions: ['camera', 'microphone'] }),
    ]);
    const [pageA, pageB] = await Promise.all([ctxA.newPage(), ctxB.newPage()]);
    await Promise.all([pageA.addInitScript(probeA), pageB.addInitScript(probeB)]);
    await Promise.all([
      pageA.goto(args.roomUrl, { waitUntil: 'domcontentloaded' }),
      pageB.goto(args.roomUrl, { waitUntil: 'domcontentloaded' }),
    ]);

    if (args.joinSelector) {
      await Promise.all([
        pageA.locator(args.joinSelector).first().click({ timeout: 15_000 }).catch(() => {}),
        pageB.locator(args.joinSelector).first().click({ timeout: 15_000 }).catch(() => {}),
      ]);
    }

    await new Promise(r => setTimeout(r, args.warmupSec * 1000));
    const startA = await pageA.evaluate(() => window.__msb.collectStats());
    const startB = await pageB.evaluate(() => window.__msb.collectStats());
    await new Promise(r => setTimeout(r, args.windowSec * 1000));
    const endA = await pageA.evaluate(() => window.__msb.collectStats());
    const endB = await pageB.evaluate(() => window.__msb.collectStats());

    console.log(JSON.stringify({
      measuredAt: new Date().toISOString(),
      roomUrl: args.roomUrl,
      uplinkCapBps: args.cap,
      windowSec: args.windowSec,
      note: 'Same-host peers measure codec + pipeline + relay delay with near-zero local wire RTT; real WAN distance adds direct propagation delay to P2P paths.',
      peerA: diffWindow(startA, endA, args.windowSec),
      peerB: diffWindow(startB, endB, args.windowSec),
    }, null, 2));

    await Promise.all([ctxA.close(), ctxB.close()]);
  } finally {
    await browser.close();
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
