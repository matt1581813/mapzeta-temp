/**
 * Resource-Worker generator for volumetric cloud procedural CPU lookup tables
 * (512^2 4-channel synoptic weather map and 64^2 Void-and-Cluster blue noise).
 */

import {
  buildCloudBlueNoise64,
  buildCloudWeatherMap,
  CLOUD_BLUE_NOISE_SIZE,
  CLOUD_WEATHER_SIZE,
  type CloudAssetsRequest,
  type CloudAssetsResult,
} from '../../shared/volume/CloudNoise.js';

export class CloudAssetsLoader {
  execute(request: CloudAssetsRequest, signal: AbortSignal): CloudAssetsResult {
    if (signal.aborted) {
      throw new DOMException('Cloud assets generation was aborted.', 'AbortError');
    }
    const weatherMap = request.includeWeatherMap ? buildCloudWeatherMap() : undefined;
    if (signal.aborted) {
      throw new DOMException('Cloud assets generation was aborted.', 'AbortError');
    }
    const blueNoise = request.includeBlueNoise ? buildCloudBlueNoise64() : undefined;
    if (signal.aborted) {
      throw new DOMException('Cloud assets generation was aborted.', 'AbortError');
    }
    return Object.freeze({
      ...(weatherMap === undefined ? {} : { weatherMap }),
      weatherMapSize: CLOUD_WEATHER_SIZE,
      ...(blueNoise === undefined ? {} : { blueNoise }),
      blueNoiseSize: CLOUD_BLUE_NOISE_SIZE,
    });
  }
}
