// Internal UE5.7.4 manual SDR display. Copyright Epic Games, Inc. All Rights Reserved.
// Subject to the Unreal Engine EULA; no automatic exposure/HDR10/GI is implied.
import type { WebGPUBackend } from '../../../../gpu/WebGPUBackend.js';
import type { SceneColorSnapshot } from '../../../../gpu/SceneColorTarget.js';
import { UnrealSdrLutPass } from './UnrealSdrLutPass.js';
import { UnrealSdrOutputPass } from './UnrealSdrOutputPass.js';
import type { UnrealSdrSettingsSnapshot, UnrealSdrParameters } from './UnrealSdrSettings.js';
import { blueNoiseFrameStep, createBlueNoiseTexture } from '../../dither/BlueNoiseDither.js';
import type { TemporalDisplayInput } from '../../../temporalReconstruction/TemporalDisplayResolve.js';

/** One bounded real LUT plus its native display reader. The Scene record owns input interpretation and frame submission. */
export class UnrealSdrDisplayConsumer {
  private readonly _lut: UnrealSdrLutPass;
  private _output: UnrealSdrOutputPass | undefined;
  private _alternateOutput: UnrealSdrOutputPass | undefined;
  private readonly _flashOutputs: UnrealSdrOutputPass[] = [];
  private _work: Promise<void> | undefined;
  private _closed = false;
  /** Both readers and repeated outputs share one offset; only an accepted frame advances it. */
  private _dither: GPUTexture | undefined;
  private _ditherOffset = 0;
  private _settings: UnrealSdrSettingsSnapshot;
  private _multiplier: number;
  private _committed: UnrealSdrParameters | undefined;
  private _encoded: UnrealSdrParameters | undefined;
  /**
   * @param backend Sole actual Scene GPU owner.
   * @param source Borrowed premultiplied HDR storage.
   * @param settings Already derived UE Film/LUT and exposure.
   * @param storageCompensation Jointly admitted reciprocal input storage/pre-exposure, default1 for unscaled radiance.
   * @param signal Owning async preparation cancellation.
   * @param _alternateSource Opposite prebound history color for the second immutable role.
   * @param _temporal Both complete resolve roles,when Scene chooses one temporal/display MRT instead of separate passes.
   * @throws No admission error: the receiving configuration owner validates the joint multiplier before publishing either setting.
   */
  constructor(
    private readonly _backend: WebGPUBackend,
    private readonly _source: Pick<SceneColorSnapshot, 'view'>,
    settings: UnrealSdrSettingsSnapshot,
    storageCompensation = 1,
    private readonly _signal?: AbortSignal,
    private readonly _alternateSource?: Pick<SceneColorSnapshot, 'view'>,
    private readonly _temporal?: readonly [TemporalDisplayInput, TemporalDisplayInput],
    private readonly _emission?: GPUTextureView
  ) {
    this._settings = settings;
    this._multiplier = settings.globalExposure * storageCompensation;
    this._lut = new UnrealSdrLutPass(_backend, _signal);
  }
  /**
   * @returns Shared complete preparation for the native LUT and its output reader.
   * @throws Actual cancellation/native failure after partial cleanup.
   */
  prepare(): Promise<void> {
    if (this._closed) {
      throw new Error('UE display owner is destroyed.');
    }
    this._work ??= this._prepare().catch((error) => {
      this.destroy();
      throw error;
    });
    return this._work;
  }
  /** Adopt numerical controls at an actual configuration boundary, without native allocation.
   * @param settings Complete immutable parameter/exposure result from the actual configuration owner.
   * @param storageCompensation Reciprocal input storage/pre-exposure; default1 for raw scene radiance.
   * @returns No value; exposure changes preserve the LUT parameter identity and committed content.
   * @throws No validation error: the receiving configuration owner has already admitted the joint multiplier before publishing either setting.
   */
  configure(settings: UnrealSdrSettingsSnapshot, storageCompensation = 1): void {
    this._settings = settings;
    this._multiplier = settings.globalExposure * storageCompensation;
  }
  /** Encode changed LUT content before its display reader in the same original frame.
   * @param encoder Existing sole Scene encoder.
   * @param output Actual new presentation/output view; never retained by this consumer.
   * @param alternate Select the second prebound temporal input;both readers share this one original LUT.
   * @returns No value; stable frames encode only output, without LUT generation/upload/validation or independent submit.
   * @throws Actual native/unprepared error; caller must settle the original frame with endFrame.
   */
  encode(
    encoder: GPUCommandEncoder,
    output: GPURenderPassColorAttachment['view'],
    alternate = false,
    lightning = false,
    timestampWrites?: GPURenderPassTimestampWrites
  ): void {
    const parameters = this._settings.parameters;
    // Within A/B/A, the last LUT encoded in this transaction outranks last
    // frame's committed identity. A skipped third A would otherwise sample B.
    if ((this._encoded ?? this._committed) !== parameters) {
      this._lut.encode(encoder, parameters);
      this._encoded = parameters;
    }
    // Codex,2026-11-07: A/B/A and capture outputs belong to the same frame.
    // Keep their dither identical; endFrame advances only after actual submit.
    (lightning
      ? this._flashOutputs[Number(alternate)]!
      : alternate
        ? this._alternateOutput!
        : this._output!
    ).encode(encoder, output, this._multiplier, this._ditherOffset, timestampWrites);
  }
  /**
   * @param submitted Actual original Backend accepted serial change, including after-submit observer failures.
   * @returns No value; discarded LUT commands never become reusable content.
   */
  endFrame(submitted: boolean): void {
    if (submitted) {
      if (this._encoded !== undefined) {
        this._committed = this._encoded;
      }
      let offset = this._ditherOffset + blueNoiseFrameStep;
      if (offset >= 1) {
        offset -= 1;
      }
      this._ditherOffset = offset;
    }
    this._encoded = undefined;
  }
  /**
   * @returns No value; retire display readers before their LUT parent, including native results completing after earlier cancellation.
   */
  destroy(): void {
    this._closed = true;
    for (const reader of this._flashOutputs) {
      reader.destroy();
    }
    this._alternateOutput?.destroy();
    this._output?.destroy();
    this._lut.destroy();
    if (this._dither !== undefined && !this._backend.destroyed) {
      this._backend.releaseTextureResource(this._dither);
    }
    this._dither = undefined;
    this._committed = undefined;
    this._encoded = undefined;
  }
  /**
   * @private Prepare owned native dependencies in order; no frame/submit or extra Scene GPU owner is introduced.
   */
  private async _prepare(): Promise<void> {
    await this._lut.prepare();
    if (this._closed) {
      throw new Error('UE display preparation was cancelled.');
    }
    this._dither = createBlueNoiseTexture(this._backend);
    const dither = this._backend.createTextureView(this._dither);
    if (this._emission) {
      for (const [role, source] of [this._source, this._alternateSource].entries()) {
        if (!source) {
          continue;
        }
        const reader = new UnrealSdrOutputPass(
          this._backend,
          source,
          this._lut.snapshot!,
          dither,
          this._signal,
          this._temporal?.[role],
          this._emission
        );
        this._flashOutputs.push(reader);
        await reader.prepare();
      }
    }
    this._output = new UnrealSdrOutputPass(
      this._backend,
      this._source,
      this._lut.snapshot!,
      dither,
      this._signal,
      this._temporal?.[0]
    );
    await this._output.prepare();
    if (this._closed) {
      throw new Error('UE display preparation was cancelled.');
    }
    if (this._alternateSource !== undefined) {
      this._alternateOutput = new UnrealSdrOutputPass(
        this._backend,
        this._alternateSource,
        this._lut.snapshot!,
        dither,
        this._signal,
        this._temporal?.[1]
      );
      await this._alternateOutput.prepare();
      if (this._closed) {
        throw new Error('UE display preparation was cancelled.');
      }
    }
  }
}
