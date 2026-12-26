#!/usr/bin/env node
/**
 * v2 Real-Video + True Bidirectional UDP Packet-Shaper + ffmpeg libvmaf Harness
 *
 * Replaces v1's synthetic canvas and sender-only setParameters() cap with:
 *   - Real Xiph Johnny 1280x720@30fps Y4M talking-head video
 *   - Real 48 kHz mono speech WAV with natural DTX pauses
 *   - True bidirectional wire-byte UDP packet shaper (28 B IPv4/UDP header, FIFO queue /
 *     1,500 ms bufferbloat, propagation RTT, seeded jitter, seeded packet loss)
 *   - Lossless decoded receiver frame capture + exact source frame-ID alignment
 *   - 3-Axis quality via ffmpeg libvmaf + float_ssim + psnr, rVFC temporal cadence, & frame age
 *
 * Prerequisites:
 *   node src/prepare-fixtures.mjs
 *
 * Examples:
 *   # Against a live Meetful room (creates fresh rooms per profile via /api/meeting)
 *   node src/bench-v2-real-video.mjs --origin https://meetful.com --profiles hotel350k,severe150k,bufferbloat
 *
 *   # Against a fixed room URL (any P2P WebRTC app using host ICE candidates)
 *   node src/bench-v2-real-video.mjs --roomUrl "https://meetful.com/<room>" --joinSelector "#gstartM"
 *
 *   # Against a local Meetful checkout
 *   node src/bench-v2-real-video.mjs --appDir ../meetful --profiles hotel350k,bufferbloat,severe150k
 */
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { createBidirectionalUdpShaper } from './udp-shaper.mjs';

export const SHAPER_PROFILES = {
  broadband:   { label: 'Broadband (20M / 20ms / 0% loss)', capacityBps: 20_000_000, rttMs: 20,  jitterMs: 2,  lossPct: 0, maxQueueMs: 50 },
  hotel350k:   { label: 'Bad Hotel Wi-Fi (350k / 150ms / 20ms jit / 2% loss)', capacityBps: 350_000, rttMs: 150, jitterMs: 20, lossPct: 2, maxQueueMs: 180 },
  severe150k:  { label: 'Severe 4G (150k / 200ms / 30ms jit / 5% loss)', capacityBps: 150_000, rttMs: 200, jitterMs: 30, lossPct: 5, maxQueueMs: 220 },
  bufferbloat: { label: 'Bufferbloat (350k / 80ms / 1500ms queue / 0% loss)', capacityBps: 350_000, rttMs: 80,  jitterMs: 10, lossPct: 0, maxQueueMs: 1500 },
  severe150k_clean: { label: 'Tight 150k (150k / 80ms / 10ms jit / 0% loss)', capacityBps: 150_000, rttMs: 80, jitterMs: 10, lossPct: 0, maxQueueMs: 200 },
};

function parseArgs(argv) {
  const out = {
    origin: null,
    roomUrl: null,
    appDir: null,
    joinSelector: '#gstartM',
    fixturesDir: path.resolve('./fixtures'),
    profiles: ['hotel350k', 'severe150k', 'bufferbloat'],
    warmupSec: 6,
    windowSec: 20,
    seed: 20261226,
    codecOverride: null, // optional: 'av1' | 'vp9' | 'h264'
    tag: 'v2-run',
    out: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--origin') out.origin = argv[++i].replace(/\/+$/, '');
    else if (a === '--roomUrl') out.roomUrl = argv[++i];
    else if (a === '--appDir') out.appDir = path.resolve(argv[++i]);
    else if (a === '--joinSelector') out.joinSelector = argv[++i];
    else if (a === '--fixturesDir') out.fixturesDir = path.resolve(argv[++i]);
    else if (a === '--profiles') out.profiles = argv[++i].split(',').filter(Boolean);
    else if (a === '--warmupSec') out.warmupSec = Number(argv[++i]);
    else if (a === '--windowSec') out.windowSec = Number(argv[++i]);
    else if (a === '--seed') out.seed = Number(argv[++i]);
    else if (a === '--codec') out.codecOverride = argv[++i];
    else if (a === '--tag') out.tag = argv[++i];
    else if (a === '--out') out.out = path.resolve(argv[++i]);
  }
  if (!out.origin && !out.roomUrl && !out.appDir) out.origin = 'https://meetful.com';
  return out;
}

