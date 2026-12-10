import code from './sceneDepthReconstruction.wgsl';

/** Original reconstruction body with immutable source metadata. Consumers compose/register final stages through the existing ShaderSource/Compiler once during preparation. */
export const sceneDepthReconstructionLibrary = Object.freeze({
  id: 'mapzeta/sceneDepth/reconstruction',
  revision: 1,
  dependencies: Object.freeze([] as string[]),
  code: code.trim(),
});
