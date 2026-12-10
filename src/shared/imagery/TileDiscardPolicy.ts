import { captureResourceFields } from '../data/ResourceRequest.js';

/** Receiver-local policy; readyPromise replaces frame polling of the original isReady flag. The bitmap remains engine-owned. */
export interface TileDiscardPolicy {
  readonly readyPromise?: Promise<void>;
  shouldDiscardImage(image: ImageBitmap): boolean;
  /** Optional source-owned cleanup; implementations must not throw. */
  destroy?(): void;
}
/** Clone-safe source option. The module factory executes in Scene Worker; no callback crosses the main/resource protocols. */
export interface TileDiscardPolicyModule {
  readonly url: string;
  readonly exportName?: string;
  readonly options?: unknown;
}
/** Metadata captured at the module creation boundary before its first asynchronous import. */
export interface PreparedTileDiscardPolicyModule {
  readonly url: string;
  readonly exportName: string;
  readonly options: unknown;
}
const fields = new Set(['url', 'exportName', 'options']);

/** Capture a new policy module descriptor without retaining mutable caller options.
 * @param value Module URL, optional exportName=createTileDiscardPolicy and cloneable factory options.
 * @returns Detached prepared metadata; functions/Promises belong to the receiver-local factory result.
 * @throws TypeError/DataCloneError for malformed, executable or unsupported descriptor data.
 */
export function readTileDiscardPolicyModule(value: unknown): PreparedTileDiscardPolicyModule {
  const raw = captureResourceFields(value, fields, 'tile discard policy module');
  const name = raw.exportName ?? 'createTileDiscardPolicy';
  if (typeof raw.url !== 'string' || raw.url.length === 0 || typeof name !== 'string' || name.length === 0) {
    throw new TypeError('Tile discard policy module requires a URL and nonempty export name.');
  }
  return { url: raw.url, exportName: name, options: structuredClone(raw.options) };
}
