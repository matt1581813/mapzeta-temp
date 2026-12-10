/** Maximum admitted resource reads across all Nanite assets in this loader. */
export interface AssetLoaderOptions {
  readonly readSlots?: number;
}
export interface AssetLoaderGroup {
  readonly id: number;
  readonly readSlots: number;
}
export const defaultAssetLoaderGroup: AssetLoaderGroup = { id: 0, readSlots: 8 };

export function readAssetLoaderSlots(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 16) {
    throw new RangeError('Asset loader readSlots must be an integer from 1 to 16.');
  }
  return value;
}
