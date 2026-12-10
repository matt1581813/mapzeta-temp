import assert from 'node:assert/strict';
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { NativePerformanceObserver } from './NativePerformanceObserver.mjs';

const phases = ['warmup', 'static', 'orbit', 'zoom', 'recovery'];
const ends = [10000, 18000, 26000, 38000, 46000];
const gpuThreshold = 60;

function distribution(values) {
  assert.ok(values.length !== 0, 'No actual frame measurements.');
  const sorted = values.slice().sort((a, b) => a - b);
  return {
    mean: values.reduce((sum, value) => sum + value, 0) / values.length,
    p95: sorted[Math.ceil(sorted.length * 0.95) - 1],
    p99: sorted[Math.ceil(sorted.length * 0.99) - 1],
    max: sorted.at(-1),
  };
}

function summarize(data, requests, gpuRows, phaseEnds) {
  const rows = [];
  for (let index = 0; index < data.count; index++) {
    const offset = index * data.columns.length;
    rows.push(data.raw.slice(offset, offset + data.columns.length));
  }
  const result = {};
  for (const [index, name] of phases.slice(0, phaseEnds.length).entries()) {
    const frames = rows.filter((row) => row[1] === index);
    const start = index === 0 ? 0 : phaseEnds[index - 1];
    const end = phaseEnds[index];
    const intervals = frames.slice(1).map((frame, i) => frame[0] - frames[i][0]);
    const read = requests.filter(({ at }) => at >= data.startedAt + start && at < data.startedAt + end);
    const gpu = gpuRows.filter(({ at }) => at >= data.startedAt + start && at < data.startedAt + end);
    const detailReads = read.filter(({ type }) => type === 'geometry' || type === 'index');
    const signature = new Set(frames.map((row) => `${row[4]}/${row[5]}/${row[6]}/${row[7]}`));
    const tail = frames.filter((row) => row[0] >= end - 2500);
    result[name] = {
      frames: frames.length,
      fps: (1000 * intervals.length) / (frames.at(-1)[0] - frames[0][0]),
      intervalsMs: distribution(intervals),
      atLeast25ms: intervals.filter((value) => value >= 25).length,
      atLeast50ms: intervals.filter((value) => value >= 50).length,
      cpuWallMs: distribution(frames.map((row) => row[2])),
      queueSubmitWallMs: distribution(frames.map((row) => row[3])),
      gpuSamples: gpu.length,
      gpuMeanPercent: gpu.length === 0 ? null : distribution(gpu.map((row) => row.gpuPercent)).mean,
      vramPeakMiB: gpu.length === 0 ? null : Math.max(...gpu.map((row) => row.usedMiB)),
      fineClustersAtEnd: frames.at(-1)[6],
      fineMax: Math.max(...frames.map((row) => row[6])),
      countsDistinct: signature.size,
      tailCountsDistinct: new Set(tail.map((row) => `${row[4]}/${row[5]}/${row[6]}/${row[7]}`)).size,
      detailRequests: detailReads.length,
      tailDetailRequests: detailReads.filter(({ at }) => at >= data.startedAt + end - 2500).length,
      bytes: read.reduce((sum, row) => sum + row.bytes, 0),
      emptyDrawFrames: frames.filter((row) => row[4] === 0).length,
    };
  }
  return result;
}

async function waitForReady(page, expectedDraws, untilBuffers) {
  return page.evaluate(
    async ({ expectedDraws, untilBuffers }) => {
      const limit = performance.now() + 18000;
      let state;
      do {
        state = await window.viewer.inspect();
        if (window.errors.length !== 0 || state.gpu.fineErrors > 0) {
          throw new Error(JSON.stringify({ errors: window.errors, fineError: state.gpu.fineError }));
        }
        if (
          (expectedDraws === undefined ? state.gpu.fineClusters > 0 : state.gpu.draws === expectedDraws) &&
          state.hdr?.status === 'ready' &&
          state.antiAliasing?.active?.mode === 'taa' &&
          (untilBuffers === undefined || state.gpu.buffers === untilBuffers)
        ) {
          return state;
        }
        await new Promise((done) => setTimeout(done, 40));
      } while (performance.now() < limit);
      throw new Error('Viewer did not reach the expected camera/cleanup boundary: ' + JSON.stringify(state));
    },
    { expectedDraws, untilBuffers }
  );
}

async function samplePublishedCadence(page) {
  const before = await page.evaluate(() => viewer.inspect());
  const startedAt = Date.now();
  await delay(4000);
  const after = await page.evaluate(() => viewer.inspect());
  const endedAt = Date.now();
  const submissions = after.frameSerial - before.frameSerial;
  assert.ok(submissions > 0);
  return {
    startedAt,
    endedAt,
    submissions,
    fps: (1000 * submissions) / (endedAt - startedAt),
    before: before.gpu,
    after: after.gpu,
  };
}

