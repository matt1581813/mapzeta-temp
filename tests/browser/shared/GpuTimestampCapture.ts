/**
 * Bounded diagnostic-only port of Cesium's WebGPUTimestampProfiler/summarizeWebGPUTimestamps.
 * Source identities and original assertions:artifacts/migration/gpuTimestampDiagnostics/reference/.
 * This implementation is not imported by the three ordinary application entry graphs.
 * Copyright notices for the original Cesium fork remain in docs/licenses/legacyCesiumFork.txt.
 */

/** Capture-entry limits;GPU and CPU storage are fixed for the entire window. */
export interface TimestampCaptureLimits {
  readonly maximumPassesPerFrame?: number;
  readonly maximumCaptureFrames?: number;
}
/** Feature facts recorded at actual device creation,not queried again per frame. */
export interface TimestampCaptureSupport {
  readonly enabled: boolean;
  readonly adapterSupported: boolean;
}
/** A lane-owned descriptor borrowed until endPass;the capture replaces slot/offset values before reuse. */
export interface TimestampPassToken {
  slot: number;
  readonly timestampWrites: GPURenderPassTimestampWrites;
}
/** Detached one-pass timing;null means actual timestamp data is unavailable. */
export interface TimestampPassResult {
  readonly label: string | null;
  readonly type: 'render' | 'compute';
  readonly durationMilliseconds: number | null;
}
/** Detached source identity and ordered pass samples for one valid logical frame. */
export interface TimestampFrameResult {
  readonly captureFrameIndex: number;
  readonly sourceFrameNumber: number | null;
  readonly passCount: number;
  readonly droppedPassCount: number;
  readonly frameSpanMilliseconds: number | null;
  readonly passes: TimestampPassResult[];
}
/** Post-window results;querySetCount retains the original field's meaning:query slots,not number of query-set objects. */
export interface TimestampCaptureResult {
  readonly state: 'complete' | 'unavailable';
  readonly supported: boolean;
  readonly reason?: string;
  readonly feature: 'timestamp-query';
  readonly frameCount: number;
  readonly frames: TimestampFrameResult[];
  readonly droppedFrameCount: number;
  readonly droppedPassCount: number;
  readonly boundaryCopyCount: number;
  readonly mapCount: number;
  readonly querySetCount: number;
  readonly timestampQueryLaneCount: 4;
  readonly maximumPassesPerFrame: number;
  readonly maximumCaptureFrames: number;
  readonly rawTimestampPairBytes: 16;
  readonly frameStrideBytes: number | undefined;
  readonly scratchBufferBytes: number;
  readonly resultBufferBytes: number;
  readonly readbackBufferBytes: number;
  readonly unavailableFields: string[];
}
interface TimestampResources {
  readonly query: GPUQuerySet;
  readonly scratch: GPUBuffer;
  readonly result: GPUBuffer;
  readonly readback: GPUBuffer;
  readonly queryCount: number;
  readonly frameStride: number;
  readonly byteLength: number;
  disposed: boolean;
}
interface Capture {
  state: 'capturing' | 'reading' | 'unavailable';
  readonly maximumPassesPerFrame: number;
  readonly maximumCaptureFrames: number;
  readonly resources: TimestampResources | undefined;
  readonly sources: Float64Array;
  readonly hasSource: Uint8Array;
  readonly valid: Uint8Array;
  readonly passCounts: Uint16Array;
  readonly droppedCounts: Uint32Array;
  readonly passTypes: Uint8Array;
  readonly passResolved: Uint8Array;
  readonly passLabels: (string | null)[];
  readonly sourceIndices: Map<number, number>;
  readonly tokens: TimestampPassToken[];
  currentFrameIndex: number;
  openNullFrameIndex: number;
  allocatedFrameCount: number;
  recordedFrameCount: number;
  recordedPassCount: number;
  droppedFrameCount: number;
  droppedPassCount: number;
  boundaryCopyCount: number;
  mapCount: number;
}

/** Diagnostic recorder with four reusable query lanes,256-byte resolves and16-byte packed pairs.
 * No frame submits/maps/completion promises are created here until explicit endCapture after a measurement window.
 * Trusted frame/pass calls are Scene-local;capture limits are validated once at beginCapture.
 */
export class GpuTimestampCapture {
  readonly capabilities: Readonly<{
    feature: 'timestamp-query';
    enabled: boolean;
    adapterSupported: boolean;
    deviceSupported: boolean;
    supported: boolean;
    reason: string;
    maximumPassesPerFrame: 512;
    maximumCaptureFrames: 32768;
    timestampQueryLaneCount: 4;
    rawTimestampPairBytes: 16;
    resolveScratchStrideBytes: 256;
  }>;
  private _capture: Capture | undefined;
  private _destroyed = false;

