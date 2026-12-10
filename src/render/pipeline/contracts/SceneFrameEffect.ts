import type { SceneColorSnapshot } from '../../gpu/SceneColorTarget.js';
import type { SceneFrameInputs } from './FrameView.js';

/** A real local frame consumer, prepared at structural/configuration boundaries; it owns neither rAF nor submission. */
export interface SceneFrameEffect {
  /** Optional complete surface-color destination for this frame; undefined keeps the direct default path. */
  readonly surface: SceneColorSnapshot | undefined;
  /** Prepared local clear-color loan for a non-atmospheric surface. Omission preserves transparent coverage for atmospheric composition. */
  readonly surfaceClear?: GPUColorDict | undefined;
  /** Adopt complete source/attachment contracts before the Scene collects draw packets; no encoder or allocation is needed. */
  prepareFrame?(): void;
  /** Begin physical dependencies and same-frame preparation in the original active transaction. */
  beginFrame(encoder: GPUCommandEncoder, inputs: SceneFrameInputs): void;
  /** Consume actual surface color/depth and write the native canvas attachment with the same encoder;this output is never a sampled input. */
  encode(
    encoder: GPUCommandEncoder,
    inputs: SceneFrameInputs,
    presentation: GPURenderPassColorAttachment['view']
  ): void;
  /** Settle after the actual original submit/discard, including failure after native acceptance. */
  endFrame(): void;
}

/** Explicit developer inspection after normal display. Borrows the same encoder/view and never replaces the Scene effect or submits itself. */
export interface SceneFrameInspection {
  /** Encode prepared forward/MRT inspection to the native presentation attachment;all loans expire when this call returns. */
  encode(
    encoder: GPUCommandEncoder,
    inputs: SceneFrameInputs,
    presentation: GPURenderPassColorAttachment['view']
  ): void;
  /** Commit temporal state using actual native acceptance, including a later observer failure. */
  endFrame(submitted: boolean): void;
}
