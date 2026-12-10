/** Fixed X-fastest RGBA8 upload ABI. One resident texture occupies 12 MiB. */
export const weatherVolumeSize = [256, 256, 48] as const;
export const weatherVolumeHeaderBytes = 64;
export const weatherVolumeByteLength = 256 * 256 * 48 * 4;
export const weatherVolumeStyles = [
  'cumulus-sea',
  'cumulus-congestus',
  'stratocumulus-banks',
  'overcast',
  'rain',
  'storm',
] as const;

export function weatherVolumeMetadata(buffer: ArrayBuffer) {
  const v = new DataView(buffer);
  return {
    style: v.getUint16(14, true),
    floor: v.getFloat32(16, true),
    ceiling: v.getFloat32(20, true),
    extent: v.getFloat32(24, true),
    offsetX: v.getFloat32(28, true),
    offsetY: v.getFloat32(32, true),
    sdfMin: v.getFloat32(36, true),
    sdfMax: v.getFloat32(40, true),
  };
}
export type WeatherVolumeMetadata = ReturnType<typeof weatherVolumeMetadata>;
