/**
 * Shared diagnostic telemetry types for MapZeta volumetric clouds.
 * Pure data contracts and validators (zero GPU or DOM dependencies).
 */

/** Same-frame hardware GPU pass timings (milliseconds) from one WebGPU timestamp query set. */
export interface CloudGpuFrameTiming {
  readonly frameSerial: number;
  readonly fieldMs: number;
  readonly marchMs: number;
  readonly overrideMs?: number | undefined;
  readonly resolveMs: number;
  readonly highShellMs?: number | undefined;
  /** 512^2 sun-aligned CloudShadowMap compute pass (0 when volumetricFog or clouds off). */
  readonly cloudShadowMs?: number | undefined;
  /** 3D Froxel volumetric fog + crepuscular rays inject+accumulate compute pass (0 when off). */
  readonly froxelMs?: number | undefined;
  readonly compositeMs: number;
  readonly displayMs: number;
  /** Same-frame sum of dedicated cloud passes: fieldMs + marchMs + overrideMs + resolveMs + highShellMs + compositeMs. */
  readonly cloudPassesMs: number;
  /** Atmosphere view LUT compute pass (skyView + aerialPerspective + horizonPerspective; 0 when camera/light static). */
  readonly atmoViewMs?: number | undefined;
  /** Full-screen AtmosphereComposite common HDR render pass. */
  readonly atmoCompositeMs?: number | undefined;
  /** Sun/Moon atmospheric transmission MRT pass (0 when both bodies out of frustum). */
  readonly atmoTransMs?: number | undefined;
  /** 4-stage solar bloom chain (0 when sun out of frustum or bloom off). */
  readonly atmoBloomMs?: number | undefined;
  /** Same-frame sum of atmosphere passes: atmoViewMs + atmoCompositeMs + atmoTransMs + atmoBloomMs. */
  readonly atmospherePassesMs?: number | undefined;
}

/** Exact per-pixel hardware counters captured from one formal Scene Worker diagnostic march frame. */
export interface CloudDiagnosticCounterSample {
  readonly frameSerial: number;
  readonly width: number;
  readonly height: number;
  readonly totalPixels: number;
  readonly shellHitPixels: number;
  readonly partialClippedPixels: number;
  readonly nonZeroCloudPixels: number;
  readonly earlyExitPixels: number;
  readonly budgetExhaustedPixels: number;
  readonly maxSteps: number;
  readonly densityCalls: number;
  readonly radianceCalls: number;
  readonly nonZeroDensitySamples: number;
  readonly emptySkipMetres: number;
  readonly remainingTransSum: number;
  readonly queue0Tiles: number;
  readonly queue1Tiles: number;
  readonly queue2Tiles: number;
}

/** GPU timing ring and optional diagnostic counters exposed via `inspect()` under `snapshot.gpu.clouds`. */
export interface CloudGpuDiagnostics {
  readonly timestampsSupported: boolean;
  readonly adapterVendor: string;
  readonly adapterArchitecture: string;
  readonly adapterDescription: string;
  readonly internalWidth: number;
  readonly internalHeight: number;
  readonly outputWidth: number;
  readonly outputHeight: number;
  readonly cloudsEnabled: boolean;
  readonly aaMode: string;
  readonly hdrPipeline: string;
  readonly hasHorizon: boolean;
  readonly latest?: CloudGpuFrameTiming | undefined;
  readonly samples: readonly CloudGpuFrameTiming[];
  readonly counters?: CloudDiagnosticCounterSample | undefined;
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`Invalid ${label}`);
  }
  return value as Record<string, unknown>;
}

function finiteNonNegative(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new TypeError(`Invalid ${label}`);
  }
  return value;
}

function nonNegInt(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new TypeError(`Invalid ${label}`);
  }
  return value;
}

function readTiming(raw: unknown): CloudGpuFrameTiming {
  const r = asRecord(raw, 'CloudGpuFrameTiming');
  const atmoViewMs = r.atmoViewMs === undefined ? 0 : finiteNonNegative(r.atmoViewMs, 'cloud timing atmoViewMs');
  const atmoCompositeMs =
    r.atmoCompositeMs === undefined ? 0 : finiteNonNegative(r.atmoCompositeMs, 'cloud timing atmoCompositeMs');
  const atmoTransMs = r.atmoTransMs === undefined ? 0 : finiteNonNegative(r.atmoTransMs, 'cloud timing atmoTransMs');
  const atmoBloomMs = r.atmoBloomMs === undefined ? 0 : finiteNonNegative(r.atmoBloomMs, 'cloud timing atmoBloomMs');
  const atmospherePassesMs =
    r.atmospherePassesMs === undefined
      ? atmoViewMs + atmoCompositeMs + atmoTransMs + atmoBloomMs
      : finiteNonNegative(r.atmospherePassesMs, 'cloud timing atmospherePassesMs');
  return {
    frameSerial: nonNegInt(r.frameSerial, 'cloud timing frameSerial'),
    fieldMs: finiteNonNegative(r.fieldMs, 'cloud timing fieldMs'),
    marchMs: finiteNonNegative(r.marchMs, 'cloud timing marchMs'),
    overrideMs: r.overrideMs === undefined ? 0 : finiteNonNegative(r.overrideMs, 'cloud timing overrideMs'),
    resolveMs: finiteNonNegative(r.resolveMs, 'cloud timing resolveMs'),
    highShellMs: r.highShellMs === undefined ? 0 : finiteNonNegative(r.highShellMs, 'cloud timing highShellMs'),
    cloudShadowMs:
      r.cloudShadowMs === undefined ? 0 : finiteNonNegative(r.cloudShadowMs, 'cloud timing cloudShadowMs'),
    froxelMs: r.froxelMs === undefined ? 0 : finiteNonNegative(r.froxelMs, 'cloud timing froxelMs'),
    compositeMs: finiteNonNegative(r.compositeMs, 'cloud timing compositeMs'),
    displayMs: finiteNonNegative(r.displayMs, 'cloud timing displayMs'),
    cloudPassesMs: finiteNonNegative(r.cloudPassesMs, 'cloud timing cloudPassesMs'),
    atmoViewMs,
    atmoCompositeMs,
    atmoTransMs,
    atmoBloomMs,
    atmospherePassesMs,
  };
}

