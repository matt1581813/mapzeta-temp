import type { UnifiedCloudTimingSnapshot } from '../../../../../shared/volume/UnifiedClouds.js';

export const CLOUD_TIMESTAMP_SLOTS = 3;
/** Pairs 0..6 retain the v1 pass order. Pair 7 measures the v2 cache update. */
export const CLOUD_TIMESTAMP_QUERIES = 16;
export const CLOUD_TIMESTAMP_WINDOW_CAPACITY = 128;

export interface CloudTimestampSlot {
  readonly querySet: GPUQuerySet;
  readonly resolveBuffer: GPUBuffer;
  readonly readBuffer: GPUBuffer;
  pending: boolean;
  mask: number;
  isScene: boolean;
  frameIndex: number;
  cpuEncodeMs: number;
  teacherSamples: number;
  secondaryMoonSkipped: boolean;
  marchPipelineLabel: string;
  atmoDirty: boolean;
}

export interface CloudTimestampExtendedMetrics {
  readonly cacheUpdateMs: number;
  readonly minNonZeroDeltaUs: number;
  /** Minimum non-zero pass delta observed since profiler start or last reset. */
  readonly observedMinDeltaUs: number;
  /** True once hardware timestamps demonstrate sub-100 us unquantized resolution. */
  readonly quantizationLifted: boolean;
  /** Number of readback frames currently in the rolling percentile window (0..128). */
  readonly sampleCount: number;
  readonly cloudTotalP50Ms: number;
  readonly cloudTotalP95Ms: number;
  readonly cloudTotalP99Ms: number;
  readonly cacheUpdateP95Ms: number;
}

/**
 * Determine whether an observed GPU timestamp delta (in nanoseconds) proves that
 * WebGPU's default 100 us privacy quantization is lifted (`--disable-dawn-features=timestamp_quantization`).
 */
export function isTimestampDeltaUnquantizedNs(deltaNs: number): boolean {
  if (!Number.isFinite(deltaNs) || deltaNs <= 0) {
    return false;
  }
  return deltaNs < 99_000 || deltaNs % 100_000 !== 0;
}

/**
 * Compute an interpolated percentile from the first `count` entries of `ring` using a caller-owned
 * scratch buffer (zero per-call heap allocations).
 */
export function computeRollingPercentile(
  ring: Float64Array,
  count: number,
  scratch: Float64Array,
  quantile: number
): number {
  if (count <= 0) {
    return 0;
  }
  for (let i = 0; i < count; i++) {
    scratch[i] = ring[i]!;
  }
  const view = scratch.subarray(0, count);
  view.sort();
  const q = Math.max(0, Math.min(1, quantile));
  const idx = q * (count - 1);
  const lo = Math.floor(idx);
  const hi = Math.min(count - 1, Math.ceil(idx));
  const frac = idx - lo;
  return view[lo]! + (view[hi]! - view[lo]!) * frac;
}

/** Release callbacks unregister and destroy the corresponding GPU object. */
export interface CloudTimestampResourceTracker {
  readonly trackBuffer: (desc: GPUBufferDescriptor) => GPUBuffer;
  readonly releaseBuffer: (buf: GPUBuffer | undefined) => void;
  readonly trackQuerySet: (qs: GPUQuerySet) => void;
  readonly releaseQuerySet: (qs: GPUQuerySet | undefined) => void;
}

function sceneLoggingEnabled(): boolean {
  return (globalThis as { __MAPZETA_CLOUD_TIMING__?: boolean }).__MAPZETA_CLOUD_TIMING__ === true;
}

export class CloudTimestampProfiler {
  readonly timestampsSupported: boolean;

