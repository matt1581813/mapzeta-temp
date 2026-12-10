import {
  weatherVolumeByteLength,
  weatherVolumeHeaderBytes,
  weatherVolumeMetadata,
  weatherVolumeSize,
  weatherVolumeStyles,
} from '../../shared/weather/WeatherVolume.js';

/** Admit the external file before inflation. Transfer the header and bounded RGBA payload together. */
export async function decodeWeatherVolume(buffer: ArrayBuffer): Promise<ArrayBuffer> {
  if (buffer.byteLength <= weatherVolumeHeaderBytes) {
    throw new TypeError('Truncated MZWV header or payload.');
  }
  const view = new DataView(buffer);
  if (
    view.getUint32(0) !== 0x4d5a5756 ||
    view.getUint16(4, true) !== 1 ||
    view.getUint16(6, true) !== weatherVolumeHeaderBytes ||
    view.getUint32(44, true) !== 1 ||
    view.getUint32(48, true) !== weatherVolumeByteLength ||
    weatherVolumeSize.some((size, axis) => view.getUint16(8 + 2 * axis, true) !== size)
  ) {
    throw new TypeError('Unsupported MZWV version, dimensions, flags or payload length.');
  }
  const meta = weatherVolumeMetadata(buffer);
  if (
    !Object.values(meta).every(Number.isFinite) ||
    meta.style >= weatherVolumeStyles.length ||
    meta.floor < 0 ||
    meta.ceiling <= meta.floor ||
    meta.extent <= 0 ||
    meta.sdfMin !== 0 ||
    meta.sdfMax <= 0
  ) {
    throw new TypeError('Invalid MZWV physical metadata.');
  }
  const out = new Uint8Array(weatherVolumeHeaderBytes + weatherVolumeByteLength);
  out.set(new Uint8Array(buffer, 0, weatherVolumeHeaderBytes));
  const stream = new Blob([new Uint8Array(buffer, weatherVolumeHeaderBytes)])
    .stream()
    .pipeThrough(new DecompressionStream('gzip'));
  const reader = stream.getReader();
  let offset = weatherVolumeHeaderBytes;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) {
        break;
      }
      if (chunk.value.length > out.length - offset) {
        await reader.cancel();
        throw new RangeError('Oversized MZWV payload.');
      }
      out.set(chunk.value, offset);
      offset += chunk.value.length;
    }
  } finally {
    reader.releaseLock();
  }
  if (offset !== out.length) {
    throw new RangeError('Truncated MZWV payload.');
  }
  return out.buffer;
}
