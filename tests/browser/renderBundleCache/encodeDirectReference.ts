// Generated test-only reference;regenerate with tools/prepareRenderBundleReference.mjs.
// Native encoding body copied byte-for-byte from frozen pre-cache Backend SHA c30f8f1c11bf312ecc79214a80e8bde0b6115f3411f82f62f7d82a5ddccf79ab.
import type { SceneFrameInputs } from '../../../src/render/pipeline/contracts/FrameView.js';
import type { TemporalGeometry } from '../../../src/render/features/temporalReconstruction/TemporalGeometry.js';
export interface DirectReferenceContext {
  readonly _pass: GPURenderPassDescriptor;
  readonly _temporalGeometry: TemporalGeometry | undefined;
  readonly _frameInputs: { depthEncoded: boolean };
}
/** Encode the frozen direct baseline on the actual candidate's borrowed draws/bindings.
 * @this DirectReferenceContext Only independent diagnostic attachments differ;no second device or scene is created.
 * @param encoder Actual current Scene encoder.
 * @param inputs Actual same-frame Scene loans.
 * @returns No value;no upload,finish,submit,history advance or frame driver.
 * @throws The original native encoding/binding error.
 */
export function encodeDirectReference(
  this: DirectReferenceContext,
  encoder: GPUCommandEncoder,
  inputs: SceneFrameInputs
): void {
  const pass = encoder.beginRenderPass(this._pass);
  const temporal = this._temporalGeometry !== undefined;
  for (const draw of inputs.draws) {
    pass.setPipeline(temporal ? draw.temporal!.pipeline : draw.pipeline);
    draw.bindings.setBindGroups(pass, temporal ? draw.temporal!.binding.command : undefined);
    pass.setVertexBuffer(0, draw.positions);
    if (draw.coordinates !== undefined) {
      pass.setVertexBuffer(1, draw.coordinates);
    }
    if (draw.normals !== undefined) {
      pass.setVertexBuffer(2, draw.normals);
    }
    pass.setIndexBuffer(draw.indices, draw.indexFormat);
    pass.drawIndexed(draw.indexCount);
  }
  pass.end();
  this._frameInputs.depthEncoded = inputs.depth !== undefined;
}