  private readonly _ring: CloudTimestampSlot[] = [];
  private readonly _timingListeners: ((snap: UnifiedCloudTimingSnapshot) => void)[] = [];
  private readonly _durations: [number, number, number, number, number, number, number, number] = [
    0, 0, 0, 0, 0, 0, 0, 0,
  ];
  private readonly _cloudTotalWindow = new Float64Array(CLOUD_TIMESTAMP_WINDOW_CAPACITY);
  private readonly _cacheUpdateWindow = new Float64Array(CLOUD_TIMESTAMP_WINDOW_CAPACITY);
  private readonly _sortScratch = new Float64Array(CLOUD_TIMESTAMP_WINDOW_CAPACITY);
  private _windowCursor = 0;
  private _windowCount = 0;
  private _observedMinDeltaNs = Infinity;
  private _quantizationLifted = false;
  private _cursor = 0;
  private _destroyed = false;
  private _sceneTimingEnabled = false;
  private _sceneTimingLogCount = 0;
  private _pendingSceneSlot: CloudTimestampSlot | undefined;
  private _prevSubmitTime = 0;
  private _fpsEma = 0;
  private _latestTiming: UnifiedCloudTimingSnapshot;
  private _latestExtended: CloudTimestampExtendedMetrics = Object.freeze({
    cacheUpdateMs: 0,
    minNonZeroDeltaUs: 0,
    observedMinDeltaUs: 0,
    quantizationLifted: false,
    sampleCount: 0,
    cloudTotalP50Ms: 0,
    cloudTotalP95Ms: 0,
    cloudTotalP99Ms: 0,
    cacheUpdateP95Ms: 0,
  });

  constructor(
    private readonly device: GPUDevice,
    private readonly tracker: CloudTimestampResourceTracker
  ) {
    this.timestampsSupported = device.features.has('timestamp-query');
    this._latestTiming = Object.freeze({
      timestampsSupported: this.timestampsSupported,
      frameIndex: 0,
      submitFps: 0,
      cpuEncodeMs: 0,
      atmosphereViewMs: 0,
      cloudMarchMs: 0,
      cloudResolveMs: 0,
      compositeMs: 0,
      cloudTotalMs: 0,
      teacherPassMs: 0,
      teacherSamples: 0,
      totalGpuSpanMs: 0,
      secondaryMoonSkipped: false,
    });
  }

  initialize(): void {
    if (!this.timestampsSupported || this._ring.length > 0 || this._destroyed) {
      return;
    }
    for (let i = 0; i < CLOUD_TIMESTAMP_SLOTS; i++) {
      const querySet = this.device.createQuerySet({
        label: `ucTimestamps_${i}`,
        type: 'timestamp',
        count: CLOUD_TIMESTAMP_QUERIES,
      });
      this.tracker.trackQuerySet(querySet);
      const resolveBuffer = this.tracker.trackBuffer({
        label: `ucTsResolve_${i}`,
        size: CLOUD_TIMESTAMP_QUERIES * 8,
        usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC,
      });
      const readBuffer = this.tracker.trackBuffer({
        label: `ucTsRead_${i}`,
        size: CLOUD_TIMESTAMP_QUERIES * 8,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
      });
      this._ring.push({
        querySet,
        resolveBuffer,
        readBuffer,
        pending: false,
        mask: 0,
        isScene: false,
        frameIndex: 0,
        cpuEncodeMs: 0,
        teacherSamples: 0,
        secondaryMoonSkipped: false,
        marchPipelineLabel: '',
        atmoDirty: false,
      });
    }
  }

  get latestTiming(): UnifiedCloudTimingSnapshot {
    return this._latestTiming;
  }

  get latestExtendedMetrics(): CloudTimestampExtendedMetrics {
    return this._latestExtended;
  }

  get submitFps(): number {
    return this._fpsEma;
  }

  setSceneTimingEnabled(enabled: boolean): void {
    this._sceneTimingEnabled = enabled;
  }

  /** Reset rolling percentile windows while preserving hardware timestamp resolution discovery. */
  resetPercentileWindow(): void {
    this._windowCursor = 0;
    this._windowCount = 0;
    this._latestExtended = Object.freeze({
      cacheUpdateMs: 0,
      minNonZeroDeltaUs: 0,
      observedMinDeltaUs: this._observedMinDeltaNs === Infinity ? 0 : this._observedMinDeltaNs / 1000,
      quantizationLifted: this._quantizationLifted,
      sampleCount: 0,
      cloudTotalP50Ms: 0,
      cloudTotalP95Ms: 0,
      cloudTotalP99Ms: 0,
      cacheUpdateP95Ms: 0,
    });
  }

  addTimingListener(listener: (snap: UnifiedCloudTimingSnapshot) => void): () => void {
    this._timingListeners.push(listener);
    return () => {
      const idx = this._timingListeners.indexOf(listener);
      if (idx >= 0) {
        this._timingListeners.splice(idx, 1);
      }
    };
  }

