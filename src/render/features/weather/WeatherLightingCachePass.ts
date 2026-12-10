import { WeatherComputePass } from './WeatherComputePass.js';
import field from './shaders/weatherField.wgsl';
import sampling from './shaders/weatherContextSampling.wgsl';
import features from './shaders/solarFeatures.wgsl';
import student from './shaders/solarStudent.wgsl';
import lighting from './shaders/weatherLightingCache.wgsl';
export const solarStudentShader = [sampling, features, student].join('\n');
export const weatherLightingShader = [field, solarStudentShader, lighting].join('\n');
/** Move the cursor only for submitted work. Repeated invalidations refresh a rolling full sweep without starving the high slices. */
export class WeatherCacheSchedule {
  densityDirty = true;
  firstSlice = 0;
  slicesRemaining = 0;
  private _encodedDensity = false;
  private _encodedSlices = 0;
  constructor(
    readonly depth: number,
    readonly slicesPerFrame: number
  ) {
    this.invalidate(true);
  }
  invalidate(density: boolean): void {
    this.densityDirty ||= density;
    this.slicesRemaining = this.slicesPerFrame === 0 ? 0 : this.depth;
  }
  /** A fractional cursor denotes the second bank of Y rows in the current depth plane. */
  nextSlices(transitioning: boolean): number {
    const budget = transitioning || !Number.isInteger(this.firstSlice) ? 0.5 : this.slicesPerFrame;
    return Math.min(budget, this.slicesRemaining, this.depth - this.firstSlice);
  }
  encoded(density: boolean, lighting: boolean, slices = this.slicesPerFrame): void {
    this._encodedDensity = density;
    this._encodedSlices = lighting ? slices : 0;
  }
  settle(accepted: boolean): void {
    if (accepted && this._encodedDensity) {
      this.densityDirty = false;
    }
    if (accepted && this._encodedSlices > 0) {
      this.firstSlice = (this.firstSlice + this._encodedSlices) % this.depth;
      this.slicesRemaining -= this._encodedSlices;
    }
    this._encodedDensity = false;
    this._encodedSlices = 0;
  }
}
export class WeatherLightingCachePass extends WeatherComputePass {
  dispatchSlices(encoder: GPUCommandEncoder, dims: readonly [number, number, number], slices: number): void {
    this.dispatch(encoder, dims[0] / 8, (dims[1] / 8) * Math.min(1, slices), Math.ceil(slices));
  }
}
