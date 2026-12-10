import type {
  CloudCycloneConfiguration,
  CloudMotionConfiguration,
} from '../../../../shared/volume/Clouds.js';
import type { CloudShellBounds } from './CloudGlobalMapParameters.js';

export const MZCV_HEADER_BYTES = 64;
export const MZCV_VERSION = 1;
export const MZCV_FORMAT_RGBA8 = 0;
export const MZCV_COMPRESS_RAW = 0;
export const MZCV_COMPRESS_DEFLATE = 1;

/** Matches 18 vec4<f32> rows (meta + motion + 4 cyclones * 4 vec4) in cloudCycloneSampling.wgsl. */
export const CLOUD_CYCLONE_UNIFORM_BYTES = 288;
export const CLOUD_MAX_CYCLONES = 4;

/** Remove the cyclone volume path at compile time for materials without a volume.
 * Motion remains uniform-driven for both materials.
 */
export function enableCloudCycloneSampling(code: string): string {
  return code.replace(
    'const CLOUD_CYCLONE_VOLUME_ENABLED:bool=false;',
    'const CLOUD_CYCLONE_VOLUME_ENABLED:bool=true;'
  );
}

/** Decoded lossless RGBA8 3D spherical-shell cyclone volume payload ready for WebGPU 3D upload. */
export interface CloudCycloneVolumePayload {
  readonly data: Uint8Array;
  readonly width: number;
  readonly height: number;
  readonly depth: number;
  readonly sdfMinNorm: number;
  readonly sdfMaxNorm: number;
}

/** Decode a MapZeta Cloud Volume (.mzcv) binary buffer using native Web Streams deflate decompression.
 * @param buffer Raw .mzcv file bytes fetched via ResourceClient.
 * @returns Validated exact RGBA8 3D voxel payload and conservative SDF bounds.
 * @throws TypeError or RangeError if the container header, compression, or payload byte length is invalid.
 */
export async function decodeCloudCycloneVolume(buffer: ArrayBuffer): Promise<CloudCycloneVolumePayload> {
  if (!(buffer instanceof ArrayBuffer) || buffer.byteLength < MZCV_HEADER_BYTES) {
    throw new TypeError('Cloud cyclone volume (.mzcv) buffer is truncated or invalid.');
  }
  const view = new DataView(buffer);
  if (
    view.getUint8(0) !== 0x4d ||
    view.getUint8(1) !== 0x5a ||
    view.getUint8(2) !== 0x43 ||
    view.getUint8(3) !== 0x56
  ) {
    throw new TypeError('Cloud cyclone volume has invalid MZCV magic header.');
  }
  const version = view.getUint32(4, true);
  if (version !== MZCV_VERSION) {
    throw new RangeError(`Unsupported MZCV cloud volume version: ${version}.`);
  }
  const width = view.getUint32(8, true);
  const height = view.getUint32(12, true);
  const depth = view.getUint32(16, true);
  const pixelFormat = view.getUint32(20, true);
  const compression = view.getUint32(24, true);
  const sdfMinNorm = view.getFloat32(28, true);
  const sdfMaxNorm = view.getFloat32(32, true);
  const payloadLength = view.getUint32(36, true);

  if (
    width < 1 ||
    height < 1 ||
    depth < 1 ||
    width > 2048 ||
    height > 2048 ||
    depth > 2048 ||
    pixelFormat !== MZCV_FORMAT_RGBA8 ||
    !Number.isFinite(sdfMinNorm) ||
    !Number.isFinite(sdfMaxNorm) ||
    sdfMaxNorm <= sdfMinNorm
  ) {
    throw new RangeError('Cloud cyclone volume header contains unsupported dimensions, format or SDF range.');
  }
  if (MZCV_HEADER_BYTES + payloadLength > buffer.byteLength) {
    throw new RangeError('Cloud cyclone volume payload length exceeds buffer bounds.');
  }
  const compressed = new Uint8Array(buffer, MZCV_HEADER_BYTES, payloadLength);
  let data: Uint8Array;
  if (compression === MZCV_COMPRESS_RAW) {
    data = compressed.slice();
  } else if (compression === MZCV_COMPRESS_DEFLATE) {
    data = await _inflateZlib(compressed);
  } else {
    throw new RangeError(`Unsupported MZCV compression codec id: ${compression}.`);
  }
  const expectedBytes = width * height * depth * 4;
  if (data.byteLength !== expectedBytes) {
    throw new RangeError(
      `Cloud cyclone volume decoded to ${data.byteLength} bytes; expected ${expectedBytes}.`
    );
  }
  return { data, width, height, depth, sdfMinNorm, sdfMaxNorm };
}

/** Expand active vertical shell bounds when curved spherical-shell cyclones tower above the base deck. */
export function expandCloudShellForCyclones(
  shell: CloudShellBounds,
  cyclones: readonly CloudCycloneConfiguration[] | undefined
): CloudShellBounds {
  if (cyclones === undefined || cyclones.length === 0) {
    return shell;
  }
  let min = shell.minimumHeight;
  let max = shell.maximumHeight;
  for (const cyclone of cyclones) {
    if (cyclone.baseAltitudeMetres < min) {
      min = cyclone.baseAltitudeMetres;
    }
    if (cyclone.topAltitudeMetres > max) {
      max = cyclone.topAltitudeMetres;
    }
  }
  if (min === shell.minimumHeight && max === shell.maximumHeight) {
    return shell;
  }
  return Object.freeze({ minimumHeight: min, maximumHeight: max });
}