async function bootLocalServer(appDir) {
  const port = 18000 + Math.floor(Math.random() * 8000);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-v2bench-'));
  const proc = spawn(process.execPath, ['server.js'], {
    cwd: appDir,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      NODE_ENV: 'test',
      HOST: '127.0.0.1',
      PORT: String(port),
      QALIGN_NO_ASR_FETCH: '1',
      QALIGN_NO_SWEEP: '1',
      QALIGN_NO_REMIND: '1',
      QALIGN_DATA: dataDir,
      SESSION_SECRET: 'bench-secret',
      SITE_HOST: `127.0.0.1:${port}`,
    },
  });
  const origin = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`${origin}/api/health`);
      if (r.ok) return { proc, origin, dataDir };
    } catch {}
    await new Promise(r => setTimeout(r, 200));
  }
  proc.kill('SIGTERM');
  throw new Error('Local server failed to start');
}

function iceShaperInitFn({ shaperPort, peerLabel, codecOverride }) {
  const SHAPER_PORT = Number(shaperPort);
  const PEER_LABEL = peerLabel;
  const CODEC_OVERRIDE = codecOverride || null;
  const pcs = [];

  try {
    localStorage.setItem('teammeet.transcribe', '0');
    localStorage.setItem('teammeet.leaveout', '1');
    localStorage.setItem('teammeet.name', PEER_LABEL);
  } catch {}

  function rewriteCandLine(line, seenMap, key) {
    if (!line) return null;
    const s = line.replace(/^a=/, '');
    if (!/\budp\b/i.test(s) || !/\btyp host\b/i.test(s)) return null;
    const parts = s.trim().split(/\s+/);
    if (parts.length < 8) return null;
    const ip = parts[4];
    if (ip.includes(':') || ip.endsWith('.local')) return null;
    if (seenMap.has(key)) return null;
    seenMap.set(key, true);
    parts[4] = '127.0.0.1';
    parts[5] = String(SHAPER_PORT);
    return parts.join(' ');
  }

  function rewriteSdp(sdp) {
    if (!sdp) return sdp;
    const seen = new Map();
    let mid = '0';
    return sdp.split(/\r?\n/).map(line => {
      if (line.startsWith('a=mid:')) mid = line.slice(6).trim();
      if (line.startsWith('a=candidate:')) {
        const rw = rewriteCandLine(line, seen, mid);
        return rw ? ('a=' + rw) : null;
      }
      return line;
    }).filter(l => l !== null).join('\r\n');
  }

  const OrigPC = window.RTCPeerConnection;
  window.RTCPeerConnection = function(cfg, ...rest) {
    const cleanCfg = { ...(cfg || {}), iceServers: [] };
    const pc = new OrigPC(cleanCfg, ...rest);
    const seenTrickle = new Map();

    const origSetRemote = pc.setRemoteDescription.bind(pc);
    pc.setRemoteDescription = function(desc) {
      if (desc && desc.sdp) return origSetRemote({ type: desc.type, sdp: rewriteSdp(desc.sdp) });
      return origSetRemote(desc);
    };

    const origAddIce = pc.addIceCandidate.bind(pc);
    pc.addIceCandidate = function(cand) {
      if (!cand || !cand.candidate) return origAddIce(cand);
      const key = String(cand.sdpMid ?? cand.sdpMLineIndex ?? '0');
      const rw = rewriteCandLine(cand.candidate, seenTrickle, key);
      if (!rw) return Promise.resolve();
      return origAddIce({ candidate: rw, sdpMid: cand.sdpMid, sdpMLineIndex: cand.sdpMLineIndex });
    };

    if (CODEC_OVERRIDE) {
      const origAddTr = pc.addTransceiver.bind(pc);
      pc.addTransceiver = function(...args) {
        const tr = origAddTr(...args);
        if (args[0] === 'video' && tr.setCodecPreferences) {
          const origSetPrefs = tr.setCodecPreferences.bind(tr);
          const targetMime = 'video/' + CODEC_OVERRIDE.toLowerCase();
          const apply = (caps) => {
            const want = [targetMime, 'video/vp9', 'video/h264', 'video/vp8', 'video/av1'];
            const rank = c => {
              const m = (c.mimeType || '').toLowerCase();
              if (m === 'video/rtx' || m === 'video/red' || m === 'video/ulpfec' || m === 'video/flexfec-03') return 99;
              const idx = want.indexOf(m);
              return idx === -1 ? 50 : idx;
            };
            try { origSetPrefs([...caps].sort((a, b) => rank(a) - rank(b))); } catch {}
          };
          tr.setCodecPreferences = (caps) => apply(caps);
          apply(RTCRtpSender.getCapabilities('video')?.codecs || []);
        }
        return tr;
      };
    }

    pcs.push(pc);
    return pc;
  };
  window.RTCPeerConnection.prototype = OrigPC.prototype;

  function decodeFrameIdFromCtx(ctx) {
    const img = ctx.getImageData(0, 704, 1280, 16).data;
    const bits = [];
    for (let bi = 0; bi < 12; bi++) {
      const x0 = 64 + bi * 96 + 20;
      let sum = 0, cnt = 0;
      for (let y = 4; y < 12; y++) {
        for (let x = x0; x < x0 + 40; x++) {
          const o = (y * 1280 + x) * 4;
          sum += 0.299 * img[o] + 0.587 * img[o + 1] + 0.114 * img[o + 2];
          cnt++;
        }
      }
      bits.push((sum / cnt) > 120 ? 1 : 0);
    }
    if (bits[0] !== 1 || bits[1] !== 0) return -1;
    let id = 0;
    for (let i = 0; i < 10; i++) id = (id << 1) | bits[i + 2];
    return id < 300 ? id : -1;
  }

  const senderFrameTimes = new Map();

  window.__v2 = {
    startSenderClock() {
      const canvas = document.createElement('canvas');
      canvas.width = 1280; canvas.height = 720;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      const iv = setInterval(() => {
        const v = [...document.querySelectorAll('video')].find(x => x.videoWidth >= 160 && x.muted);
        if (v && v.readyState >= 2) {
          ctx.drawImage(v, 0, 0, 1280, 720);
          const id = decodeFrameIdFromCtx(ctx);
          if (id >= 0) senderFrameTimes.set(id, Date.now());
        }
      }, 33);
      window.__v2StopSender = () => clearInterval(iv);
    },
    getSenderTimes() {
      return Object.fromEntries(senderFrameTimes.entries());
    },
    startReceiverCapture({ intervalMs = 250, durationMs = 20000 }) {
      const canvas = document.createElement('canvas');
      canvas.width = 1280; canvas.height = 720;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      const cropCanvas = document.createElement('canvas');
      cropCanvas.width = 1280; cropCanvas.height = 704;
      const cropCtx = cropCanvas.getContext('2d');

      const samples = [];
      const rvfcDeltas = [];
      let lastRvfcTime = null, rvfcCount = 0, staleCount = 0, lastPresentedFrames = -1, running = true;

      const findRemoteVideo = () => {
        const tiles = [...document.querySelectorAll('#grid .tile:not(.me) video')];
        if (tiles.length) return tiles[0];
        const all = [...document.querySelectorAll('video')].filter(v => !v.muted && v.videoWidth > 0);
        return all[0] || [...document.querySelectorAll('video')].find(v => v.videoWidth > 0);
      };

      const v0 = findRemoteVideo();
      if (v0 && v0.requestVideoFrameCallback) {
        const cb = (now) => {
          if (!running) return;
          rvfcCount++;
          if (lastRvfcTime != null) rvfcDeltas.push(now - lastRvfcTime);
          lastRvfcTime = now;
          v0.requestVideoFrameCallback(cb);
        };
        v0.requestVideoFrameCallback(cb);
      }

      const tStart = performance.now();
      return new Promise(resolve => {
        const timer = setInterval(() => {
          const elapsed = performance.now() - tStart;
          const v = findRemoteVideo();
          let frameId = -1, width = 0, height = 0, png = null, stale = false;
          if (v && v.videoWidth > 0 && v.readyState >= 2) {
            width = v.videoWidth; height = v.videoHeight;
            const q = v.getVideoPlaybackQuality ? v.getVideoPlaybackQuality() : null;
            const pf = q ? q.totalVideoFrames : -1;
            if (pf >= 0 && pf === lastPresentedFrames) { stale = true; staleCount++; }
            lastPresentedFrames = pf;
            ctx.drawImage(v, 0, 0, 1280, 720);
            frameId = decodeFrameIdFromCtx(ctx);
            cropCtx.drawImage(canvas, 0, 0, 1280, 704, 0, 0, 1280, 704);
            png = cropCanvas.toDataURL('image/png').split(',')[1];
          } else {
            stale = true; staleCount++;
          }
          samples.push({ wallNow: Date.now(), elapsedMs: Math.round(elapsed), frameId, width, height, stale, png });
          if (elapsed >= durationMs) {
            running = false;
            clearInterval(timer);
            resolve({ samples, rvfcCount, rvfcDeltas, staleCount });
          }
        }, intervalMs);
      });
    },
    async collectStats() {
      const out = { outVideo: [], outAudio: [], inVideo: [], inAudio: [], pairs: [], codecs: {} };
      for (const pc of pcs) {
        if (pc.connectionState === 'closed') continue;
        const rep = await pc.getStats();
        rep.forEach(s => { if (s.type === 'codec') out.codecs[s.id] = s.mimeType; });
        rep.forEach(s => {
          if (s.type === 'outbound-rtp' && s.kind === 'video') {
            out.outVideo.push({
              bytesSent: s.bytesSent || 0, framesEncoded: s.framesEncoded || 0, qpSum: s.qpSum || 0,
              totalEncodeTime: s.totalEncodeTime || 0, frameWidth: s.frameWidth || 0, frameHeight: s.frameHeight || 0,
              codec: out.codecs[s.codecId] || '', encoder: s.encoderImplementation || '', limit: s.qualityLimitationReason || 'none',
            });
          } else if (s.type === 'outbound-rtp' && s.kind === 'audio') {
            out.outAudio.push({ bytesSent: s.bytesSent || 0, packetsSent: s.packetsSent || 0, codec: out.codecs[s.codecId] || '' });
          } else if (s.type === 'inbound-rtp' && s.kind === 'video') {
            out.inVideo.push({
              bytesReceived: s.bytesReceived || 0, framesDecoded: s.framesDecoded || 0, framesDropped: s.framesDropped || 0,
              freezeCount: s.freezeCount ?? null, totalFreezesDuration: s.totalFreezesDuration ?? null,
              jitterBufferDelay: s.jitterBufferDelay || 0, jitterBufferEmittedCount: s.jitterBufferEmittedCount || 0,
              frameWidth: s.frameWidth || 0, frameHeight: s.frameHeight || 0, codec: out.codecs[s.codecId] || '',
            });
          } else if (s.type === 'inbound-rtp' && s.kind === 'audio') {
            out.inAudio.push({
              bytesReceived: s.bytesReceived || 0, totalSamplesReceived: s.totalSamplesReceived || 0,
              concealedSamples: s.concealedSamples || 0, silentConcealedSamples: s.silentConcealedSamples || 0,
              jitterBufferDelay: s.jitterBufferDelay || 0, jitterBufferEmittedCount: s.jitterBufferEmittedCount || 0,
              codec: out.codecs[s.codecId] || '',
            });
          } else if (s.type === 'candidate-pair' && (s.nominated || s.state === 'succeeded')) {
            out.pairs.push({
              rttMs: s.currentRoundTripTime != null ? Math.round(s.currentRoundTripTime * 1000) : null,
              availOutKbps: s.availableOutgoingBitrate != null ? Math.round(s.availableOutgoingBitrate / 1000) : null,
            });
          }
        });
      }
      return out;
    },
  };
}