  /** Call only after a successful submit. */
  recordSubmitTimestamp(nowMs: number = performance.now()): number {
    if (this._prevSubmitTime > 0) {
      const dtMs = Math.max(0.1, nowMs - this._prevSubmitTime);
      const instFps = 1000 / dtMs;
      this._fpsEma = this._fpsEma === 0 ? instFps : this._fpsEma * 0.9 + instFps * 0.1;
    }
    this._prevSubmitTime = nowMs;
    return this._fpsEma;
  }

  /** Skip the sample without blocking rendering when the current ring slot is busy. */
  acquireSlot(isScene: boolean, atmoDirty: boolean): CloudTimestampSlot | undefined {
    if (!this.timestampsSupported || this._destroyed || this._ring.length === 0) {
      return undefined;
    }
    if (
      isScene &&
      !this._sceneTimingEnabled &&
      this._timingListeners.length === 0 &&
      !sceneLoggingEnabled()
    ) {
      return undefined;
    }
    const slot = this._ring[this._cursor]!;
    if (slot.pending) {
      return undefined;
    }
    slot.mask = 0;
    slot.isScene = isScene;
    slot.marchPipelineLabel = '';
    slot.atmoDirty = atmoDirty;
    this._cursor = (this._cursor + 1) % this._ring.length;
    return slot;
  }

  encodeResolve(encoder: GPUCommandEncoder, slot: CloudTimestampSlot): void {
    encoder.resolveQuerySet(slot.querySet, 0, CLOUD_TIMESTAMP_QUERIES, slot.resolveBuffer, 0);
    encoder.copyBufferToBuffer(slot.resolveBuffer, 0, slot.readBuffer, 0, CLOUD_TIMESTAMP_QUERIES * 8);
  }

  setPendingSceneSlot(slot: CloudTimestampSlot | undefined): void {
    this._pendingSceneSlot = slot;
  }

  takePendingSceneSlot(): CloudTimestampSlot | undefined {
    const slot = this._pendingSceneSlot;
    this._pendingSceneSlot = undefined;
    return slot;
  }

  /** Both recording paths accept raw Teacher tile counts (16 tiles per full sample). */
  scheduleReadback(slot: CloudTimestampSlot, frameIndex: number, teacherSamples: number): void {
    slot.pending = true;
    slot.frameIndex = frameIndex;
    slot.teacherSamples = Math.floor(teacherSamples / 16);
    void this._readback(slot);
  }

  private async _readback(slot: CloudTimestampSlot): Promise<void> {
    try {
      await slot.readBuffer.mapAsync(GPUMapMode.READ);
      if (!this._destroyed) {
        this._publishReadback(slot);
      }
    } catch {
      // Failed timing diagnostics must not keep a ring slot busy.
      slot.pending = false;
    }
  }