function readCounters(raw: unknown): CloudDiagnosticCounterSample {
  const r = asRecord(raw, 'CloudDiagnosticCounterSample');
  return {
    frameSerial: nonNegInt(r.frameSerial, 'cloud counter frameSerial'),
    width: nonNegInt(r.width, 'cloud counter width'),
    height: nonNegInt(r.height, 'cloud counter height'),
    totalPixels: finiteNonNegative(r.totalPixels, 'cloud counter totalPixels'),
    shellHitPixels: finiteNonNegative(r.shellHitPixels, 'cloud counter shellHitPixels'),
    partialClippedPixels: finiteNonNegative(r.partialClippedPixels, 'cloud counter partialClippedPixels'),
    nonZeroCloudPixels: finiteNonNegative(r.nonZeroCloudPixels, 'cloud counter nonZeroCloudPixels'),
    earlyExitPixels: finiteNonNegative(r.earlyExitPixels, 'cloud counter earlyExitPixels'),
    budgetExhaustedPixels: finiteNonNegative(r.budgetExhaustedPixels, 'cloud counter budgetExhaustedPixels'),
    maxSteps: finiteNonNegative(r.maxSteps, 'cloud counter maxSteps'),
    densityCalls: finiteNonNegative(r.densityCalls, 'cloud counter densityCalls'),
    radianceCalls: finiteNonNegative(r.radianceCalls, 'cloud counter radianceCalls'),
    nonZeroDensitySamples: finiteNonNegative(r.nonZeroDensitySamples, 'cloud counter nonZeroDensitySamples'),
    emptySkipMetres: finiteNonNegative(r.emptySkipMetres, 'cloud counter emptySkipMetres'),
    remainingTransSum: finiteNonNegative(r.remainingTransSum, 'cloud counter remainingTransSum'),
    queue0Tiles: nonNegInt(r.queue0Tiles, 'cloud counter queue0Tiles'),
    queue1Tiles: nonNegInt(r.queue1Tiles, 'cloud counter queue1Tiles'),
    queue2Tiles: nonNegInt(r.queue2Tiles, 'cloud counter queue2Tiles'),
  };
}

/** Validate a structured-cloned `CloudGpuDiagnostics` snapshot across the Worker boundary. */
export function readCloudGpuDiagnostics(raw: unknown): CloudGpuDiagnostics {
  const r = asRecord(raw, 'CloudGpuDiagnostics');
  if (typeof r.timestampsSupported !== 'boolean' || typeof r.cloudsEnabled !== 'boolean' || typeof r.hasHorizon !== 'boolean') {
    throw new TypeError('Invalid CloudGpuDiagnostics boolean fields');
  }
  for (const k of ['adapterVendor', 'adapterArchitecture', 'adapterDescription', 'aaMode', 'hdrPipeline'] as const) {
    if (typeof r[k] !== 'string') {
      throw new TypeError(`Invalid CloudGpuDiagnostics.${k}`);
    }
  }
  if (!Array.isArray(r.samples)) {
    throw new TypeError('Invalid CloudGpuDiagnostics.samples');
  }
  return {
    timestampsSupported: r.timestampsSupported,
    adapterVendor: r.adapterVendor as string,
    adapterArchitecture: r.adapterArchitecture as string,
    adapterDescription: r.adapterDescription as string,
    internalWidth: nonNegInt(r.internalWidth, 'internalWidth'),
    internalHeight: nonNegInt(r.internalHeight, 'internalHeight'),
    outputWidth: nonNegInt(r.outputWidth, 'outputWidth'),
    outputHeight: nonNegInt(r.outputHeight, 'outputHeight'),
    cloudsEnabled: r.cloudsEnabled,
    aaMode: r.aaMode as string,
    hdrPipeline: r.hdrPipeline as string,
    hasHorizon: r.hasHorizon,
    latest: r.latest === undefined ? undefined : readTiming(r.latest),
    samples: r.samples.map(readTiming),
    counters: r.counters === undefined ? undefined : readCounters(r.counters),
  };
}