  /** Capture immutable device feature admission once.
   * @param _device Actual diagnostic Worker's device;ordinary product devices are never replaced by this owner.
   * @param support Explicit opt-in and adapter feature facts from the cold native request boundary.
   * @returns A recorder with no GPU allocations until beginCapture.
   */
  constructor(
    private readonly _device: GPUDevice,
    support: TimestampCaptureSupport
  ) {
    const deviceSupported = _device.features.has('timestamp-query');
    const supported = support.enabled && support.adapterSupported && deviceSupported;
    this.capabilities = Object.freeze({
      feature: 'timestamp-query',
      enabled: support.enabled,
      adapterSupported: support.adapterSupported,
      deviceSupported,
      supported,
      reason: !support.enabled
        ? 'disabled'
        : !support.adapterSupported
          ? 'adapter-feature-unavailable'
          : !deviceSupported
            ? 'device-feature-unavailable'
            : 'ready',
      maximumPassesPerFrame: 512,
      maximumCaptureFrames: 32768,
      timestampQueryLaneCount: 4,
      rawTimestampPairBytes: 16,
      resolveScratchStrideBytes: 256,
    });
  }

  /** Read detached lifecycle/resource counters only at an explicit diagnostic boundary. */
  get state() {
    const c = this._capture;
    const r = c?.resources;
    return {
      state: c?.state ?? 'idle',
      active: c?.state === 'capturing',
      supported: !this._destroyed && this.capabilities.supported,
      reason: this._destroyed ? 'destroyed' : this.capabilities.reason,
      maximumPassesPerFrame: c?.maximumPassesPerFrame,
      maximumCaptureFrames: c?.maximumCaptureFrames,
      allocatedFrameCount: c?.allocatedFrameCount ?? 0,
      recordedFrameCount: c?.recordedFrameCount ?? 0,
      recordedPassCount: c?.recordedPassCount ?? 0,
      droppedFrameCount: c?.droppedFrameCount ?? 0,
      droppedPassCount: c?.droppedPassCount ?? 0,
      indexedSourceCount: c?.sourceIndices.size ?? 0,
      boundaryCopyCount: c?.boundaryCopyCount ?? 0,
      mapCount: c?.mapCount ?? 0,
      querySetCount: r?.queryCount ?? 0,
      frameStrideBytes: r?.frameStride,
      scratchBufferBytes: r === undefined ? 0 : 256,
      resultBufferBytes: r?.byteLength ?? 0,
      readbackBufferBytes: r?.byteLength ?? 0,
    };
  }

  /** Prepare one finite capture and all reusable token dictionaries before measured frames.
   * @param options Positive pass/frame capacities;defaults64/120,hard limits512/32768.
   * @returns Detached initial state;unsupported devices allocate no native objects.
   * @throws Invalid limits,overlapping capture,terminal owner,device limit or actual native allocation failure.
   */
  beginCapture(options: TimestampCaptureLimits = {}) {
    if (this._destroyed) {
      throw new Error('GPU timestamp capture was destroyed');
    }
    if (this._capture !== undefined) {
      throw new Error('GPU timestamp capture is already active');
    }
    const maximumPassesPerFrame = _limit(options.maximumPassesPerFrame, 64, 512, 'maximumPassesPerFrame');
    const maximumCaptureFrames = _limit(options.maximumCaptureFrames, 120, 32768, 'maximumCaptureFrames');
    const frameStride = Math.ceil((maximumPassesPerFrame * 16) / 256) * 256;
    if (
      this.capabilities.supported &&
      frameStride * maximumCaptureFrames > this._device.limits.maxBufferSize
    ) {
      throw new Error('GPU timestamp capture exceeds this device maxBufferSize');
    }
    const frameSlots = this.capabilities.supported ? maximumCaptureFrames : 0;
    const passSlots = maximumPassesPerFrame * frameSlots;
    // CPU allocations precede native ownership;failure here cannot leak a device resource.
    const sources = new Float64Array(frameSlots);
    const hasSource = new Uint8Array(frameSlots);
    const valid = new Uint8Array(frameSlots);
    const passCounts = new Uint16Array(frameSlots);
    const droppedCounts = new Uint32Array(frameSlots);
    const passTypes = new Uint8Array(passSlots);
    const passResolved = new Uint8Array(passSlots);
    const passLabels = new Array<string | null>(passSlots);
    const sourceIndices = new Map<number, number>();
    const tokens: TimestampPassToken[] = [];
    let resources: TimestampResources | undefined;
    try {
      if (this.capabilities.supported) {
        resources = this._createResources(maximumPassesPerFrame, maximumCaptureFrames, frameStride);
        for (let index = 0; index < maximumPassesPerFrame * 4; index++) {
          tokens.push({
            slot: -1,
            timestampWrites: {
              querySet: resources.query,
              beginningOfPassWriteIndex: index * 2,
              endOfPassWriteIndex: index * 2 + 1,
            },
          });
        }
      }
      this._capture = {
        state: resources === undefined ? 'unavailable' : 'capturing',
        maximumPassesPerFrame,
        maximumCaptureFrames,
        resources,
        sources,
        hasSource,
        valid,
        passCounts,
        droppedCounts,
        passTypes,
        passResolved,
        passLabels,
        sourceIndices,
        tokens,
        currentFrameIndex: -1,
        openNullFrameIndex: -1,
        allocatedFrameCount: 0,
        recordedFrameCount: 0,
        recordedPassCount: 0,
        droppedFrameCount: 0,
        droppedPassCount: 0,
        boundaryCopyCount: 0,
        mapCount: 0,
      };
    } catch (error) {
      if (resources !== undefined) {
        _disposeResources(resources);
      }
      throw error;
    }
    return this.state;
  }

