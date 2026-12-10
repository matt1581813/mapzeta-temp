import type { AstronomyJsonLoader } from '@cesium/core';
import type { ResourceClient } from './ResourceClient.js';

/** Scene-side IO capability; actual fetching,admission,cancellation and publication stay in the existing ResourceClient. */
export class ResourceAstronomyJsonLoader implements AstronomyJsonLoader {
  /**
   * @param client Actual Scene-owned direct Resource Worker connection; this adapter does not own or close it.
   */
  constructor(private readonly _client: ResourceClient) {}
  /** Load one table/chunk through the existing bounded JSON request path.
   * @param url Actual EOP/XYS URL resolved at ResourceClient's receiving boundary.
   * @param signal Dataset/request cancellation; no additional polling,queue or frame notification is installed.
   * @returns The genuine ResourceClient result; the core data owner admits the table after delivery.
   * @throws Actual request/capacity/cancellation/transport failure.
   */
  loadJson(url: string, signal?: AbortSignal): Promise<unknown> {
    return this._client.fetch({ url, responseType: 'json', signal }).promise;
  }
}
