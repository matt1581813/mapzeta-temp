/** Packed root transport catalog v1. All offsets in the numeric tables are unsigned 32-bit words. */
export const nativeRootCatalogMagic = 0x54435a4d;
export const nativeRootCatalogVersion = 2;
export const nativeRootCatalogHeaderWords = 8;
export const nativeRootCatalogResourceWords = 3;
export const nativeRootCatalogPageWords = 6;
export const nativeRootCatalogBlockWords = 7;
export const nativeRootCatalogShaBytes = 64;
export const nativeRootCatalogMaxBytes = 16 * 1024 * 1024;
export const noCatalogBlock = 0xffffffff;
