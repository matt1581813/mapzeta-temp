// Original eight-phase Halton/clip translation from accepted Cesium temporal reconstruction (Apache-2.0).
// Frozen origin: MapZeta artifacts/migration/temporalJitter/reference/manifest.json.
import { Matrix4 } from '../../upstream/index.js';
type WritableMatrix4 = { -readonly [Key in keyof Matrix4]: Matrix4[Key] };

/**
 * @private Compute one preparation-time radical inverse; each division shrinks the nonnegative index to zero.
 */
function _halton(index: number, base: number): number {
  let fraction = 1;
  let value = 0;
  while (index > 0) {
    fraction /= base;
    value += fraction * (index % base);
    index = Math.floor(index / base);
  }
  return value;
}
const samples = new Float64Array(16);
for (let index = 0; index < 8; index++) {
  samples[index * 2] = _halton(index + 1, 2) - 0.5;
  samples[index * 2 + 1] = _halton(index + 1, 3) - 0.5;
}

/** Independent Float64 eight-phase projection calculation. Rendering/submit ownership is deliberately outside this math package. */
export class ProjectionJitter {
  readonly projection = new Matrix4();
  readonly inverseProjection = new Matrix4();
  readonly pixels = new Float64Array(2);
  readonly uv = new Float64Array(2);
  readonly width: number;
  readonly height: number;
  private _index = 0;
  private _revision = 0;
  /**
   * @param extent Positive integer physical pixel width/height for this fixed projection extent.
   * @throws RangeError for an invalid extent at this creation boundary.
   */
  constructor(extent: { readonly width: number; readonly height: number }) {
    const { width, height } = extent;
    if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1) {
      throw new RangeError('Projection jitter requires a positive integer pixel extent.');
    }
    this.width = width;
    this.height = height;
  }
  /** Current fixed phase in [0,7]; calculation alone does not advance it. */
  get index(): number {
    return this._index;
  }
  /** Preparation revision for mutable result consumers; not a frame or submit counter. */
  get revision(): number {
    return this._revision;
  }
  /** Apply the selected sample to retained private projection/inverse workspaces.
   * @param projection Already prepared base projection,never mutated.
   * @param inverseProjection Matching base inverse,never mutated.
   * @returns No value; pixels/uv/projection/inverseProjection keep their original identity and Float64 precision.
   * @throws No configuration/shape error; callers supply matrices from their admitted projection owner.
   */
  prepare(projection: Matrix4, inverseProjection: Matrix4): void {
    const phase = this._index * 2;
    this.pixels[0] = samples[phase]!;
    this.pixels[1] = samples[phase + 1]!;
    this.uv[0] = this.pixels[0]! / this.width;
    this.uv[1] = this.pixels[1]! / this.height;
    this.applyToClipMatrix(projection, this.projection);
    this.applyToInverseClipMatrix(inverseProjection, this.inverseProjection);
    this._revision++;
  }
  /** Left-multiply a clip-space matrix by the prepared XY offset,leaving Z/W and the caller's input unchanged.
   * @param source Prepared base projection or view-projection matrix.
   * @param result Caller-owned destination; may alias source.
   * @returns The same result object,without allocation or a public-Camera mutation.
   * @throws No validation error; source/result have the original Matrix4 numeric contract.
   */
  applyToClipMatrix(source: Matrix4, result: Matrix4): Matrix4 {
    const out = result as WritableMatrix4;
    const x = 2 * this.uv[0]!;
    const y = -2 * this.uv[1]!;
    for (let column = 0; column < 16; column += 4) {
      const w = source[column + 3]!;
      out[column] = source[column]! + x * w;
      out[column + 1] = source[column + 1]! + y * w;
      out[column + 2] = source[column + 2]!;
      out[column + 3] = w;
    }
    return result;
  }
  /** Right-multiply a matching inverse by inverse clip translation; no generic matrix inversion is required.
   * @param source Prepared inverse projection or inverse view-projection matrix.
   * @param result Caller-owned destination; may alias source.
   * @returns The same result object,without allocating or narrowing numeric values.
   * @throws No validation error; source/result have the original Matrix4 numeric contract.
   */
  applyToInverseClipMatrix(source: Matrix4, result: Matrix4): Matrix4 {
    const out = result as WritableMatrix4;
    const x = 2 * this.uv[0]!;
    const y = -2 * this.uv[1]!;
    for (let index = 0; index < 16; index++) {
      out[index] = source[index]!;
    }
    for (let row = 0; row < 4; row++) {
      out[12 + row] = source[12 + row]! - x * source[row]! - y * source[4 + row]!;
    }
    return result;
  }
  /**
   * @returns No value; the execution owner chooses when a successful operation advances to the next phase.
   */
  advance(): void {
    this._index = (this._index + 1) % 8;
  }
  /**
   * @returns No value; restart the fixed pattern after an explicit discontinuity.
   */
  reset(): void {
    this._index = 0;
  }
}