  /** Begin/join the trusted Scene source number in O(1);null identities join only while open.
   * @param source Actual Scene source frame or an explicitly unavailable null identity.
   * @returns Fixed row slot,or-1 when inactive/overflowed;no parameter validation or new frame object.
   */
  beginFrame(source: number | null): number {
    const c = this._capture;
    if (c?.state !== 'capturing') {
      return -1;
    }
    let index = source === null ? c.openNullFrameIndex : (c.sourceIndices.get(source) ?? -1);
    if (index < 0) {
      if (c.allocatedFrameCount === c.maximumCaptureFrames) {
        c.droppedFrameCount++;
        c.currentFrameIndex = -1;
        return -1;
      }
      index = c.allocatedFrameCount++;
      c.recordedFrameCount++;
      c.valid[index] = 1;
      c.sources[index] = source ?? 0;
      c.hasSource[index] = source === null ? 0 : 1;
      if (source === null) {
        c.openNullFrameIndex = index;
      } else {
        c.sourceIndices.set(source, index);
      }
    }
    c.currentFrameIndex = index;
    return index;
  }

  /** Close the current native-submit-owned frame;the caller invokes abortFrame when submit fails. */
  endFrame(): void {
    const c = this._capture;
    if (c?.state !== 'capturing') {
      return;
    }
    if (c.openNullFrameIndex === c.currentFrameIndex) {
      c.openNullFrameIndex = -1;
    }
    c.currentFrameIndex = -1;
  }

  /** Borrow a preallocated lane token for one ordered native pass.
   * @param type Trusted native render/compute kind.
   * @param label Prepared native label or explicit unavailable label.
   * @returns Existing token/dictionary,or undefined after capacity overflow;resolve it before its lane is reused.
   */
  beginPass(type: 'render' | 'compute', label: string | null): TimestampPassToken | undefined {
    const c = this._capture;
    if (c?.state !== 'capturing' || c.currentFrameIndex < 0) {
      return undefined;
    }
    const frame = c.currentFrameIndex;
    const count = c.passCounts[frame]!;
    if (count === c.maximumPassesPerFrame) {
      c.droppedCounts[frame] = c.droppedCounts[frame]! + 1;
      c.droppedPassCount++;
      return undefined;
    }
    const slot = frame * c.maximumPassesPerFrame + count;
    const token = c.tokens[(frame % 4) * c.maximumPassesPerFrame + count]!;
    token.slot = slot;
    c.passCounts[frame] = count + 1;
    c.recordedPassCount++;
    c.passTypes[slot] = type === 'render' ? 1 : 2;
    c.passLabels[slot] = label;
    return token;
  }