/** Same staged source and ordinary Resource Worker. The Scene fixture samples real frames. */
export async function runMzttPair({
  browser,
  host,
  report,
  monitor,
  evidence,
  packet,
  identity,
  bounds,
  detailCatalog,
  farPose,
  visiblePose,
  awayPose,
  labels,
  orbitDiagnostics,
  gpuOrbitPair,
  retainPredecessor,
  admissionCandidate,
  admissionLifecycle,
  auditSharedRoot,
  rootCadence,
  nearCadence,
  clearNearDemand,
  setPhase,
}) {
  const { physicalWidth: width, physicalHeight: height, refreshHz } = report.display;
  const phaseEnds = orbitDiagnostics && !admissionLifecycle ? ends.slice(0, 3) : ends;
  report.plan = {
    phases: phases.slice(0, phaseEnds.length),
    ends: phaseEnds,
    near: 292.72,
    far: 4000,
    target: 240,
    refreshHz,
  };
  report.pair = {};
  if (gpuOrbitPair) report.retainPredecessor = retainPredecessor;
  const endpoint = `http://127.0.0.1:${host.address().port}`;
  for (const label of labels) {
    const cutoff = Date.now();
    while (monitor.rows.at(-1).gpuPercent >= gpuThreshold && Date.now() - cutoff < 15000) {
      await delay(600);
    }
    assert.ok(monitor.rows.at(-1).gpuPercent < gpuThreshold, 'Whole-card GPU busy before ' + label);
    process.stdout.write(
      nearCadence
        ? '03: sampling near-view submissions before and after GPU selection\n'
        : rootCadence
          ? '03: sampling empty and coarse-root submissions\n'
          : `03 ${label}: starting one ${phaseEnds.at(-1) / 1000}-second trajectory\n`
    );
    const page = await browser.newPage({ viewport: null });
    const setupErrors = [];
    page.on('pageerror', (error) => setupErrors.push(error.message));
    const cdp = await page.context().newCDPSession(page);
    const { windowId } = await cdp.send('Browser.getWindowForTarget');
    await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'fullscreen' } });
    setPhase(label);
    const begin = report.traffic.length;
    const initialCard = monitor.rows.at(-1);
    let caught;
    try {
      await page.goto(endpoint);
      await page.evaluate(
        async ({ farPose, width, height, label }) => {
          const { Viewer } = await import('/mapzeta.js');
          window.errors = [];
          document.querySelector('#label').textContent =
            label === 'cluster'
              ? '03 段 · GPU 簇直绘'
              : label === 'coarse'
                ? '03 段 · 粗层基线'
                : '03 段 · CPU 选簇';
          window.viewer = await Viewer.create('stage', {
            width,
            height,
            pixelRatio: 1,
            globe: false,
            clearColor: [0.025, 0.035, 0.05, 1],
            camera: { view: farPose },
            rendering: { targetFrameRate: 240 },
            hdrConfiguration: {
              enabled: true,
              pipeline: 'unreal',
              unreal: { exposure: { physicalCamera: false, compensation: 0 } },
            },
            antiAliasingConfiguration: { mode: 'taa' },
            resourceCache: { applicationId: 'mztt-performance-pair', partitionId: label, enabled: true },
          });
          for (const event of ['error', 'hdrerror', 'antiAliasingerror']) {
            window.viewer.addEventListener(event, (error) =>
              window.errors.push(error.message ?? String(error.error))
            );
          }
        },
        { farPose, width, height, label }
      );
      const baseline = await waitForReady(page, 0);
      const emptyCadence = rootCadence ? await samplePublishedCadence(page) : undefined;
      await page.evaluate(
        async ({ identity, bounds, catalog }) => {
          const cache = await viewer.scene.resourceCache.createCachePolicy({
            id: 'tower',
            authPartition: 'public',
            category: 'model',
            contentRevision: '03-v1',
          });
          window.mzttModel = await viewer.scene.models.load({
            type: 'mztt',
            url: '/tile.mztt',
            cache,
            mztt: { byteLength: identity.bytes, bounds, detailCatalog: catalog },
          });
        },
        { identity, bounds, catalog: label === 'coarse' ? undefined : detailCatalog }
      );
      const initial = await waitForReady(page, 197);
      assert.deepEqual([initial.width, initial.height], [width, height]);
      assert.equal(initial.gpu.fineClusters, 0);
      assert.deepEqual(
        report.traffic.slice(begin).map(({ path }) => path),
        ['/tile.mztt']
      );
      if (auditSharedRoot) {
        await delay(400);
        await page.screenshot({ path: resolve(evidence, label + '-coarse.png'), timeout: 10000 });
      }
      if (emptyCadence !== undefined) {
        const coarseCadence = await samplePublishedCadence(page);
        await page.evaluate(async () => {
          await window.mzttModel.destroy();
        });
        const cleanup = await waitForReady(page, 0, baseline.gpu.buffers);
        const errors = await page.evaluate(async () => {
          await viewer.destroy();
          return window.errors;
        });
        report.pair[label] = { baseline, initial, emptyCadence, coarseCadence, cleanup, errors };
        assert.deepEqual([...setupErrors, ...errors], []);
        continue;
      }
      const worker = page.workers().find((item) => item.url().endsWith('/workers/sceneWorker.js'));
      assert.ok(worker, 'No real Scene Worker.');
      let activation;
      let fixedCut;
      let indexedNear;
      if (gpuOrbitPair) {
        // Both paths fill the same MZTT caches with the ordinary near-view demand before activation.
        await page.evaluate((pose) => viewer.camera.setView(pose), visiblePose);
        await delay(8500);
        if (nearCadence) {
          indexedNear = await samplePublishedCadence(page);
        }
        activation = await worker.evaluate(
          async ({ enabled, retainPredecessor, admissionCandidate }) =>
            (await import('/workers/sceneWorker.js')).activateGpuOrbitTrial(
              enabled,
              retainPredecessor,
              admissionCandidate
            ),
          {
            enabled: label === 'cluster',
            retainPredecessor: retainPredecessor && !admissionCandidate,
            admissionCandidate,
          }
        );
        await delay(400);
        if (label === 'cluster') {
          fixedCut = await worker.evaluate(async () =>
            (await import('/workers/sceneWorker.js')).auditGpuOrbitTrial()
          );
          assert.ok(fixedCut.active?.clusters > 0);
        }
        await page.screenshot({ path: resolve(evidence, label + '-fixed.png'), timeout: 10000 });
      }
      if (indexedNear !== undefined) {
        const clusterNear = await samplePublishedCadence(page);
        const endCut = await worker.evaluate(async () =>
          (await import('/workers/sceneWorker.js')).auditGpuOrbitTrial()
        );
        await worker.evaluate(
          async (clearDemand) => (await import('/workers/sceneWorker.js')).pauseGpuOrbitFeedback(clearDemand),
          clearNearDemand
        );
        await delay(1000);
        const pauseStartCut = await worker.evaluate(async () =>
          (await import('/workers/sceneWorker.js')).auditGpuOrbitTrial()
        );
        const pausedFeedback = await samplePublishedCadence(page);
        const pausedCut = await worker.evaluate(async () =>
          (await import('/workers/sceneWorker.js')).auditGpuOrbitTrial()
        );
        await page.evaluate(async () => {
          await window.mzttModel.destroy();
        });
        const cleanup = await waitForReady(page, 0, baseline.gpu.buffers);
        const errors = await page.evaluate(async () => {
          await viewer.destroy();
          return window.errors;
        });
        report.pair[label] = {
          initial,
          indexedNear,
          clusterNear,
          activation,
          fixedCut,
          endCut,
          pausedFeedback,
          pauseStartCut,
          pausedCut,
          clearedDemand: clearNearDemand,
          cleanup,
          errors,
        };
        assert.deepEqual([...setupErrors, ...errors], []);
        continue;
      }
      let trace;
      let traceSession;
      if (orbitDiagnostics && !gpuOrbitPair) {
        traceSession = await browser.newBrowserCDPSession();
        trace = new NativePerformanceObserver({
          send: (method, params) => traceSession.send(method, params),
          wait: async (event) => (await once(traceSession, event, { signal: AbortSignal.timeout(15000) }))[0],
        });
        try {
          await traceSession.send('Tracing.start', {
            transferMode: 'ReturnAsStream',
            traceConfig: {
              recordMode: 'recordContinuously',
              traceBufferSizeInKb: 65536,
              includedCategories: [
                'blink.user_timing',
                'viz',
                'gpu',
                'cc',
                'toplevel',
                'disabled-by-default-v8.gc',
              ],
              excludedCategories: ['*'],
            },
          });
        } catch (error) {
          report.orbitTraceError = String(error);
          trace = undefined;
        }
      }
      const probe = worker.evaluate(async (plan) => (await import('/workers/sceneWorker.js')).measure(plan), {
        phases: phaseEnds,
        near: report.plan.near,
        far: report.plan.far,
        origin: [packet.readDoubleLE(16), packet.readDoubleLE(24), packet.readDoubleLE(32)],
        center: bounds.slice(0, 3),
      });
      let watchdog;
      const expire = new Promise((_, reject) => {
        watchdog = setTimeout(() => reject(new Error('Scene trajectory exceeded 60 seconds.')), 60000);
      });
      const data = await Promise.race([probe, expire]).finally(() => clearTimeout(watchdog));
      await writeFile(resolve(evidence, label + '-frames.json'), JSON.stringify(data) + '\n');
      if (trace !== undefined) {
        try {
          report.orbitTrace = await trace.finish(resolve(evidence, 'orbit-trace.json'));
        } catch (error) {
          report.orbitTraceError = String(error);
        }
      }
      await traceSession?.detach();
      assert.equal(data.adapter.vendor, 'nvidia');
      const requests = report.traffic.slice(begin);
      const elapsedRequests = requests.filter(
        ({ at }) => at >= data.startedAt && at < data.startedAt + phaseEnds.at(-1)
      );
      const repeated = [];
      const seen = new Set();
      for (const request of elapsedRequests) {
        if (request.range !== undefined) {
          const key = request.path + '/' + request.range;
          if (seen.has(key)) {
            repeated.push(request);
          }
          seen.add(key);
        }
      }
      const metrics = summarize(data, requests, monitor.rows, phaseEnds);
      report.pair[label] = {
        initial,
        initialCard,
        adapter: data.adapter,
        firstFineSubmitMs: data.firstFineMs,
        blockedRoots: data.blockedRoots,
        activation,
        fixedCut,
        phases: metrics,
        repeated,
      };
      await page.screenshot({ path: resolve(evidence, label + '.png'), timeout: 10000 });
      const state = await page.evaluate(() => viewer.inspect());
      report.pair[label].endGpu = state.gpu;
      if (label === 'cluster') {
        report.pair[label].endCut = await worker.evaluate(async () =>
          (await import('/workers/sceneWorker.js')).auditGpuOrbitTrial()
        );
        assert.ok(report.pair[label].endCut.active.surfaceFrames > 0);
        await page.evaluate((pose) => viewer.camera.setView(pose), awayPose);
        report.pair[label].outside = await waitForReady(page, 0, baseline.gpu.buffers);
        report.pair[label].retired = await worker.evaluate(async () =>
          (await import('/workers/sceneWorker.js')).auditGpuOrbitTrial()
        );
        assert.ok(report.pair[label].retired.retired);
        assert.equal(report.pair[label].retired.active, undefined);
        await page.evaluate((pose) => viewer.camera.setView(pose), farPose);
        report.pair[label].returned = await waitForReady(page, 197);
      } else if (admissionLifecycle) {
        assert.equal(metrics.zoom.emptyDrawFrames, 0);
        await page.evaluate((pose) => viewer.camera.setView(pose), awayPose);
        report.pair[label].outside = await waitForReady(page, 0, baseline.gpu.buffers);
        await page.evaluate((pose) => viewer.camera.setView(pose), farPose);
        report.pair[label].returned = await waitForReady(page, 197);
        await page.evaluate((pose) => viewer.camera.setView(pose), visiblePose);
        report.pair[label].refinedAgain = await waitForReady(page);
      }
      await page.evaluate(async () => {
        await window.mzttModel.destroy();
      });
      report.pair[label].cleanup = await waitForReady(page, 0, baseline.gpu.buffers);
      report.pair[label].errors = await page.evaluate(async () => {
        await viewer.destroy();
        return window.errors;
      });
      assert.equal(state.gpu.fineErrors, 0, state.gpu.fineError);
      assert.deepEqual(data.errors, []);
      assert.deepEqual([...setupErrors, ...report.pair[label].errors], []);
    } catch (error) {
      caught = error;
      throw error;
    } finally {
      if (caught !== undefined) {
        report.pair[label] ??= {};
        report.pair[label].failure = String(caught.stack ?? caught);
      }
      await page.close();
      await writeFile(resolve(evidence, 'progress.json'), JSON.stringify(report, null, 2) + '\n');
    }
    process.stdout.write(`03 ${label}: trajectory captured\n`);
  }
  if (gpuOrbitPair) {
    report.status = 'passed';
    return;
  }
  const { coarse, detail } = report.pair;
  assert.ok(detail.firstFineSubmitMs >= 0);
  assert.ok((detail.phases.zoom ?? detail.phases.orbit).fineMax > 0);
  if (coarse === undefined) {
    report.status = 'passed';
    return;
  }
  report.comparison = {};
  for (const phase of phases.slice(1)) {
    const base = coarse.phases[phase];
    const test = detail.phases[phase];
    report.comparison[phase] = {
      fpsDelta: test.fps - base.fps,
      p99DeltaMs: test.intervalsMs.p99 - base.intervalsMs.p99,
    };
  }
  report.status = 'passed';
}
