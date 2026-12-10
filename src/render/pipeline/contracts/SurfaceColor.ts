/** Prepared surface color contract. Presentation uses native UNORM; hdr preserves Cesium nominal input, while unreal stores unit linear radiance. Both HDR contracts use RGBA16float. */
export type SurfaceColorFormat = 'presentation' | 'hdr' | 'unreal' | 'physical';