  /** Resolve on the pass's original encoder and copy the pair before query-lane reuse.
   * @param encoder Actual same-frame encoder after its native pass has ended.
   * @param token Current borrowed token;undefined means this pass was intentionally unmeasured after overflow.
   * @returns No value;no encoder submit,map or queue completion request.
   */
  endPass(encoder: GPUCommandEncoder, token: TimestampPassToken | undefined): void {
    const c = this._capture;
    if (c?.state !== 'capturing' || token === undefined) {
      return;
    }
    const r = c.resources!;
    const frame = Math.floor(token.slot / c.maximumPassesPerFrame);
    const pass = token.slot % c.maximumPassesPerFrame;
    encoder.resolveQuerySet(r.query, token.timestampWrites.beginningOfPassWriteIndex!, 2, r.scratch, 0);
    encoder.copyBufferToBuffer(r.scratch, 0, r.result, frame * r.frameStride + pass * 16, 16);
    c.passResolved[token.slot] = 1;
  }

  /** Remove a real aborted/rejected frame and its source lookup before a retry can join it. */
  abortFrame(): void {
    const c = this._capture;
    if (c?.state !== 'capturing' || c.currentFrameIndex < 0) {
      return;
    }
    const index = c.currentFrameIndex;
    c.valid[index] = 0;
    c.recordedFrameCount--;
    c.recordedPassCount -= c.passCounts[index]!;
    c.passCounts[index] = 0;
    c.droppedCounts[index] = 0;
    if (c.hasSource[index] === 1) {
      c.sourceIndices.delete(c.sources[index]!);
    }
    if (c.openNullFrameIndex === index) {
      c.openNullFrameIndex = -1;
    }
    c.currentFrameIndex = -1;
  }

  /** Close recording synchronously,then perform exactly one out-of-window boundary copy/map.
   * @returns Detached actual GPU timestamps or explicit unsupported fields;never estimated from CPU submit duration.
   * @throws Missing/reading/terminal capture,actual native failure or destruction during an awaited native map;all established resources are released.
   */
  async endCapture(): Promise<TimestampCaptureResult> {
    if (this._destroyed) {
      throw new Error('GPU timestamp capture was destroyed');
    }
    const c = this._capture;
    if (c === undefined) {
      throw new Error('GPU timestamp capture is not active');
    }
    if (c.state === 'reading') {
      throw new Error('GPU timestamp capture is already reading');
    }
    c.state = 'reading';
    c.currentFrameIndex = -1;
    c.openNullFrameIndex = -1;
    const r = c.resources;
    let mapped = false;
    try {
      let bytes: ArrayBuffer | undefined;
      if (r !== undefined && c.allocatedFrameCount > 0) {
        const size = c.allocatedFrameCount * r.frameStride;
        const encoder = this._device.createCommandEncoder({ label: 'GPU timestamp capture boundary' });
        encoder.copyBufferToBuffer(r.result, 0, r.readback, 0, size);
        this._device.queue.submit([encoder.finish({ label: 'GPU timestamp capture boundary' })]);
        c.boundaryCopyCount++;
        await r.readback.mapAsync(GPUMapMode.READ, 0, size);
        c.mapCount++;
        mapped = true;
        // Actual destroy can run while mapAsync waits;never inspect a released native buffer or publish that capture as successful.
        if (this._destroyed) {
          throw new Error('GPU timestamp capture was destroyed during readback');
        }
        bytes = r.readback.getMappedRange(0, size);
      }
      return _summarize(c, bytes, this.capabilities.reason);
    } finally {
      if (mapped && r !== undefined && !r.disposed) {
        r.readback.unmap();
      }
      if (r !== undefined) {
        _disposeResources(r);
      }
      c.sourceIndices.clear();
      this._capture = undefined;
    }
  }

  /** Cancel a finite window without readback;it cannot replace an in-progress asynchronous read. */
  abortCapture(): { state: 'idle' | 'aborted'; aborted: boolean } {
    const c = this._capture;
    if (c === undefined) {
      return { state: 'idle', aborted: false };
    }
    if (c.state === 'reading') {
      throw new Error('GPU timestamp capture is already reading');
    }
    if (c.resources !== undefined) {
      _disposeResources(c.resources);
    }
    c.sourceIndices.clear();
    this._capture = undefined;
    return { state: 'aborted', aborted: true };
  }