  private _publishReadback(slot: CloudTimestampSlot): void {
    const raw = new BigUint64Array(slot.readBuffer.getMappedRange());
    // Decode synchronously before listener dispatch, so all slots can share this scratch array.
    const ms = this._durations;
    let minTs: bigint | undefined;
    let maxTs: bigint | undefined;
    let minNs = Infinity;
    for (let bit = 0; bit < 8; bit++) {
      if ((slot.mask & (1 << bit)) === 0) {
        ms[bit] = 0;
        continue;
      }
      const a = raw[bit * 2]!;
      const b = raw[bit * 2 + 1]!;
      if (minTs === undefined || a < minTs) {
        minTs = a;
      }
      if (maxTs === undefined || b > maxTs) {
        maxTs = b;
      }
      const ns = b >= a ? Number(b - a) : 0;
      ms[bit] = ns * 1e-6;
      if (ns > 0) {
        if (ns < minNs) {
          minNs = ns;
        }
        if (ns < this._observedMinDeltaNs) {
          this._observedMinDeltaNs = ns;
        }
        if (!this._quantizationLifted && isTimestampDeltaUnquantizedNs(ns)) {
          this._quantizationLifted = true;
        }
      }
    }
    const atmosphereViewMs = ms[0];
    const cloudMarchMs = ms[1];
    const cloudResolveMs = ms[2];
    const teacherPassMs = ms[3];
    const slot4Ms = ms[4];
    const sceneLayerMs = slot.isScene ? ms[5] : 0;
    const sceneOverMs = slot.isScene ? ms[6] : 0;
    const cacheUpdateMs = ms[7];
    const skyShellMs = slot.isScene ? slot4Ms : 0;
    const compositeMs = slot.isScene ? skyShellMs + sceneLayerMs + sceneOverMs : slot4Ms;
    const totalGpuSpanMs =
      minTs !== undefined && maxTs !== undefined && maxTs >= minTs ? Number(maxTs - minTs) * 1e-6 : 0;
    slot.readBuffer.unmap();
    slot.pending = false;

    const cloudTotalMs = cloudMarchMs + cloudResolveMs + cacheUpdateMs;
    this._cloudTotalWindow[this._windowCursor] = cloudTotalMs;
    this._cacheUpdateWindow[this._windowCursor] = cacheUpdateMs;
    this._windowCursor = (this._windowCursor + 1) % CLOUD_TIMESTAMP_WINDOW_CAPACITY;
    if (this._windowCount < CLOUD_TIMESTAMP_WINDOW_CAPACITY) {
      this._windowCount += 1;
    }

    const snap: UnifiedCloudTimingSnapshot = Object.freeze({
      timestampsSupported: true,
      frameIndex: slot.frameIndex,
      submitFps: this._fpsEma,
      cpuEncodeMs: slot.cpuEncodeMs,
      atmosphereViewMs,
      cloudMarchMs,
      cloudResolveMs,
      compositeMs,
      cloudTotalMs,
      teacherPassMs,
      teacherSamples: slot.teacherSamples,
      totalGpuSpanMs,
      secondaryMoonSkipped: slot.secondaryMoonSkipped,
      ...(slot.isScene
        ? {
            skyShellMs,
            sceneLayerMs,
            sceneOverMs,
            marchPipelineLabel: slot.marchPipelineLabel,
            atmoDirty: slot.atmoDirty,
          }
        : {}),
    });
    this._latestTiming = snap;
    this._latestExtended = Object.freeze({
      cacheUpdateMs,
      minNonZeroDeltaUs: minNs === Infinity ? 0 : minNs / 1000,
      observedMinDeltaUs: this._observedMinDeltaNs === Infinity ? 0 : this._observedMinDeltaNs / 1000,
      quantizationLifted: this._quantizationLifted,
      sampleCount: this._windowCount,
      cloudTotalP50Ms: computeRollingPercentile(
        this._cloudTotalWindow,
        this._windowCount,
        this._sortScratch,
        0.5
      ),
      cloudTotalP95Ms: computeRollingPercentile(
        this._cloudTotalWindow,
        this._windowCount,
        this._sortScratch,
        0.95
      ),
      cloudTotalP99Ms: computeRollingPercentile(
        this._cloudTotalWindow,
        this._windowCount,
        this._sortScratch,
        0.99
      ),
      cacheUpdateP95Ms: computeRollingPercentile(
        this._cacheUpdateWindow,
        this._windowCount,
        this._sortScratch,
        0.95
      ),
    });
    if (slot.isScene && sceneLoggingEnabled()) {
      this._sceneTimingLogCount += 1;
      if (this._sceneTimingLogCount % 4 === 0) {
        console.debug('[uc-scene-timing]', JSON.stringify(snap));
      }
    }
    for (const listener of this._timingListeners) {
      listener(snap);
    }
  }

  recordUnsupportedFrame(
    frameIndex: number,
    cpuEncodeMs: number,
    teacherSamples: number,
    secondaryMoonSkipped: boolean
  ): void {
    const snap: UnifiedCloudTimingSnapshot = Object.freeze({
      timestampsSupported: false,
      frameIndex,
      submitFps: this._fpsEma,
      cpuEncodeMs,
      atmosphereViewMs: 0,
      cloudMarchMs: 0,
      cloudResolveMs: 0,
      compositeMs: 0,
      cloudTotalMs: 0,
      teacherPassMs: 0,
      teacherSamples: Math.floor(teacherSamples / 16),
      totalGpuSpanMs: 0,
      secondaryMoonSkipped,
    });
    this._latestTiming = snap;
  }

  destroy(): void {
    this._destroyed = true;
    this._pendingSceneSlot = undefined;
    this._timingListeners.length = 0;
    for (const slot of this._ring) {
      this.tracker.releaseQuerySet(slot.querySet);
      this.tracker.releaseBuffer(slot.resolveBuffer);
      this.tracker.releaseBuffer(slot.readBuffer);
    }
    this._ring.length = 0;
  }
}
