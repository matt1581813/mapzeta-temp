import type { WeatherGpuResources } from '../../weather/WeatherGpuResources.js';
import type { WebGPUBackend } from '../../../gpu/WebGPUBackend.js';
import type { BindGroupLayoutRecord } from '../../../gpu/shaders/BindGroupLayoutCache.js';
import type { BindGroupRecord } from '../../../gpu/shaders/BindGroupCache.js';
import type { CloudTextureSet } from './CloudTextureSet.js';
import type { CloudAtmosphereSampling } from './CloudAtmosphereInputs.js';

/** Native addresses owned for one Scene cloud instance;View/shadow readers
 * retire before these buffers and the external texture/atmosphere owners.
 */
export interface CloudPassResources {
  readonly planetOnly?: boolean | undefined;
  readonly weather?: WeatherGpuResources | undefined;
  readonly backend: WebGPUBackend;
  readonly textures: CloudTextureSet;
  readonly atmosphere: CloudAtmosphereSampling;
  readonly numbersLayout: BindGroupLayoutRecord;
  readonly normalNumbers: BindGroupRecord;
  readonly shadowNumbers: BindGroupRecord;
  readonly cloud: GPUBuffer;
  readonly radiance: GPUBuffer;
  readonly coordinates: GPUBuffer;
  readonly shadow: GPUBuffer;
  readonly regionalSeaLightingView: GPUTextureView;
  readonly isPlanetCloudActive: () => boolean;
  readonly isRegionalSeaViewActive: () => boolean;
  readonly check: (signal?: AbortSignal) => void;
}
/** An unspecified mode lets standalone callers prepare both fields for synchronous switching. */
export function shouldPreparePlanetParcel(resources: CloudPassResources): boolean {
  return (
    resources.planetOnly !== false &&
    Boolean(resources.textures.planetParcelView) &&
    !resources.weather
  );
}

/** Release this feature's native readers before their borrowed parents. */
export function releaseCloudBindings(backend: WebGPUBackend, groups: BindGroupRecord[]): void {
  for (const group of groups) {
    backend.bindGroups.release(group);
    if (backend.bindGroups.getReferenceCount(group.key) === 0) {
      backend.bindGroups.invalidate(group.key);
    }
  }
  groups.length = 0;
}