  /** Release native ownership once,including the actual destroy-during-map path;no GPU-idle wait. */
  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    const c = this._capture;
    if (c?.resources !== undefined) {
      _disposeResources(c.resources);
    }
    c?.sourceIndices.clear();
    this._capture = undefined;
  }

  /**
   * @private Allocate the original bounded native shape and release a partial native failure transactionally.
   */
  private _createResources(passes: number, frames: number, frameStride: number): TimestampResources {
    let query: GPUQuerySet | undefined;
    let scratch: GPUBuffer | undefined;
    let result: GPUBuffer | undefined;
    let readback: GPUBuffer | undefined;
    try {
      query = this._device.createQuerySet({
        type: 'timestamp',
        count: passes * 4 * 2,
        label: 'GPU timestamp bounded queries',
      });
      scratch = this._device.createBuffer({
        label: 'GPU timestamp resolve scratch',
        size: 256,
        usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC,
      });
      result = this._device.createBuffer({
        label: 'GPU timestamp packed results',
        size: frameStride * frames,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
      });
      readback = this._device.createBuffer({
        label: 'GPU timestamp readback',
        size: frameStride * frames,
        usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
      });
      return {
        query,
        scratch,
        result,
        readback,
        queryCount: passes * 4 * 2,
        frameStride,
        byteLength: frameStride * frames,
        disposed: false,
      };
    } catch (error) {
      query?.destroy();
      scratch?.destroy();
      result?.destroy();
      readback?.destroy();
      throw error;
    }
  }
}

/**
 * @private Validate a finite capture limit only at its receiving entry.
 */
function _limit(value: number | undefined, fallback: number, maximum: number, name: string): number {
  const result = value ?? fallback;
  if (!Number.isSafeInteger(result) || result <= 0 || result > maximum) {
    throw new Error(`GPU timestamp ${name} must be a positive integer <=${maximum}`);
  }
  return result;
}

/**
 * @private EndCapture's finally and destroy can meet across mapAsync;the native owner must retire exactly once.
 */
function _disposeResources(resources: TimestampResources): void {
  if (resources.disposed) {
    return;
  }
  resources.disposed = true;
  resources.query.destroy();
  resources.scratch.destroy();
  resources.result.destroy();
  resources.readback.destroy();
}

/**
 * @private Create detached public records only after timing has stopped;missing/unresolved native data stays null.
 */
function _summarize(c: Capture, bytes: ArrayBuffer | undefined, reason: string): TimestampCaptureResult {
  const r = c.resources;
  const values = bytes === undefined ? undefined : new BigUint64Array(bytes);
  const frames: TimestampFrameResult[] = [];
  for (let frame = 0; frame < c.allocatedFrameCount; frame++) {
    if (c.valid[frame] === 0) {
      continue;
    }
    const passes: TimestampPassResult[] = [];
    let first: bigint | undefined;
    let last: bigint | undefined;
    for (let pass = 0; pass < c.passCounts[frame]!; pass++) {
      const slot = frame * c.maximumPassesPerFrame + pass;
      const offset = (frame * r!.frameStride + pass * 16) / 8;
      const resolved = c.passResolved[slot] === 1;
      const begin = resolved ? values?.[offset] : undefined;
      const end = resolved ? values?.[offset + 1] : undefined;
      let duration: number | null = null;
      if (begin !== undefined && end !== undefined && end >= begin) {
        duration = Number(end - begin) / 1_000_000;
        first = first === undefined || begin < first ? begin : first;
        last = last === undefined || end > last ? end : last;
      }
      passes.push({
        label: c.passLabels[slot] ?? null,
        type: c.passTypes[slot] === 1 ? 'render' : 'compute',
        durationMilliseconds: duration,
      });
    }
    frames.push({
      captureFrameIndex: frame,
      sourceFrameNumber: c.hasSource[frame] === 1 ? c.sources[frame]! : null,
      passCount: c.passCounts[frame]!,
      droppedPassCount: c.droppedCounts[frame]!,
      frameSpanMilliseconds:
        first === undefined || last === undefined ? null : Number(last - first) / 1_000_000,
      passes,
    });
  }
  return {
    state: r === undefined ? 'unavailable' : 'complete',
    supported: r !== undefined,
    ...(r === undefined ? { reason } : {}),
    feature: 'timestamp-query',
    frameCount: frames.length,
    frames,
    droppedFrameCount: c.droppedFrameCount,
    droppedPassCount: c.droppedPassCount,
    boundaryCopyCount: c.boundaryCopyCount,
    mapCount: c.mapCount,
    querySetCount: r?.queryCount ?? 0,
    timestampQueryLaneCount: 4,
    maximumPassesPerFrame: c.maximumPassesPerFrame,
    maximumCaptureFrames: c.maximumCaptureFrames,
    rawTimestampPairBytes: 16,
    frameStrideBytes: r?.frameStride,
    scratchBufferBytes: r === undefined ? 0 : 256,
    resultBufferBytes: r?.byteLength ?? 0,
    readbackBufferBytes: r?.byteLength ?? 0,
    unavailableFields: r === undefined ? ['gpu.timestampQuery'] : [],
  };
}
