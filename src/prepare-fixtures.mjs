#!/usr/bin/env node
/**
 * Download & prepare reproducible v2 media fixtures:
 *   1. Official Xiph Derf "Johnny" 1280x720@30fps Y4M talking-head clip (300 frames, 10 s)
 *   2. Frame-ID-tagged copy (12-bit 180p-resilient barcode on bottom 16 px rows 704..719;
 *      cropped back to 1280x704 before ffmpeg libvmaf/SSIM/PSNR so it never affects scores)
 *   3. Clean 1280x704 reference PNGs (f_000.png .. f_299.png)
 *   4. 48 kHz mono human-cadence speech WAV with natural pauses (for Opus DTX/FEC testing)
 *
 * Requires: ffmpeg (with libvmaf) and curl.
 * Usage: node src/prepare-fixtures.mjs [--outDir ./fixtures]
 */
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const idx = process.argv.indexOf('--outDir');
const outDir = path.resolve(idx >= 0 ? process.argv[idx + 1] : './fixtures');
fs.mkdirSync(outDir, { recursive: true });

const raw60 = path.join(outDir, 'Johnny_1280x720_60.y4m');
const clean30 = path.join(outDir, 'johnny_720p30.y4m');
const tagged30 = path.join(outDir, 'johnny_tagged_720p30.y4m');
const refDir = path.join(outDir, 'johnny_ref_png');
const speechWav = path.join(outDir, 'speech_48k.wav');

if (!fs.existsSync(clean30)) {
  if (!fs.existsSync(raw60)) {
    console.log('Downloading official Xiph Johnny_1280x720_60.y4m (~830 MB)…');
    execFileSync('curl', ['-fL', '--progress-bar', '-o', raw60, 'https://media.xiph.org/video/derf/y4m/Johnny_1280x720_60.y4m'], { stdio: 'inherit' });
  }
  console.log('Converting to 1280x720@30fps (300 frames = 10.0 s)…');
  execFileSync('ffmpeg', ['-y', '-i', raw60, '-vf', 'fps=30', '-frames:v', '300', '-pix_fmt', 'yuv420p', clean30], { stdio: 'inherit' });
  try { fs.unlinkSync(raw60); } catch {}
}

if (!fs.existsSync(tagged30)) {
  console.log('Embedding 12-bit 180p-resilient frame-ID strip on bottom 16 px (rows 704..719)…');
  const buf = fs.readFileSync(clean30);
  const nl = buf.indexOf(0x0a);
  const hdr = buf.subarray(0, nl + 1);
  const out = [hdr];
  const W = 1280, H = 720;
  const ySize = W * H;
  const uvSize = (W / 2) * (H / 2);
  const frameBytes = ySize + 2 * uvSize;

  let off = nl + 1;
  let fid = 0;
  while (off < buf.length && fid < 300) {
    const fnl = buf.indexOf(0x0a, off);
    if (fnl < 0) break;
    const fhdr = buf.subarray(off, fnl + 1);
    off = fnl + 1;
    const plane = Buffer.from(buf.subarray(off, off + frameBytes));
    off += frameBytes;

    // 12 bits: sync [1, 0] + 10-bit frame ID (0..299), 96 px wide each (x = 64..1216)
    const bits = [1, 0];
    for (let b = 9; b >= 0; b--) bits.push((fid >> b) & 1);
    for (let y = 704; y < 720; y++) {
      const row = y * W;
      plane.fill(16, row, row + W);
      for (let bi = 0; bi < 12; bi++) {
        const val = bits[bi] ? 235 : 16;
        const x0 = 64 + bi * 96;
        plane.fill(val, row + x0 + 8, row + x0 + 88);
      }
    }
    // Neutral chroma (128) on bottom 16 px rows (UV rows 352..359)
    for (let cy = 352; cy < 360; cy++) {
      plane.fill(128, ySize + cy * 640, ySize + (cy + 1) * 640);
      plane.fill(128, ySize + uvSize + cy * 640, ySize + uvSize + (cy + 1) * 640);
    }

    out.push(fhdr, plane);
    fid++;
  }
  fs.writeFileSync(tagged30, Buffer.concat(out));
  console.log(`Wrote ${fid} tagged frames -> ${tagged30}`);
}

if (!fs.existsSync(path.join(refDir, 'f_299.png'))) {
  console.log('Extracting clean 1280x704 reference PNGs (barcode cropped out)…');
  fs.mkdirSync(refDir, { recursive: true });
  execFileSync('ffmpeg', ['-y', '-i', clean30, '-vf', 'crop=1280:704:0:0', '-start_number', '0', path.join(refDir, 'f_%03d.png')], { stdio: 'inherit' });
}

if (!fs.existsSync(speechWav)) {
  console.log('Generating 48 kHz mono speech WAV with natural pauses…');
  const script = [
    'Let us review the quarterly roadmap before we lock the release date.',
    '[[slnc 700]]',
    'First, mobile onboarding dropped forty percent after we removed the guest login screen.',
    '[[slnc 650]]',
    'Second, we need clean audio even when someone joins from hotel Wi-Fi or a commuter train.',
    '[[slnc 700]]',
    'Can everyone hear me clearly without echo or robotic dropouts?',
    '[[slnc 600]]',
    'Great, let us ship the update this afternoon and monitor latency across all regions.',
  ].join(' ');
  const aiff = path.join(outDir, 'speech_tmp.aiff');
  const hasSay = spawnSync('which', ['say']).status === 0;
  const hasEspeak = spawnSync('which', ['espeak-ng']).status === 0 || spawnSync('which', ['espeak']).status === 0;
  if (hasSay) {
    execFileSync('say', ['-r', '175', '-o', aiff, script], { stdio: 'inherit' });
    execFileSync('ffmpeg', ['-y', '-i', aiff, '-ar', '48000', '-ac', '1', '-c:a', 'pcm_s16le', speechWav], { stdio: 'inherit' });
    try { fs.unlinkSync(aiff); } catch {}
  } else if (hasEspeak) {
    const bin = spawnSync('which', ['espeak-ng']).status === 0 ? 'espeak-ng' : 'espeak';
    const plain = script.replace(/\[\[slnc \d+\]\]/g, '... ');
    execFileSync(bin, ['-w', aiff, plain], { stdio: 'inherit' });
    execFileSync('ffmpeg', ['-y', '-i', aiff, '-ar', '48000', '-ac', '1', '-c:a', 'pcm_s16le', speechWav], { stdio: 'inherit' });
    try { fs.unlinkSync(aiff); } catch {}
  } else {
    // Fallback modulated speech-band signal with 650 ms DTX silence gaps
    execFileSync('ffmpeg', [
      '-y', '-f', 'lavfi',
      '-i', 'aevalsrc=if(lt(mod(t,2.4),1.75),0.25*sin(2*PI*220*t)+0.15*sin(2*PI*440*t)+0.1*sin(2*PI*880*t),0):s=48000:d=16',
      '-ac', '1', '-c:a', 'pcm_s16le', speechWav,
    ], { stdio: 'inherit' });
  }
}

console.log('Fixtures ready in:', outDir);
