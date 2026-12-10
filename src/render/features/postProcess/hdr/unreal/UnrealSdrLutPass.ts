// UE5.7.4-derived SDR LUT. Copyright Epic Games, Inc. All Rights Reserved.
// Internal project/team build; subject to the Unreal Engine EULA.
import { PostProcessColorPass } from '../../PostProcessColorPass.js';
import type { WebGPUBackend } from '../../../../gpu/WebGPUBackend.js';
import { unrealSdrParameterNames, unrealSdrUniforms } from './UnrealSdrSettings.js';
import type { UnrealSdrParameters, UnrealSdrParameterName } from './UnrealSdrSettings.js';
import library from './shaders/unrealSdr.wgsl';
import entry from './shaders/combineLut.wgsl';
const code = library + '\n' + entry;

/** Borrowed1024x32 packed32-cube LUT; the generating pass owns texture/view and retires them after its readers. */
export interface UnrealSdrLutSnapshot {
  readonly texture: GPUTexture;
  readonly view: GPUTextureView;
  readonly width: 1024;
  readonly height: 32;
  readonly format: 'rgb10a2unorm';
  readonly byteLength: 131072;
}

/** Native original CombineLUTs pass. Texture creation is preparation work; content generation occurs only for a changed actual LUT dependency. */
export class UnrealSdrLutPass extends PostProcessColorPass {
  private readonly _values: Record<UnrealSdrParameterName, number[]>;
  private _parameters: UnrealSdrParameters | undefined;
  private _texture: GPUTexture | undefined;
  private _view: GPUTextureView | undefined;
  private _snapshot: UnrealSdrLutSnapshot | undefined;
  private _work: Promise<void> | undefined;
  private _closed = false;
  /**
   * @param backend Sole Scene native GPU owner.
   * @param signal Owning preparation cancellation; no independent device or resource registry is created.
   */
  constructor(
    private readonly _owner: WebGPUBackend,
    signal?: AbortSignal
  ) {
    const values = {} as Record<UnrealSdrParameterName, number[]>;
    for (const name of unrealSdrParameterNames) {
      values[name] = [0, 0, 0, 0];
    }
    super(_owner, {
      shaderId: 'mapzeta/hdr/unreal/combineLut',
      label: 'Internal UE SDR CombineLUTs',
      code,
      colorFormat: 'rgb10a2unorm',
      uniforms: unrealSdrUniforms,
      values,
      sourceViews: [],
      signal,
    });
    this._values = values;
  }
  /**
   * @returns One shared native preparation, including LUT texture/view, program and432byte parameter storage.
   * @throws Owner/cancellation/native creation failure with partial resources retired.
   */
  override prepare(): Promise<void> {
    if (this._closed) {
      throw new Error('UE LUT owner is destroyed.');
    }
    this._work ??= this._prepareLut().catch((error) => {
      this.destroy();
      throw error;
    });
    return this._work;
  }
  /**
   * @returns Current borrowed LUT storage, available after preparation allocation and valid only while this owner lives.
   */
  get snapshot(): UnrealSdrLutSnapshot | undefined {
    return this._snapshot;
  }
  /** Generate the actual LUT in the caller's Scene encoder.
   * @param encoder Original current frame encoder, with ordinary submission/retirement ownership.
   * @param parameters Complete immutable432byte values prepared by UnrealSdrSettings.
   * @returns No value; changed same-frame values receive distinct uniform addresses from the existing page owner.
   * @throws Base unprepared/retired error or native encoding failure; output publication remains the caller's submit decision.
   */
  encode(encoder: GPUCommandEncoder, parameters: UnrealSdrParameters): void {
    const changed = this._parameters !== parameters;
    if (changed) {
      // A failed native pass can leave B staged while the last successful identity
      // was A. Invalidate before writing so a later A cannot reuse B's bytes.
      this._parameters = undefined;
      for (const name of unrealSdrParameterNames) {
        const source = parameters[name];
        const target = this._values[name];
        for (let index = 0; index < 4; index++) {
          target[index] = source[index]!;
        }
      }
    }
    this.encodePrepared(encoder, this._view!, changed);
    this._parameters = parameters;
  }
  /**
   * @returns No value; release native consumers/pages before the owned LUT texture, including a late prepare result after cancellation.
   */
  override destroy(): void {
    this._closed = true;
    super.destroy();
    const texture = this._texture;
    this._texture = undefined;
    this._view = undefined;
    this._snapshot = undefined;
    this._parameters = undefined;
    if (texture !== undefined && !this._owner.destroyed) {
      this._owner.releaseTextureResource(texture);
    }
  }
  /**
   * @private Prepare one fixed original RGB10A2 target before the shared native color-pass preparation.
   */
  private async _prepareLut(): Promise<void> {
    this._texture = this._owner.createTextureResource({
      label: 'Internal UE SDR packed32-cube LUT',
      size: [1024, 32],
      format: 'rgb10a2unorm',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
    });
    this._view = this._owner.createTextureView(this._texture);
    this._snapshot = Object.freeze({
      texture: this._texture,
      view: this._view,
      width: 1024,
      height: 32,
      format: 'rgb10a2unorm',
      byteLength: 131072,
    });
    await super.prepare();
  }
}