/** Pack up to 4 curved spherical-shell cyclones + subtle cloud motion advection into 288 uniform bytes.
 * @param cyclones Active validated cyclone placements (0..4).
 * @param motion Validated cloud drift/spin configuration.
 * @param elapsedSeconds Active motion elapsed time in seconds (0 when motion is disabled).
 * @param planetRadiusMetres Accepted mapped planet radius in metres.
 * @param sdfMinNorm Decoded .mzcv SDF lower bound in normalized radius units.
 * @param sdfMaxNorm Decoded .mzcv SDF upper bound in normalized radius units.
 * @param hasVolume True when a real .mzcv 3D cyclone texture is uploaded and bound.
 * @param target Optional reusable 72-float destination buffer to avoid per-frame allocations during animation.
 */
export function packCloudCycloneParameters(
  cyclones: readonly CloudCycloneConfiguration[] | undefined,
  motion: CloudMotionConfiguration | undefined,
  elapsedSeconds: number,
  planetRadiusMetres: number,
  sdfMinNorm: number,
  sdfMaxNorm: number,
  hasVolume: boolean,
  target: Float32Array<ArrayBuffer> = new Float32Array(CLOUD_CYCLONE_UNIFORM_BYTES / 4)
): Float32Array<ArrayBuffer> {
  target.fill(0);
  const activeCount = hasVolume && cyclones !== undefined ? Math.min(CLOUD_MAX_CYCLONES, cyclones.length) : 0;
  const t = motion?.enabled ? motion.timeOffsetSeconds + elapsedSeconds * motion.speed : 0;

  // Row 0: meta (count, sdfMinNorm, sdfMaxNorm, hasVolume)
  target[0] = activeCount;
  target[1] = sdfMinNorm;
  target[2] = sdfMaxNorm;
  target[3] = hasVolume ? 1 : 0;

  // Row 1: subtle global/detail motion drift (globalDriftTurns, hiAltDriftX, hiAltDriftY, detailDriftMetres)
  if (motion?.enabled) {
    target[4] = (motion.globalDriftDegreesPerSecond * t) / 360;
    target[5] = t * 0.0012 * motion.detailAdvectionSpeed;
    target[6] = t * 0.0005 * motion.detailAdvectionSpeed;
    target[7] = t * 18.0 * motion.detailAdvectionSpeed;
  }

  if (activeCount === 0 || cyclones === undefined) {
    return target;
  }
  const degToRad = Math.PI / 180;
  for (let i = 0; i < activeCount; i++) {
    const c = cyclones[i]!;
    const lon = c.longitudeDegrees * degToRad;
    const lat = c.latitudeDegrees * degToRad;
    const cosLat = Math.cos(lat);
    const sinLat = Math.sin(lat);
    const cosLon = Math.cos(lon);
    const sinLon = Math.sin(lon);

    // Outward unit normal on the mapped sphere
    const cx = cosLat * cosLon;
    const cy = cosLat * sinLon;
    const cz = sinLat;

    // Local geodetic East & North orthonormal tangent basis
    const ex = -sinLon;
    const ey = cosLon;
    const ez = 0;

    const nx = -sinLat * cosLon;
    const ny = -sinLat * sinLon;
    const nz = cosLat;

    const chirality = c.hemisphere === 'south' ? -1 : 1;
    const spinRate =
      c.spinDegreesPerSecond !== undefined
        ? c.spinDegreesPerSecond
        : motion?.enabled
          ? motion.cycloneSpinDegreesPerSecond
          : 0;
    const rotRad = (c.rotationDegrees + spinRate * t * chirality) * degToRad;
    const cosRot = Math.cos(rotRad);
    const sinRot = Math.sin(rotRad);

    // Rotate local tangent frame around center normal
    const rx = ex * cosRot + nx * sinRot;
    const ry = ey * cosRot + ny * sinRot;
    const rz = ez * cosRot + nz * sinRot;

    const ux = -ex * sinRot + nx * cosRot;
    const uy = -ey * sinRot + ny * cosRot;
    const uz = -ez * sinRot + nz * cosRot;

    const angularRadius = Math.min(Math.PI * 0.45, c.radiusMetres / Math.max(planetRadiusMetres, 1));
    const base = 8 + i * 16;

    // Row 0 of cyclone: center normal + cos(angularRadius)
    target[base] = cx;
    target[base + 1] = cy;
    target[base + 2] = cz;
    target[base + 3] = Math.cos(angularRadius);

    // Row 1 of cyclone: rotated East + 1 / angularRadius
    target[base + 4] = rx;
    target[base + 5] = ry;
    target[base + 6] = rz;
    target[base + 7] = 1 / Math.max(angularRadius, 1e-6);

    // Row 2 of cyclone: rotated North + chirality (+1 north CCW, -1 south CW)
    target[base + 8] = ux;
    target[base + 9] = uy;
    target[base + 10] = uz;
    target[base + 11] = chirality;

    // Row 3 of cyclone: baseAlt, topAlt, densityScale, eyeClearStrength
    target[base + 12] = c.baseAltitudeMetres;
    target[base + 13] = c.topAltitudeMetres;
    target[base + 14] = c.densityScale;
    target[base + 15] = c.eyeClearStrength;
  }
  return target;
}

/** @private Inflate RFC 1950 zlib stream using the standard browser/Worker/Node DecompressionStream API. */
async function _inflateZlib(compressed: Uint8Array): Promise<Uint8Array> {
  const stream = new DecompressionStream('deflate');
  const writer = stream.writable.getWriter();
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = stream.readable.getReader();
  const reading = (async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  })();
  const writing = (async () => {
    await writer.write(compressed as Uint8Array<ArrayBuffer>);
    await writer.close();
  })();
  await Promise.all([writing, reading]);
  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}