function computeVmafSsimPsnr(samples, refDir) {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-vmaf-'));
  const distDir = path.join(workDir, 'dist');
  const refMatchDir = path.join(workDir, 'ref');
  fs.mkdirSync(distDir); fs.mkdirSync(refMatchDir);

  let validMatched = 0;
  for (const s of samples) {
    if (!s.png || s.frameId < 0 || s.frameId >= 300) continue;
    const idxStr = String(validMatched).padStart(4, '0');
    fs.writeFileSync(path.join(distDir, `img_${idxStr}.png`), Buffer.from(s.png, 'base64'));
    fs.symlinkSync(path.join(refDir, `f_${String(s.frameId).padStart(3, '0')}.png`), path.join(refMatchDir, `img_${idxStr}.png`));
    validMatched++;
  }

  if (validMatched < 5) {
    fs.rmSync(workDir, { recursive: true, force: true });
    return { validMatched, totalSamples: samples.length, vmafMean: null, vmafP5: null, ssimMean: null, psnrMean: null };
  }

  const vmafJson = path.join(workDir, 'vmaf.json');
  execFileSync('ffmpeg', [
    '-framerate', '5', '-i', path.join(distDir, 'img_%04d.png'),
    '-framerate', '5', '-i', path.join(refMatchDir, 'img_%04d.png'),
    '-lavfi', `[0:v][1:v]libvmaf=log_fmt=json:log_path=${vmafJson}:feature=name=psnr|name=float_ssim`,
    '-f', 'null', '-',
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

  const data = JSON.parse(fs.readFileSync(vmafJson, 'utf8'));
  const frames = data.frames || [];
  const vmafs = frames.map(f => f.metrics?.vmaf).filter(Number.isFinite).sort((a, b) => a - b);
  const ssims = frames.map(f => f.metrics?.float_ssim).filter(Number.isFinite);
  const psnrs = frames.map(f => f.metrics?.psnr_y).filter(Number.isFinite);
  const avg = arr => arr.length ? +(arr.reduce((a, b) => a + b, 0) / arr.length).toFixed(2) : null;

  fs.rmSync(workDir, { recursive: true, force: true });
  return {
    validMatched,
    totalSamples: samples.length,
    vmafMean: avg(vmafs),
    vmafP5: vmafs.length ? +vmafs[Math.floor(vmafs.length * 0.05)].toFixed(2) : null,
    ssimMean: ssims.length ? +(ssims.reduce((a, b) => a + b, 0) / ssims.length).toFixed(4) : null,
    psnrMean: avg(psnrs),
  };
}

const sum = (arr, k) => arr.reduce((a, b) => a + (b[k] || 0), 0);

function diffStats(a, b, sec) {
  const vSent = Math.max(0, sum(b.outVideo, 'bytesSent') - sum(a.outVideo, 'bytesSent'));
  const aSent = Math.max(0, sum(b.outAudio, 'bytesSent') - sum(a.outAudio, 'bytesSent'));
  const vRecv = Math.max(0, sum(b.inVideo, 'bytesReceived') - sum(a.inVideo, 'bytesReceived'));
  const aRecv = Math.max(0, sum(b.inAudio, 'bytesReceived') - sum(a.inAudio, 'bytesReceived'));
  const encFrames = Math.max(0, sum(b.outVideo, 'framesEncoded') - sum(a.outVideo, 'framesEncoded'));
  const qpDelta = Math.max(0, sum(b.outVideo, 'qpSum') - sum(a.outVideo, 'qpSum'));
  const encTimeDelta = Math.max(0, sum(b.outVideo, 'totalEncodeTime') - sum(a.outVideo, 'totalEncodeTime'));
  const decFrames = Math.max(0, sum(b.inVideo, 'framesDecoded') - sum(a.inVideo, 'framesDecoded'));
  const dropFrames = Math.max(0, sum(b.inVideo, 'framesDropped') - sum(a.inVideo, 'framesDropped'));
  const hasFreeze = b.inVideo.some(x => x.freezeCount != null);
  const freezes = hasFreeze ? Math.max(0, sum(b.inVideo, 'freezeCount') - sum(a.inVideo, 'freezeCount')) : null;
  const freezeSec = hasFreeze ? +Math.max(0, sum(b.inVideo, 'totalFreezesDuration') - sum(a.inVideo, 'totalFreezesDuration')).toFixed(2) : null;
  const vjbD = Math.max(0, sum(b.inVideo, 'jitterBufferDelay') - sum(a.inVideo, 'jitterBufferDelay'));
  const vjbC = Math.max(0, sum(b.inVideo, 'jitterBufferEmittedCount') - sum(a.inVideo, 'jitterBufferEmittedCount'));
  const ajbD = Math.max(0, sum(b.inAudio, 'jitterBufferDelay') - sum(a.inAudio, 'jitterBufferDelay'));
  const ajbC = Math.max(0, sum(b.inAudio, 'jitterBufferEmittedCount') - sum(a.inAudio, 'jitterBufferEmittedCount'));
  const aSamp = Math.max(0, sum(b.inAudio, 'totalSamplesReceived') - sum(a.inAudio, 'totalSamplesReceived'));
  const aConc = Math.max(0, sum(b.inAudio, 'concealedSamples') - sum(a.inAudio, 'concealedSamples'));
  const aSilConc = Math.max(0, sum(b.inAudio, 'silentConcealedSamples') - sum(a.inAudio, 'silentConcealedSamples'));
  const pickActive = (arr, k) => arr.reduce((best, cur) => ((cur[k] || 0) > (best[k] || 0) ? cur : best), arr[0] || {});
  const outV = pickActive(b.outVideo, 'bytesSent');
  const inV = pickActive(b.inVideo, 'bytesReceived');
  const outA = pickActive(b.outAudio, 'bytesSent');
  const inA = pickActive(b.inAudio, 'bytesReceived');
  const pair = b.pairs.find(p => p.rttMs != null) || b.pairs[0] || {};

  return {
    outCodec: outV.codec || 'unknown',
    encoder: outV.encoder || '',
    inCodec: inV.codec || 'unknown',
    audioCodec: outA.codec || inA.codec || 'unknown',
    resolution: `${inV.frameWidth || 0}x${inV.frameHeight || 0}`,
    outResolution: `${outV.frameWidth || 0}x${outV.frameHeight || 0}`,
    decodedFps: +(decFrames / sec).toFixed(1),
    encodedFps: +(encFrames / sec).toFixed(1),
    framesDropped: dropFrames,
    qpAvg: encFrames > 0 ? +(qpDelta / encFrames).toFixed(1) : null,
    encodeMsPerFrame: encFrames > 0 ? +((encTimeDelta / encFrames) * 1000).toFixed(2) : null,
    videoOutKbps: Math.round((vSent * 8) / sec / 1000),
    audioOutKbps: Math.round((aSent * 8) / sec / 1000),
    videoInKbps: Math.round((vRecv * 8) / sec / 1000),
    audioInKbps: Math.round((aRecv * 8) / sec / 1000),
    freezes, freezeSec,
    videoBufferMs: vjbC > 0 ? Math.round((vjbD / vjbC) * 1000) : null,
    audioBufferMs: ajbC > 0 ? Math.round((ajbD / ajbC) * 1000) : null,
    audioConcealedPct: aSamp > 0 ? +((aConc / aSamp) * 100).toFixed(2) : null,
    audioNonSilentConcealedPct: aSamp > 0 ? +(((aConc - aSilConc) / aSamp) * 100).toFixed(2) : null,
    rttMs: pair.rttMs ?? null,
    availOutKbps: pair.availOutKbps ?? null,
    limitReason: outV.limit || 'none',
  };
}

async function runProfile(targetOrigin, profileKey, args, fixtures) {
  const profile = SHAPER_PROFILES[profileKey];
  if (!profile) throw new Error('Unknown profile: ' + profileKey);

  let roomUrl = args.roomUrl;
  if (!roomUrl) {
    const mr = await fetch(`${targetOrigin}/api/meeting`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    });
    const { code } = await mr.json();
    roomUrl = `${targetOrigin}/${code}`;
  }

  const shaper = await createBidirectionalUdpShaper(SHAPER_PROFILES.broadband, args.seed);
  const browser = await chromium.launch({
    headless: true,
    args: [
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream',
      `--use-file-for-fake-video-capture=${fixtures.taggedY4m}`,
      `--use-file-for-fake-audio-capture=${fixtures.speechWav}`,
      '--autoplay-policy=no-user-gesture-required',
      '--disable-features=WebRtcHideLocalIpsWithMdns',
    ],
  });

  try {
    const [ctxA, ctxB] = await Promise.all([
      browser.newContext({ permissions: ['camera', 'microphone'] }),
      browser.newContext({ permissions: ['camera', 'microphone'] }),
    ]);
    const [pageA, pageB] = await Promise.all([ctxA.newPage(), ctxB.newPage()]);
    await Promise.all([
      pageA.addInitScript(iceShaperInitFn, { shaperPort: shaper.portA, peerLabel: 'PeerA', codecOverride: args.codecOverride }),
      pageB.addInitScript(iceShaperInitFn, { shaperPort: shaper.portB, peerLabel: 'PeerB', codecOverride: args.codecOverride }),
    ]);

    await Promise.all([
      pageA.goto(roomUrl, { waitUntil: 'domcontentloaded' }),
      pageB.goto(roomUrl, { waitUntil: 'domcontentloaded' }),
    ]);
    await Promise.all([
      pageA.locator(args.joinSelector).first().waitFor({ state: 'visible', timeout: 20000 }),
      pageB.locator(args.joinSelector).first().waitFor({ state: 'visible', timeout: 20000 }),
    ]);
    await Promise.all([
      pageA.locator(args.joinSelector).first().click(),
      pageB.locator(args.joinSelector).first().click(),
    ]);

    await pageB.waitForFunction(() => {
      const v = document.querySelector('#grid .tile:not(.me) video') || [...document.querySelectorAll('video')].find(x => !x.muted && x.videoWidth > 0);
      return v && v.videoWidth > 0 && v.readyState >= 2;
    }, { timeout: 25000 });

    shaper.setProfile(profile);
    shaper.resetStats();
    await pageA.evaluate(() => window.__v2.startSenderClock());
    await new Promise(r => setTimeout(r, args.warmupSec * 1000));

    shaper.resetStats();
    const [stA0, stB0] = await Promise.all([
      pageA.evaluate(() => window.__v2.collectStats()),
      pageB.evaluate(() => window.__v2.collectStats()),
    ]);
    const capRes = await pageB.evaluate(ms => window.__v2.startReceiverCapture({ intervalMs: 250, durationMs: ms }), args.windowSec * 1000);
    const [stA1, stB1, senderTimes] = await Promise.all([
      pageA.evaluate(() => window.__v2.collectStats()),
      pageB.evaluate(() => window.__v2.collectStats()),
      pageA.evaluate(() => window.__v2.getSenderTimes()),
    ]);
    const shaperSnap = shaper.snapshot();

    const vmaf = computeVmafSsimPsnr(capRes.samples, fixtures.refDir);
    const deltas = [...capRes.rvfcDeltas].sort((a, b) => a - b);
    const ages = [];
    for (const s of capRes.samples) {
      if (s.frameId >= 0 && senderTimes[s.frameId]) {
        const diff = s.wallNow - senderTimes[s.frameId];
        if (diff >= 0 && diff < 4000) ages.push(diff);
      }
    }
    ages.sort((a, b) => a - b);

    const peerAStats = diffStats(stA0, stA1, args.windowSec);
    const peerBStats = diffStats(stB0, stB1, args.windowSec);

    await Promise.all([ctxA.close(), ctxB.close()]);
    return {
      tag: args.tag,
      profileKey,
      profileLabel: profile.label,
      codecOverride: args.codecOverride || 'default',
      shaperVerified: shaperSnap.aToB.packetsSent > 50 && shaperSnap.bToA.packetsSent > 50,
      shaper: shaperSnap,
      axisA_spatialTimeline: vmaf,
      axisB_temporal: {
        presentedFps: +(capRes.rvfcCount / args.windowSec).toFixed(1),
        p95InterFrameMs: deltas.length ? +deltas[Math.floor(deltas.length * 0.95)].toFixed(1) : null,
        maxInterFrameMs: deltas.length ? +deltas[deltas.length - 1].toFixed(1) : null,
        staleSamplePct: capRes.samples.length ? +((capRes.staleCount / capRes.samples.length) * 100).toFixed(1) : null,
        webrtcFreezes: peerBStats.freezes,
        webrtcFreezeSec: peerBStats.freezeSec,
      },
      axisC_frameAge: {
        medianMs: ages.length ? ages[Math.floor(ages.length / 2)] : null,
        p95Ms: ages.length ? ages[Math.floor(ages.length * 0.95)] : null,
        samples: ages.length,
      },
      senderPeerA: {
        codec: peerAStats.outCodec, encoder: peerAStats.encoder, outRes: peerAStats.outResolution,
        encodedFps: peerAStats.encodedFps, qpAvg: peerAStats.qpAvg, encodeMsPerFrame: peerAStats.encodeMsPerFrame,
        videoOutKbps: peerAStats.videoOutKbps, audioOutKbps: peerAStats.audioOutKbps, audioCodec: peerAStats.audioCodec,
        availOutKbps: peerAStats.availOutKbps, limitReason: peerAStats.limitReason, rttMs: peerAStats.rttMs,
      },
      receiverPeerB: {
        codec: peerBStats.inCodec, res: peerBStats.resolution, decodedFps: peerBStats.decodedFps,
        framesDropped: peerBStats.framesDropped, videoInKbps: peerBStats.videoInKbps, audioInKbps: peerBStats.audioInKbps,
        videoBufferMs: peerBStats.videoBufferMs, audioBufferMs: peerBStats.audioBufferMs,
        audioConcealedPct: peerBStats.audioConcealedPct, audioNonSilentConcealedPct: peerBStats.audioNonSilentConcealedPct,
      },
    };
  } finally {
    await browser.close();
    shaper.close();
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const fixtures = {
    taggedY4m: path.join(args.fixturesDir, 'johnny_tagged_720p30.y4m'),
    refDir: path.join(args.fixturesDir, 'johnny_ref_png'),
    speechWav: path.join(args.fixturesDir, 'speech_48k.wav'),
  };
  if (!fs.existsSync(fixtures.taggedY4m) || !fs.existsSync(fixtures.speechWav) || !fs.existsSync(path.join(fixtures.refDir, 'f_000.png'))) {
    console.error(`Missing fixtures in ${args.fixturesDir}. Run: node src/prepare-fixtures.mjs --outDir "${args.fixturesDir}"`);
    process.exit(1);
  }

  const srv = args.appDir ? await bootLocalServer(args.appDir) : null;
  const targetOrigin = srv ? srv.origin : args.origin;
  const results = [];
  try {
    for (const pk of args.profiles) {
      const res = await runProfile(targetOrigin, pk, args, fixtures);
      console.log(JSON.stringify(res, null, 2));
      results.push(res);
    }
  } finally {
    if (srv) {
      srv.proc.kill('SIGTERM');
      fs.rmSync(srv.dataDir, { recursive: true, force: true });
    }
  }
  if (args.out) {
    fs.mkdirSync(path.dirname(args.out), { recursive: true });
    fs.writeFileSync(args.out, JSON.stringify(results, null, 2));
    console.error(`Saved -> ${args.out}`);
  }
}

main().catch(err => { console.error(err); process.exit(1); });
