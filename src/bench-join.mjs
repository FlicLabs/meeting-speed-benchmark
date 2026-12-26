#!/usr/bin/env node
/**
 * Reproducible Cold Join-Screen Benchmark (Playwright + Chromium CDP).
 *
 * Measures on empty browser cache:
 *  - First Contentful Paint (FCP) & Largest Contentful Paint (LCP)
 *  - Ready time (primary room Join CTA visible) + bytes already transferred at ready
 *  - Full window `load` time + total compressed bytes, JS bytes, CSS bytes, & request count
 *
 * Usage:
 *   node src/bench-join.mjs --targets meetful,zoom,jitsi --profile mobile4g --runs 3
 *   node src/bench-join.mjs --url https://meetful.com/<room> --name Custom --profile broadband --runs 1
 */
import { chromium } from 'playwright';
import { NETWORK_PROFILES } from './profiles.mjs';
import { ADAPTERS } from '../adapters/index.mjs';

function parseArgs(argv) {
  const out = { targets: ['meetful', 'zoom', 'jitsi'], profile: 'broadband', runs: 1, timeoutMs: 35_000, url: null, name: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--targets' && argv[i + 1]) out.targets = argv[++i].split(',').map(s => s.trim()).filter(Boolean);
    else if (a === '--profile' && argv[i + 1]) out.profile = argv[++i];
    else if (a === '--runs' && argv[i + 1]) out.runs = Math.max(1, Number(argv[++i]));
    else if (a === '--timeout' && argv[i + 1]) out.timeoutMs = Math.max(5000, Number(argv[++i]));
    else if (a === '--url' && argv[i + 1]) out.url = argv[++i];
    else if (a === '--name' && argv[i + 1]) out.name = argv[++i];
  }
  return out;
}

const median = arr => {
  const s = [...arr].filter(n => typeof n === 'number' && Number.isFinite(n)).sort((a, b) => a - b);
  if (!s.length) return null;
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2);
};

async function measureOnce(browser, target, profile, timeoutMs) {
  const targetUrl = target.resolveUrl ? await target.resolveUrl() : target.url;
  const ctx = await browser.newContext({
    viewport: profile.viewport,
    isMobile: !!profile.isMobile,
    hasTouch: !!profile.hasTouch,
  });
  const page = await ctx.newPage();
  const cdp = await ctx.newCDPSession(page);

  await cdp.send('Network.enable');
  await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
  if (profile.downloadThroughput !== -1) {
    await cdp.send('Network.emulateNetworkConditions', {
      offline: profile.offline,
      latency: profile.latency,
      downloadThroughput: profile.downloadThroughput,
      uploadThroughput: profile.uploadThroughput,
    });
  }
  if (profile.cpuSlowdown > 1) {
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: profile.cpuSlowdown });
  }

  let totalBytes = 0;
  let jsBytes = 0;
  let cssBytes = 0;
  let requests = 0;
  const mimeByReq = new Map();

  cdp.on('Network.responseReceived', ev => {
    mimeByReq.set(ev.requestId, ev.response?.mimeType || '');
  });
  cdp.on('Network.loadingFinished', ev => {
    const sz = ev.encodedDataLength || 0;
    totalBytes += sz;
    requests++;
    const mime = mimeByReq.get(ev.requestId) || '';
    if (/javascript|ecmascript/i.test(mime)) jsBytes += sz;
    if (/css/i.test(mime)) cssBytes += sz;
  });

  await page.addInitScript(() => {
    window.__msbLcp = null;
    try {
      new PerformanceObserver(list => {
        const entries = list.getEntries();
        const last = entries[entries.length - 1];
        if (last) window.__msbLcp = Math.round(last.startTime);
      }).observe({ type: 'largest-contentful-paint', buffered: true });
    } catch {}
  });

  const t0 = performance.now();
  let timedOut = false;
  let readyMs = null;
  let loadMs = null;
  let bytesAtReadyKB = null;
  let fcpMs = null;
  let lcpMs = null;
  let finalUrl = targetUrl;

  try {
    await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
    await page.locator(target.readySelector).first().waitFor({ state: 'visible', timeout: Math.max(3000, timeoutMs - (performance.now() - t0)) });
    readyMs = Math.round(performance.now() - t0);
    bytesAtReadyKB = +(totalBytes / 1024).toFixed(1);
    await page.waitForLoadState('load', { timeout: 20000 }).catch(() => {});
    loadMs = Math.round(performance.now() - t0);
    await page.waitForLoadState('networkidle', { timeout: 6000 }).catch(() => {});
    finalUrl = page.url();
    const perf = await page.evaluate(() => {
      const fcp = performance.getEntriesByName('first-contentful-paint')[0];
      return { fcpMs: fcp ? Math.round(fcp.startTime) : null, lcpMs: window.__msbLcp };
    });
    fcpMs = perf.fcpMs;
    lcpMs = perf.lcpMs;
  } catch {
    timedOut = true;
    finalUrl = page.url();
  } finally {
    await ctx.close();
  }

  return {
    timedOut,
    readyMs,
    loadMs,
    bytesAtReadyKB,
    fcpMs,
    lcpMs,
    totalKB: +(totalBytes / 1024).toFixed(1),
    jsKB: +(jsBytes / 1024).toFixed(1),
    cssKB: +(cssBytes / 1024).toFixed(1),
    requests,
    finalUrl,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const profile = NETWORK_PROFILES[args.profile];
  if (!profile) {
    console.error(`Unknown profile "${args.profile}". Choose one of: ${Object.keys(NETWORK_PROFILES).join(', ')}`);
    process.exit(1);
  }

  const targets = args.url
    ? [{ id: 'custom', name: args.name || args.url, url: args.url, readySelector: 'button, a, input' }]
    : args.targets.map(id => {
        if (!ADAPTERS[id]) throw new Error(`Unknown target "${id}". Available: ${Object.keys(ADAPTERS).join(', ')}`);
        return { id, ...ADAPTERS[id] };
      });

  const browser = await chromium.launch({ headless: true });
  const summary = {
    measuredAt: new Date().toISOString(),
    profile: args.profile,
    profileLabel: profile.label,
    runsPerTarget: args.runs,
    results: [],
  };

  try {
    for (const target of targets) {
      const runs = [];
      for (let i = 0; i < args.runs; i++) {
        runs.push(await measureOnce(browser, target, profile, args.timeoutMs));
      }
      summary.results.push({
        target: target.id,
        name: target.name,
        url: target.url,
        medianReadyMs: median(runs.map(r => r.readyMs)),
        medianLoadMs: median(runs.map(r => r.loadMs)),
        medianBytesAtReadyKB: median(runs.map(r => r.bytesAtReadyKB)),
        medianFcpMs: median(runs.map(r => r.fcpMs)),
        medianLcpMs: median(runs.map(r => r.lcpMs)),
        medianTotalKB: median(runs.map(r => r.totalKB)),
        medianJsKB: median(runs.map(r => r.jsKB)),
        medianCssKB: median(runs.map(r => r.cssKB)),
        medianRequests: median(runs.map(r => r.requests)),
        timeouts: runs.filter(r => r.timedOut).length,
        runs,
      });
    }
  } finally {
    await browser.close();
  }

  console.log(JSON.stringify(summary, null, 2));
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
