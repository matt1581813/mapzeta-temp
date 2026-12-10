/**
 * Native NVIDIA 2560x1440 verification, screenshot capture, and GPU timestamp benchmark
 * for the isolated Unified Single-Layer Cloud Lab (M1).
 *
 * Usage:
 *   node tools/unifiedCloudLab/capture.mjs [--port=41878] [--out=artifacts/clouds/unified-m1-20261207] [--mode=full|shots|bench|teacher]
 */

import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { chromium } from 'playwright-core';
import { projectRoot } from '../projectTools.mjs';

function parseArgs(argv) {
  const out = {
    port: 41878,
    outDir: 'artifacts/clouds/unified-m1-20261207',
    mode: 'full',
    teacherSamples: 20,
    width: 2560,
    height: 1440,
  };
  for (const arg of argv) {
    if (arg.startsWith('--port=')) out.port = Number(arg.slice(7));
    else if (arg.startsWith('--out=')) out.outDir = arg.slice(6);
    else if (arg.startsWith('--mode=')) out.mode = arg.slice(7);
    else if (arg.startsWith('--teacher=')) out.teacherSamples = Number(arg.slice(10));
    else if (arg.startsWith('--width=')) out.width = Number(arg.slice(8));
    else if (arg.startsWith('--height=')) out.height = Number(arg.slice(9));
  }
  return out;
}

function summarizeSeries(values) {
  if (!values.length) {
    return { count: 0, p50: 0, p95: 0, max: 0, mean: 0 };
  }
  const sorted = [...values].sort((a, b) => a - b);
  const pct = (p) => sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p))];
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    count: sorted.length,
    p50: Number(pct(0.5).toFixed(3)),
    p95: Number(pct(0.95).toFixed(3)),
    max: Number(sorted[sorted.length - 1].toFixed(3)),
    mean: Number((sum / sorted.length).toFixed(3)),
  };
}

