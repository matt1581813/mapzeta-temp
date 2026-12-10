import { WeatherComputePass } from './WeatherComputePass.js';
import field from './shaders/weatherField.wgsl';
import density from './shaders/weatherDensityContext.wgsl';
export const weatherDensityShader = field + '\n' + density;
export class WeatherDensityContextPass extends WeatherComputePass {
  dispatchColumns(encoder: GPUCommandEncoder, dims: readonly [number, number, number]): void {
    this.dispatch(encoder, dims[0] / 8, dims[1] / 8, 1);
  }
}
