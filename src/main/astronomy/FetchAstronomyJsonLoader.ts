import type { AstronomyJsonLoader } from '@cesium/core';
import { ResourceRequestError } from '../../shared/data/ResourceRequest.js';

/** Main-thread JSON transport for core astronomy data; the calculation package retains no browser IO implementation. */
export class FetchAstronomyJsonLoader implements AstronomyJsonLoader {
  /** Fetch the caller's actual EOP/XYS URL using native abortable IO.
   * @param url Resource URL,relative to this execution environment or absolute as admitted by native fetch.
   * @param signal Optional cancellation owned by this dataset/request.
   * @returns Parsed external JSON as unknown; the calculation owner validates its actual table format once.
   * @throws Native network/abort/JSON error or ResourceRequestError with the actual HTTP status.
   */
  async loadJson(url: string, signal?: AbortSignal): Promise<unknown> {
    const response = await fetch(url, signal === undefined ? undefined : { signal });
    if (!response.ok) {
      throw new ResourceRequestError(response.status);
    }
    return response.json() as Promise<unknown>;
  }
}