function summarizeBench(samples, budgetMs) {
  const cloudTotal = samples.map((s) => s.cloudTotalMs);
  const overBudget = budgetMs == null ? 0 : cloudTotal.filter((v) => v > budgetMs).length;
  return {
    frames: samples.length,
    budgetMs,
    overBudgetFrames: overBudget,
    secondaryMoonSkippedRatio: Number(
      (samples.filter((s) => s.secondaryMoonSkipped).length / Math.max(1, samples.length)).toFixed(3)
    ),
    cloudTotalMs: summarizeSeries(cloudTotal),
    cloudMarchMs: summarizeSeries(samples.map((s) => s.cloudMarchMs)),
    cloudResolveMs: summarizeSeries(samples.map((s) => s.cloudResolveMs)),
    atmosphereViewMs: summarizeSeries(samples.map((s) => s.atmosphereViewMs)),
    compositeMs: summarizeSeries(samples.map((s) => s.compositeMs)),
    totalGpuSpanMs: summarizeSeries(samples.map((s) => s.totalGpuSpanMs)),
    cpuEncodeMs: summarizeSeries(samples.map((s) => s.cpuEncodeMs)),
    submitFps: summarizeSeries(samples.map((s) => s.submitFps)),
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const outRoot = resolve(projectRoot, args.outDir);
  await mkdir(outRoot, { recursive: true });
  const baseUrl = `http://127.0.0.1:${args.port}/?hud=0`;

  const browser = await chromium.launch({
    channel: 'msedge',
    headless: true,
    args: [
      '--enable-unsafe-webgpu',
      '--force_high_performance_gpu',
      '--disable-renderer-backgrounding',
      '--disable-background-timer-throttling',
      '--disable-gpu-sandbox',
    ],
  });

  const consoleErrors = [];
  const pageErrors = [];

  try {
    const context = await browser.newContext({
      viewport: { width: args.width, height: args.height },
      deviceScaleFactor: 1,
    });
    const page = await context.newPage();
    page.on('console', (msg) => {
      if (msg.type() === 'error' || msg.type() === 'warning') {
        console.log(`[browser ${msg.type()}]`, msg.text());
      }
      if (msg.type() === 'error') {
        consoleErrors.push(msg.text());
      }
    });
    page.on('pageerror', (err) => {
      console.log('[pageerror]', err.message);
      pageErrors.push(err.message);
    });

    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    const ready = await page.evaluate(() => window.cloudLab.ready());
    console.log('Adapter:', JSON.stringify(ready.adapter), 'Size:', `${ready.width}x${ready.height}`, 'Startup ms:', ready.startupMs.toFixed(1));

    const vendorLower = String(ready.adapter.vendor || '').toLowerCase();
    if (!vendorLower.includes('nvidia')) {
      throw new Error(`Expected NVIDIA adapter, got: ${JSON.stringify(ready.adapter)}`);
    }
    if (ready.width !== args.width || ready.height !== args.height) {
      throw new Error(`Expected physical ${args.width}x${args.height}, got ${ready.width}x${ready.height}`);
    }

    const report = {
      timestamp: new Date().toISOString(),
      mode: args.mode,
      adapter: ready.adapter,
      timestampsSupported: ready.timestampsSupported,
      startupMs: Number(ready.startupMs.toFixed(2)),
      physicalSize: [ready.width, ready.height],
      shots: [],
      benchmarks: {},
      teacher: {},
      cleanup: null,
      consoleErrors: [],
      pageErrors: [],
    };

    const runShots = args.mode === 'full' || args.mode === 'shots';
    const runBench = args.mode === 'full' || args.mode === 'bench';
    const runTeacher = args.mode === 'full' || args.mode === 'teacher';

    if (runShots) {
      const shotList = [
        { file: 'side-noon.png', preset: 'side', time: 'noon', quality: 'high', wait: 20 },
        { file: 'above-noon.png', preset: 'above', time: 'noon', quality: 'high', wait: 20 },
        { file: 'flythrough-noon.png', preset: 'flythrough', time: 'noon', quality: 'high', wait: 20 },
        { file: 'baseThick-noon.png', preset: 'baseThick', time: 'noon', quality: 'high', wait: 20 },
        { file: 'baseEdge-noon.png', preset: 'baseEdge', time: 'noon', quality: 'high', wait: 20 },
        { file: 'horizon-noon.png', preset: 'horizon', time: 'noon', quality: 'high', wait: 20 },
        { file: 'side-sunset6.png', preset: 'side', time: 'sunset6', quality: 'high', wait: 20 },
        { file: 'side-sunrise.png', preset: 'side', time: 'sunrise', quality: 'high', wait: 20 },
        { file: 'side-dusk.png', preset: 'side', time: 'dusk', quality: 'high', wait: 20 },
        { file: 'side-night.png', preset: 'side', time: 'night', quality: 'high', wait: 20 },
        { file: 'side-noon-ref.png', preset: 'side', time: 'noon', quality: 'reference', wait: 8 },
      ];
      for (const s of shotList) {
        await page.evaluate(async (spec) => {
          await window.cloudLab.setSettings({ lightingMode: 'analytic', quality: spec.quality });
          await window.cloudLab.setPreset(spec.preset);
          await window.cloudLab.setTime(spec.time);
          await window.cloudLab.waitFrames(spec.wait);
        }, s);
        const snap = await page.evaluate(() => window.cloudLab.inspect());
        const outPath = resolve(outRoot, s.file);
        await page.screenshot({ path: outPath });
        report.shots.push({
          file: s.file,
          preset: s.preset,
          time: s.time,
          quality: s.quality,
          cloudTotalMs: Number((snap.timing?.cloudTotalMs ?? 0).toFixed(3)),
          atmosphereViewMs: Number((snap.timing?.atmosphereViewMs ?? 0).toFixed(3)),
        });
        console.log(`Captured ${s.file} (cloud=${(snap.timing?.cloudTotalMs ?? 0).toFixed(2)} ms, atmo=${(snap.timing?.atmosphereViewMs ?? 0).toFixed(2)} ms)`);
      }
    }

    if (runBench) {
      const tiers = [
        { id: 'low', budgetMs: 1.0 },
        { id: 'medium', budgetMs: 3.0 },
        { id: 'high', budgetMs: 5.0 },
      ];
      for (const tier of tiers) {
        await page.evaluate(async (quality) => {
          await window.cloudLab.setSettings({ lightingMode: 'analytic', quality });
          await window.cloudLab.setPreset('side');
          await window.cloudLab.setTime('noon');
        }, tier.id);
        for (const track of ['static', 'lateral']) {
          const res = await page.evaluate(
            (opts) => window.cloudLab.runBench(opts),
            { frames: 64, warmup: 24, track }
          );
          const key = `${tier.id}_${track}`;
          const summary = summarizeBench(res.samples, tier.budgetMs);
          report.benchmarks[key] = summary;
          await writeFile(resolve(outRoot, `bench-${key}.json`), JSON.stringify(res.samples, null, 2));
          console.log(
            `Bench ${key}: cloud P50=${summary.cloudTotalMs.p50} P95=${summary.cloudTotalMs.p95} max=${summary.cloudTotalMs.max} ` +
              `(budget <= ${tier.budgetMs}, over=${summary.overBudgetFrames}/${summary.frames}) | ` +
              `march=${summary.cloudMarchMs.p50} resolve=${summary.cloudResolveMs.p50} | ` +
              `atmo=${summary.atmosphereViewMs.p50} span=${summary.totalGpuSpanMs.p50}`
          );
        }
      }
    }

    if (runTeacher) {
      // Probe 1 completed SPP (16 progressive 4x4 sub-frames) so GPU timestamp readback has settled cleanly.
      const p0 = Date.now();
      await page.evaluate(async () => {
        await window.cloudLab.setPreset('side');
        await window.cloudLab.setTime('noon');
        await window.cloudLab.setSettings({ lightingMode: 'teacher', quality: 'high', teacherMaxBounces: 32 });
        await window.cloudLab.waitTeacher(1, 90000);
      });
      const probeWall = Date.now() - p0;
      const probe = await page.evaluate(() => window.cloudLab.inspect());
      const subPassMs = probe.timing?.teacherPassMs || probeWall / 16;
      const fullSppMs = Math.max(subPassMs * 16, probeWall);
      const targetSpp = Math.max(8, Math.min(args.teacherSamples, Math.round(30000 / Math.max(60, fullSppMs))));
      console.log(
        `Teacher probe 1 SPP: subPass=${subPassMs.toFixed(1)} ms (~${fullSppMs.toFixed(1)} ms/full-SPP, wall=${probeWall} ms) -> targeting ${targetSpp} SPP (untimed)`
      );

      for (const tShot of [
        { file: 'side-noon-teacher.png', preset: 'side', time: 'noon' },
        { file: 'side-sunset6-teacher.png', preset: 'side', time: 'sunset6' },
      ]) {
        const t0 = Date.now();
        await page.evaluate(
          async (spec) => {
            await window.cloudLab.setPreset(spec.preset);
            await window.cloudLab.setTime(spec.time);
            await window.cloudLab.setSettings({ lightingMode: 'teacher', teacherMaxBounces: 32 });
            await window.cloudLab.waitTeacher(spec.samples, 240000);
          },
          { ...tShot, samples: targetSpp }
        );
        const snap = await page.evaluate(() => window.cloudLab.inspect());
        await page.screenshot({ path: resolve(outRoot, tShot.file) });
        report.teacher[tShot.file] = {
          samples: snap.timing?.teacherSamples ?? targetSpp,
          lastSubPassMs: Number((snap.timing?.teacherPassMs ?? 0).toFixed(2)),
          wallMs: Date.now() - t0,
          note: 'Untimed physical ground-truth backend (2x2 progressive tile pass; excluded from 1/3/5 ms realtime budget).',
        };
        console.log(
          `Captured ${tShot.file} (${targetSpp} full SPP, tilePass=${(snap.timing?.teacherPassMs ?? 0).toFixed(1)} ms, wall=${Date.now() - t0} ms)`
        );
      }
    }

    const cleanup = await page.evaluate(() => window.cloudLab.destroy());
    report.cleanup = cleanup;
    report.consoleErrors = consoleErrors;
    report.pageErrors = pageErrors;

    await writeFile(resolve(outRoot, 'report.json'), JSON.stringify(report, null, 2));
    console.log('Cleanup remainingResources:', cleanup.remainingResources, 'workerErrors:', cleanup.errors.length);

    if (cleanup.remainingResources !== 0) {
      throw new Error(`Resource leak on destroy: ${cleanup.remainingResources} remaining`);
    }
    if (cleanup.errors.length || consoleErrors.length || pageErrors.length) {
      throw new Error(
        `Runtime errors detected: worker=${JSON.stringify(cleanup.errors)} console=${JSON.stringify(consoleErrors)} page=${JSON.stringify(pageErrors)}`
      );
    }
    console.log('ALL CHECKS PASSED ->', outRoot);
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
