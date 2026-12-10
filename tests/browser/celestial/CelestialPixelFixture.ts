import { Cartesian3, Ellipsoid, Matrix3, Matrix4, PerspectiveFrustum } from '@cesium/core';
import type { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import type { ResourceClient } from '../../../src/render/resources/ResourceClient.js';
import { ViewDepthState } from '../../../src/render/scene/ViewDepthState.js';
import { CelestialBodyResources } from '../../../src/render/features/environment/celestial/CelestialBodyResources.js';
import type {
  PreparedCelestialView,
  CelestialTarget,
} from '../../../src/render/features/environment/celestial/CelestialBodyResources.js';
import { SolarViewState } from '../../../src/render/features/environment/celestial/SolarViewState.js';
import type { SolarViewValues } from '../../../src/render/features/environment/celestial/SolarViewState.js';
import { LunarViewState } from '../../../src/render/features/environment/celestial/LunarViewState.js';
import { LunarTexture } from '../../../src/render/features/environment/celestial/LunarTexture.js';

interface Command {
  readonly view: PreparedCelestialView;
  readonly target: CelestialTarget;
  readonly color: GPUTexture;
  readonly colorView: GPUTextureView;
  readonly depthView: GPUTextureView;
  readonly initial: GPURenderPassDescriptor;
  readonly readback: GPUBuffer;
  readonly stride: number;
}
export interface SolarPixelInput {
  readonly values: SolarViewValues;
  readonly depth: number;
}

/** Original native component fixture: explicit analytic view inputs and actual texture/shader/resource owners, with no alternate product draw implementation. */
export class CelestialPixelFixture {
  private readonly _textures: GPUTexture[] = [];
  private readonly _buffers: GPUBuffer[] = [];
  private readonly _commands: Command[] = [];
  private _body: CelestialBodyResources | undefined;
  private _lunar: LunarTexture | undefined;
  private _half = false;
  /**
   * @private Borrow the sole Scene Backend; only controlled targets/readbacks belong to this fixture.
   */
  private constructor(private readonly _backend: WebGPUBackend) {}
  /** Prepare all four original controlled solar masks and the true one-AU view.
   * @param backend Actual Scene owner.
   * @param inputs Frozen independent original mask inputs, without expected pixels.
   * @param physical Include original physical-radius/real-view workload.
   * @returns Prepared fixture for the next original Scene encoder.
   * @throws Error for native preparation failure; partial acquisitions are released.
   */
  static async solar(
    backend: WebGPUBackend,
    inputs: readonly SolarPixelInput[],
    physical = true
  ): Promise<CelestialPixelFixture> {
    const fixture = new CelestialPixelFixture(backend);
    try {
      fixture._body = new CelestialBodyResources(backend, { kind: 'sun', format: 'rgba8unorm' });
      const work = fixture._body.prepare();
      if (work !== fixture._body.prepare()) {
        throw new Error('Celestial preparation did not retain Promise identity.');
      }
      await work;
      for (const input of inputs) {
        fixture._add(input.values, input.depth);
      }
      if (physical) {
        const numeric = new SolarViewState();
        const position = new Cartesian3(0, 0, 2 * 6378137);
        const view = new ViewDepthState().prepare({
          frustum: new PerspectiveFrustum({ fov: Math.PI / 180, aspectRatio: 1, near: 1, far: 1e12 }),
          viewMatrix: Matrix4.fromCamera({ position, direction: Cartesian3.UNIT_X, up: Cartesian3.UNIT_Y }),
          viewport: { x: 0, y: 0, width: 64, height: 64 },
        });
        const snapshot = numeric.capture(
          view,
          { sunPositionWC: new Cartesian3(149597870700, 0, position.z) },
          Ellipsoid.WGS84,
          65536 / numeric.maximumLuminance
        );
        fixture._add(snapshot.values, 0);
        numeric.destroy();
      }
      return fixture;
    } catch (error) {
      fixture.destroy();
      throw error;
    }
  }
  /** Prepare real lunar texture and all seven original full/new/Earth/foreground/parallax views.
   * @param backend Same Scene GPU owner.
   * @param resources Actual Resource Worker client, pumped by the ordinary pipeline.
   * @param url Exact frozen original lunar texture URL.
   * @returns Prepared native lunar fixture with distinct same-frame parameter addresses.
   * @throws Error for actual image/native failure; partial owners are retired.
   */
  static async lunar(
    backend: WebGPUBackend,
    resources: ResourceClient,
    url: string
  ): Promise<CelestialPixelFixture> {
    const fixture = new CelestialPixelFixture(backend);
    try {
      fixture._half = true;
      fixture._lunar = new LunarTexture(backend, resources, url);
      await fixture._lunar.prepare();
      fixture._body = new CelestialBodyResources(backend, {
        kind: 'moon',
        format: 'rgba16float',
        texture: { view: fixture._lunar.view, sampler: fixture._lunar.sampler },
      });
      await fixture._body.prepare();
      const numeric = new LunarViewState();
      const depth = new ViewDepthState().prepare({
        frustum: new PerspectiveFrustum({ fov: Math.PI / 180, aspectRatio: 1, near: 1, far: 1e12 }),
        viewMatrix: Matrix4.IDENTITY,
        viewport: { x: 0, y: 0, width: 64, height: 64 },
      });
      const celestial = {
        moonPositionWC: new Cartesian3(0, 0, -384400000),
        sunPositionWC: new Cartesian3(0, 0, 149597870700),
        moonFixedToWorld: Matrix3.IDENTITY,
      };
      const scale = 65536 / numeric.maximumLuminance;
      const a = numeric.capture(depth, celestial, undefined, scale);
      celestial.sunPositionWC.z = -149597870700;
      const b = numeric.capture(depth, celestial, undefined, scale);
      celestial.sunPositionWC.z = 149597870700;
      const c = numeric.capture(depth, celestial, undefined, scale);
      const shifted = numeric.capture(
        { ...depth, viewMatrix: Matrix4.fromTranslation(new Cartesian3(-1000000, 0, 0)) },
        celestial,
        undefined,
        scale
      );
      const blocked = numeric.capture(
        { ...depth, viewMatrix: Matrix4.fromTranslation(new Cartesian3(0, 0, -2 * 6378137)) },
        celestial,
        Ellipsoid.WGS84,
        scale
      );
      for (const [index, values] of [a, b, c, blocked, a, shifted, c].entries()) {
        fixture._add(values, index === 4 ? 1 : 0);
      }
      numeric.destroy();
      return fixture;
    } catch (error) {
      fixture.destroy();
      throw error;
    }
  }
  /**
   * @returns The actual body uniform layout used by this native program, not a copied metadata stand-in.
   */
  get uniformLayout() {
    return this._body!.uniformLayout;
  }
  /** Encode original target poisoning/depth cases and actual body draws/copies in the original Scene transaction.
   * @param encoder Existing actual frame encoder.
   * @param retireBeforeSubmit Exercise encoder-safe page/texture retirement after encoding, before original submit.
   * @returns No value; no finish, submit or GPU-idle wait is introduced.
   */
  encode(encoder: GPUCommandEncoder, retireBeforeSubmit = true): void {
    for (const command of this._commands) {
      const clear = encoder.beginRenderPass(command.initial);
      clear.end();
      this._body!.encode(encoder, command.target, command.view);
      encoder.copyTextureToBuffer(
        { texture: command.color },
        { buffer: command.readback, bytesPerRow: command.stride },
        { width: 64, height: 64 }
      );
    }
    if (retireBeforeSubmit) {
      this._body!.destroy();
      this._lunar?.destroy();
    }
  }
  /** Read actual output bytes/IEEE half words only after the original submission.
   * @returns One full64×64 RGBA image per original case.
   * @throws Error for actual map failure, with mapped storage always closed.
   */
  async read(): Promise<number[][]> {
    const pixels: number[][] = [];
    for (const command of this._commands) {
      await command.readback.mapAsync(GPUMapMode.READ);
      try {
        pixels.push(
          Array.from(
            this._half
              ? new Uint16Array(command.readback.getMappedRange())
              : new Uint8Array(command.readback.getMappedRange())
          )
        );
      } finally {
        command.readback.unmap();
      }
    }
    return pixels;
  }
  /**
   * @returns No value; retire only actual fixture-owned/native parents, with idempotent body/texture cleanup.
   */
  destroy(): void {
    this._body?.destroy();
    this._body = undefined;
    this._lunar?.destroy();
    this._lunar = undefined;
    for (const texture of this._textures) {
      this._backend.releaseTextureResource(texture);
    }
    for (const buffer of this._buffers) {
      this._backend.releaseBufferResource(buffer);
    }
    this._textures.length = 0;
    this._buffers.length = 0;
    this._commands.length = 0;
  }
  /**
   * @private Freeze distinct original control views/attachments before frame execution; normal body encoding does no target or view creation.
   */
  private _add(values: Parameters<CelestialBodyResources['prepareView']>[0], depthClear: number): void {
    const format = this._half ? 'rgba16float' : 'rgba8unorm';
    const stride = this._half ? 512 : 256;
    const color = this._backend.createTextureResource({
      size: [64, 64],
      format,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
    });
    this._textures.push(color);
    const colorView = this._backend.createTextureView(color);
    const depth = this._backend.createTextureResource({
      size: [64, 64],
      format: 'depth32float',
      usage: GPUTextureUsage.RENDER_ATTACHMENT,
    });
    this._textures.push(depth);
    const depthView = this._backend.createTextureView(depth);
    const readback = this._backend.createBufferResource({
      size: stride * 64,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    this._buffers.push(readback);
    const initial: GPURenderPassDescriptor = {
      colorAttachments: [
        {
          view: colorView,
          loadOp: 'clear',
          storeOp: 'store',
          clearValue: { r: 0.75, g: 0.25, b: 0.5, a: 0.5 },
        },
      ],
      depthStencilAttachment: {
        view: depthView,
        depthClearValue: depthClear,
        depthLoadOp: 'clear',
        depthStoreOp: 'store',
      },
    };
    this._commands.push({
      view: this._body!.prepareView(values),
      target: { colorView, depthView, clearBeforeDraw: true },
      color,
      colorView,
      depthView,
      initial,
      readback,
      stride,
    });
  }
}
