// Finite capacity rule adapted from Cesium GlobeSurfaceWebGPUProgram (Apache-2.0).
// Frozen original and independently executed reference: artifacts/migration/imageryMaterialCapacity/reference.

/** Preparation-time ABI shared by the material upload, binding and actual fragment program. */
export interface ImageryBatchLayout {
  readonly capacity: number;
  readonly rectangleOffset: number;
  readonly parameterOffset: number;
  readonly headerOffset: number;
  readonly byteLength: number;
}

const layouts = [
  _layout(2),
  _layout(4),
  _layout(8),
  _layout(16),
  _layout(32),
  _layout(64),
  _layout(128),
  _layout(256),
];

/** Select the finite ABI for an actual nonempty batch already limited to256 by its owner.
 * @param count Actual admitted ordered entries,1..256;single entries retain the same array contract at capacity2.
 * @returns One immutable shared layout;no configuration capture or allocation occurs on a hit.
 * @throws Never for the internal admitted batch domain.
 */
export function getImageryBatchLayout(count: number): ImageryBatchLayout {
  let index = 0;
  let capacity = 2;
  while (capacity < count) {
    capacity *= 2;
    index++;
  }
  return layouts[index]!;
}

/** Specialize only the original fixed array declarations and loop bound during native preparation.
 * @param code Original feature fragment template,including its three256-entry vec4 arrays and256u bound.
 * @param layout Same immutable ABI used by the actual material buffer.
 * @returns Shader with unchanged evaluation arithmetic,coverage,alpha and entry point.
 * @throws Never;these templates are internal checked-in sources,not external shader input.
 */
export function specializeImageryFragment(code: string, layout: ImageryBatchLayout): string {
  if (layout.capacity === 256) {
    return code;
  }
  return code
    .replaceAll('array<vec4f,256>', 'array<vec4f,' + layout.capacity + '>')
    .replace('256u);', layout.capacity + 'u);');
}

/**
 * @private Build one module-lifetime ABI;three vec4 arrays precede count and initial-color vec4s.
 * @param capacity One of the eight fixed power-of-two capacities.
 * @returns Immutable native-uniform byte offsets and complete block size.
 * @throws Never;all arguments are module constants.
 */
function _layout(capacity: number): ImageryBatchLayout {
  return Object.freeze({
    capacity,
    rectangleOffset: 16 * capacity,
    parameterOffset: 32 * capacity,
    headerOffset: 48 * capacity,
    byteLength: 48 * capacity + 32,
  });
}
