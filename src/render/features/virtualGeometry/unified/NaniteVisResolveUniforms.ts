import { Matrix4 } from '@cesium/core';
import { encodePositionHighLow } from '../../../gpu/coordinates/encodePositionHighLow.js';
import type { FrameView } from '../../../pipeline/contracts/FrameView.js';
import type { TemporalGeometry } from '../../temporalReconstruction/TemporalGeometry.js';
import type { NaniteSceneTable } from './NaniteSceneTable.js';
import type { NaniteTextureBank } from './textures/NaniteTextureBank.js';
import {
  NANITE_VIS_CLASSIFY_SLICE_BYTES,
  NANITE_VIS_RESOLVE_SLICE_BYTES,
  NANITE_VIS_RESOLVE_UNIFORM_STRIDE,
} from './NaniteVisPipelinesBuilder.js';

export interface NaniteVisResolveUniformWriteInput {
  readonly queue: GPUQueue;
  readonly buffer: GPUBuffer;
  readonly scene: NaniteSceneTable;
  readonly rasterView: FrameView;
  readonly temporal: TemporalGeometry | undefined;
  readonly textureBank: NaniteTextureBank | undefined;
  readonly hasPbrPipelines: boolean;
  readonly hasSvtPipelines: boolean;
  readonly hasNtcPipelines: boolean;
  readonly visWidth: number;
  readonly visHeight: number;
  readonly maxTilesPerBatch: number;
  readonly activeBatchCount: number;
  readonly colorScale: number;
  readonly cutRebuilt: boolean;
  readonly historyValid: boolean;
  readonly frameSerial: number;
  readonly debugVisMode: number;
  readonly debugWireframe: boolean;
}

export interface NaniteVisResolveFlags {
  readonly runPbr: boolean;
  readonly runSvt: boolean;
  readonly runNtc: boolean;
}

/**
 * Packs and uploads the 16B VisClassify uniform and per-batch-group 320B VisResolveFrame uniform
 * using persistent scratch views and High/Low camera encoding.
 */
export class NaniteVisResolveUniforms {
  private readonly _classifyWords = new Uint32Array(NANITE_VIS_CLASSIFY_SLICE_BYTES / 4);
  private readonly _visResolveBytes = new ArrayBuffer(NANITE_VIS_RESOLVE_SLICE_BYTES);
  private readonly _visResolveFloats = new Float32Array(this._visResolveBytes);
  private readonly _visResolveWords = new Uint32Array(this._visResolveBytes);
  private readonly _camHigh = [0, 0, 0, 0];
  private readonly _camLow = [0, 0, 0, 0];
  private readonly _invVpScratch = new Matrix4();

  writeClassifyUniform(
    queue: GPUQueue,
    buffer: GPUBuffer,
    width: number,
    height: number,
    maxTilesPerBatch: number,
    activeBatchCount: number
  ): void {
    const cw = this._classifyWords;
    cw[0] = width;
    cw[1] = height;
    cw[2] = maxTilesPerBatch;
    cw[3] = activeBatchCount;
    queue.writeBuffer(buffer, 0, cw);
  }

  writeResolveUniform(input: NaniteVisResolveUniformWriteInput): NaniteVisResolveFlags {
    const { scene, rasterView, temporal, textureBank } = input;
    const validPrev = temporal !== undefined && input.historyValid && temporal.history.valid;
    const prevView = validPrev
      ? temporal.history.previousRelativeViewProjection
      : rasterView.relativeViewProjection;
    scene.updatePreviousViewTransformAndUpload(prevView);

    const rf = this._visResolveFloats;
    const rw = this._visResolveWords;
    rf.set(rasterView.relativeViewProjection, 0);
    encodePositionHighLow(
      rasterView.positionWC.x,
      rasterView.positionWC.y,
      rasterView.positionWC.z,
      this._camHigh,
      this._camLow
    );
    rf[16] = this._camHigh[0]!;
    rf[17] = this._camHigh[1]!;
    rf[18] = this._camHigh[2]!;
    rf[19] = 0;
    rf[20] = this._camLow[0]!;
    rf[21] = this._camLow[1]!;
    rf[22] = this._camLow[2]!;
    rf[23] = 0;

    if (validPrev) {
      rf.set(temporal.history.previousRelativeViewProjection, 24);
      rf.set(temporal.history.previousCameraHigh, 40);
      rf.set(temporal.history.previousCameraLow, 44);
    } else {
      rf.set(rasterView.relativeViewProjection, 24);
      rf[40] = this._camHigh[0]!;
      rf[41] = this._camHigh[1]!;
      rf[42] = this._camHigh[2]!;
      rf[43] = 0;
      rf[44] = this._camLow[0]!;
      rf[45] = this._camLow[1]!;
      rf[46] = this._camLow[2]!;
      rf[47] = 0;
    }

    const ju = temporal !== undefined ? temporal.jitter.uv[0]! : 0;
    const jv = temporal !== undefined ? temporal.jitter.uv[1]! : 0;
    rf[48] = ju;
    rf[49] = jv;
    rf[50] = input.colorScale;
    rf[51] = validPrev ? (input.cutRebuilt ? 2 : 1) : 0;

    const runSvt =
      textureBank !== undefined &&
      textureBank.hasSvtMaterials &&
      textureBank.svtBank !== undefined &&
      input.hasSvtPipelines;
    const runNtc = textureBank !== undefined && textureBank.hasNtcSampleMaterials && input.hasNtcPipelines;
    const runPbr =
      textureBank !== undefined &&
      (textureBank.hasStandardPbrMaterials || (!runSvt && !runNtc && textureBank.hasMaterials)) &&
      input.hasPbrPipelines;

    rf[52] = 1 / input.visWidth;
    rf[53] = 1 / input.visHeight;
    rw[54] = input.frameSerial >>> 0;
    rw[55] =
      ((validPrev && temporal.history.stationary ? 1 : 0) |
        (runPbr ? 2 : 0) |
        (runSvt ? 4 : 0) |
        (runNtc ? 8 : 0) |
        ((input.debugVisMode & 7) << 8) |
        (input.debugWireframe ? 1 << 11 : 0)) >>>
      0;
    rw[57] = scene.transformStride;
    rw[58] = input.maxTilesPerBatch;
    rw[59] = (input.visWidth & 0xffff) | ((input.visHeight & 0xffff) << 16);

    try {
      Matrix4.inverse(rasterView.relativeViewProjection, this._invVpScratch);
      rf.set(this._invVpScratch, 60);
    } catch {
      rf.set(Matrix4.IDENTITY, 60);
    }
    const camLen = Math.hypot(rasterView.positionWC.x, rasterView.positionWC.y, rasterView.positionWC.z);
    if (camLen > 1e-3) {
      rf[76] = rasterView.positionWC.x / camLen;
      rf[77] = rasterView.positionWC.y / camLen;
      rf[78] = rasterView.positionWC.z / camLen;
      rf[79] = 0;
    } else {
      rf[76] = 0;
      rf[77] = 0;
      rf[78] = 1;
      rf[79] = 0;
    }

    for (let bg = 0; bg < input.activeBatchCount; bg++) {
      rw[56] = bg;
      input.queue.writeBuffer(input.buffer, bg * NANITE_VIS_RESOLVE_UNIFORM_STRIDE, this._visResolveBytes);
    }
    return { runPbr, runSvt, runNtc };
  }
}
