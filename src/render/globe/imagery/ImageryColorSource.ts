import type { ImageryArraySource } from './ImageryTextureArrayPool.js';

/** Actual derived sRGB/native-or-reprojected source plus one explicit retained owner. */
export interface PreparedImageryColorSource {
  readonly source: ImageryArraySource;
  release(): void;
}
/** Source-loader boundary for real linear filtering/mipmap pixels; no frame callback,main-thread RPC or renderer substitute. */
export interface ImageryColorSourceProvider {
  prepareLinear(source: ImageryArraySource, signal?: AbortSignal): Promise<PreparedImageryColorSource>;
  /** Complete raw mip/reprojection chains that the loader deferred because only linear colors may read them.
   * @returns Undefined when nothing is pending.
   */
  prepareRaw(sources: readonly ImageryArraySource[]): Promise<void> | undefined;
}
