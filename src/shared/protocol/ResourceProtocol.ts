import { readNativeStreamResult } from '../nanite/NativeStream.js';
import { readPreparedMzttTile } from '../nanite/MzttTile.js';
import { readNativeGeometryData } from '../nanite/NativeGeometry.js';
import { readNativeRootData } from '../nanite/NativeRoot.js';
import { captureResourceFields } from '../data/ResourceRequest.js';
import { readCacheNotification, readCacheNotice } from './CacheProtocol.js';
import type { CacheNotification, CacheNotice } from './CacheProtocol.js';
import { readRigidBodyCommand, readRigidBodyEvent } from './RigidBodyProtocol.js';
import type { RigidBodyCommand, RigidBodyEvent } from './RigidBodyProtocol.js';
import { readModelPreparationResult } from '../data/ModelPreparation.js';
import { readEllipsoidTileData } from '../data/EllipsoidTile.js';
import { readTerrainRgbMesh } from '../terrain/TerrainRgb.js';
import { readTerrainFillResult } from '../data/TerrainFillRequest.js';
import { readMeshoptGeometryResult } from '../data/MeshoptGeometry.js';
import { readMeshoptGpuGeometryData } from '../data/MeshoptGpuGeometry.js';
import { readWeatherExchangeEndpoint } from '../wind/WeatherExchangeProtocol.js';
import { readCloudAssetsResult } from '../volume/CloudNoise.js';
import { readDecodedTexturePayload } from '../textures/DecodedTexturePayload.js';
import { readIndexedJpegBatchResult } from '../textures/jpeg/jpegIndexer.js';
import { readMznStreamResult } from '../nanite/MznProtocol.js';

/** Version 25 adds shared Resource-Worker `MZWX v1` weather decoding (`weatherExchange`). */
export const RESOURCE_PROTOCOL_VERSION = 25;
/** Original RequestScheduler global default; per-server priorities/throttling remain a separate scheduling owner. */
export const DEFAULT_RESOURCE_MAXIMUM_IN_FLIGHT = 50;

/** Transfer a dedicated port from the main thread to Resource Worker. */
export interface ResourceInitialize {
  readonly type: 'initialize';
  readonly version: typeof RESOURCE_PROTOCOL_VERSION;
  readonly port: MessagePort;
  readonly maximumInFlight?: number;
}

/** A successful connection is not an asset-load or decode acceptance result. */
export interface ResourceReady {
  readonly type: 'ready';
  readonly version: typeof RESOURCE_PROTOCOL_VERSION;
  readonly maximumInFlight: number;
}

/**
 * Validate Resource Worker initialization at the receiving boundary.
 * @param value The unknown startup message.
 * @returns The admitted startup command with its transferred port.
 * @throws TypeError if the envelope or port is invalid.
 */
export function readResourceInitialize(value: unknown): ResourceInitialize {
  if (typeof value !== 'object' || value === null) {
    throw new TypeError('Invalid resource initialization');
  }
  const message = value as Record<string, unknown>;
  if (
    message.type !== 'initialize' ||
    message.version !== RESOURCE_PROTOCOL_VERSION ||
    !(message.port instanceof MessagePort)
  ) {
    throw new TypeError('Invalid resource initialization');
  }
  if (message.maximumInFlight !== undefined) {
    _positive(message.maximumInFlight, 'maximumInFlight');
  }
  return value as ResourceInitialize;
}

/**
 * Validate the one-time resource connection acknowledgement.
 * @param value Message from the direct resource port.
 * @returns A ready acknowledgement.
 * @throws TypeError for any unsupported message.
 */
export function readResourceReady(value: unknown): ResourceReady {
  if (typeof value !== 'object' || value === null) {
    throw new TypeError('Invalid resource acknowledgement');
  }
  const message = value as Record<string, unknown>;
  if (message.type !== 'ready' || message.version !== RESOURCE_PROTOCOL_VERSION) {
    throw new TypeError('Invalid resource acknowledgement');
  }
  _positive(message.maximumInFlight, 'maximumInFlight');
  return value as ResourceReady;
}

/** Only clone-safe operations cross the direct port; XML is text-decoded in the receiving Scene Worker. */
export type ResourceOperationKind =
  | 'fetch'
  | 'image'
  | 'cache'
  | 'model'
  | 'ellipsoid'
  | 'terrainFill'
  | 'terrainRgb'
  | 'nativeRoot'
  | 'nativeGeometry'
  | 'nativeStream'
  | 'mzttTile'
  | 'mzttFine'
  | 'meshoptGeometry'
  | 'meshoptGpuGeometry'
  | 'weatherExchange'
  | 'cloudAssets'
  | 'decodeTexture'
  | 'indexJpeg'
  | 'mzn';
export type ResourceCommand =
  | (CacheNotice & { readonly version: typeof RESOURCE_PROTOCOL_VERSION })
  | (RigidBodyCommand & { readonly version: typeof RESOURCE_PROTOCOL_VERSION })
  | {
      readonly type: 'request';
      readonly version: typeof RESOURCE_PROTOCOL_VERSION;
      readonly id: number;
      readonly operation: ResourceOperationKind;
      readonly options: unknown;
    }
  | { readonly type: 'cancel'; readonly version: typeof RESOURCE_PROTOCOL_VERSION; readonly id: number }
  | { readonly type: 'destroy'; readonly version: typeof RESOURCE_PROTOCOL_VERSION };
/** Clone-safe error facts; the receiving owner recreates the appropriate local Error. */
export interface ResourceFailure {
  readonly name: string;
  readonly message: string;
  readonly stack?: string;
  readonly statusCode?: number;
  readonly response?: unknown;
  readonly responseHeaders?: Readonly<Record<string, string>>;
}
/** A result is native work completion, distinct from its later Scene publication. Image results also carry `opaque`: whether the encoded header proves every decoded pixel has alpha 255 (false means unknown). */
export type ResourceReply =
  | ResourceReady
  | (CacheNotification & { readonly version: typeof RESOURCE_PROTOCOL_VERSION })
  | (RigidBodyEvent & { readonly version: typeof RESOURCE_PROTOCOL_VERSION })
  | {
      readonly type: 'result';
      readonly version: typeof RESOURCE_PROTOCOL_VERSION;
      readonly id: number;
      readonly operation: ResourceOperationKind;
      readonly success: true;
      readonly result: unknown;
      readonly opaque?: boolean;
    }
  | {
      readonly type: 'result';
      readonly version: typeof RESOURCE_PROTOCOL_VERSION;
      readonly id: number;
      readonly operation: ResourceOperationKind;
      readonly success: false;
      readonly error: ResourceFailure;
    }
  | {
      readonly type: 'progress';
      readonly version: typeof RESOURCE_PROTOCOL_VERSION;
      readonly id: number;
      readonly loadedBytes: number;
      readonly totalBytes: number;
    }
  | {
      readonly type: 'fault';
      readonly version: typeof RESOURCE_PROTOCOL_VERSION;
      readonly error: ResourceFailure;
    };
const commandFields = new Set([
  'type',
  'version',
  'id',
  'operation',
  'options',
  'notice',
  'cacheId',
  'requestId',
  'sourceId',
  'cancelled',
]);
const replyFields = new Set([
  'type',
  'version',
  'id',
  'operation',
  'success',
  'result',
  'opaque',
  'error',
  'maximumInFlight',
  'event',
  'cacheId',
  'requestId',
  'record',
  'sourceId',
  'loadedBytes',
  'totalBytes',
]);
const failureFields = new Set(['name', 'message', 'stack', 'statusCode', 'response', 'responseHeaders']);

/**
 * @param value Unknown direct-port command.
 * @returns Checked envelope; request options are admitted once by their actual execution owner.
 * @throws TypeError for unsupported wire versions/operations/IDs.
 */
export function readResourceCommand(value: unknown): ResourceCommand {
  if (
    typeof value === 'object' &&
    value !== null &&
    (value as Record<string, unknown>).type === 'rigidBodyCommand'
  ) {
    if ((value as Record<string, unknown>).version !== RESOURCE_PROTOCOL_VERSION) {
      throw new TypeError('Unsupported resource protocol version.');
    }
    return { ...readRigidBodyCommand(value), version: RESOURCE_PROTOCOL_VERSION };
  }
  const raw = captureResourceFields(value, commandFields, 'resource command');
  if (raw.version !== RESOURCE_PROTOCOL_VERSION) {
    throw new TypeError('Unsupported resource protocol version.');
  }
  if (raw.type === 'destroy') {
    return raw as unknown as ResourceCommand;
  }
  if (raw.type === 'cacheNotice') {
    return { ...readCacheNotice(raw), version: RESOURCE_PROTOCOL_VERSION };
  }
  if (raw.type !== 'request' && raw.type !== 'cancel') {
    throw new TypeError('Unsupported resource command.');
  }
  _positive(raw.id, 'resource request id');
  if (
    raw.type === 'request' &&
    raw.operation !== 'fetch' &&
    raw.operation !== 'image' &&
    raw.operation !== 'cache' &&
    raw.operation !== 'model' &&
    raw.operation !== 'ellipsoid' &&
    raw.operation !== 'terrainFill' &&
    raw.operation !== 'terrainRgb' &&
    raw.operation !== 'nativeRoot' &&
    raw.operation !== 'nativeGeometry' &&
    raw.operation !== 'nativeStream' &&
    raw.operation !== 'mzttTile' &&
    raw.operation !== 'mzttFine' &&
    raw.operation !== 'meshoptGeometry' &&
    raw.operation !== 'meshoptGpuGeometry' &&
    raw.operation !== 'weatherExchange' &&
    raw.operation !== 'cloudAssets' &&
    raw.operation !== 'decodeTexture' &&
    raw.operation !== 'indexJpeg' &&
    raw.operation !== 'mzn'
  ) {
    throw new TypeError('Unsupported resource operation.');
  }
  return raw as unknown as ResourceCommand;
}
/**
 * @param value Unknown Resource Worker result.
 * @returns Admitted envelope and error facts; native image identities are checked at this receiving boundary.
 * @throws TypeError for malformed result ownership/fields.
 */
export function readResourceReply(value: unknown): ResourceReply {
  if (
    typeof value === 'object' &&
    value !== null &&
    (value as Record<string, unknown>).type === 'rigidBodyEvent'
  ) {
    if ((value as Record<string, unknown>).version !== RESOURCE_PROTOCOL_VERSION) {
      throw new TypeError('Unsupported resource protocol version.');
    }
    return { ...readRigidBodyEvent(value), version: RESOURCE_PROTOCOL_VERSION };
  }
  const raw = captureResourceFields(value, replyFields, 'resource reply');
  if (raw.version !== RESOURCE_PROTOCOL_VERSION) {
    throw new TypeError('Unsupported resource protocol version.');
  }
  if (raw.type === 'ready') {
    _positive(raw.maximumInFlight, 'maximumInFlight');
    return {
      type: 'ready',
      version: RESOURCE_PROTOCOL_VERSION,
      maximumInFlight: raw.maximumInFlight as number,
    };
  }
  if (raw.type === 'cacheEvent') {
    return { ...readCacheNotification(raw), version: RESOURCE_PROTOCOL_VERSION };
  }
  if (raw.type === 'progress') {
    _positive(raw.id, 'resource progress id');
    if (
      typeof raw.loadedBytes !== 'number' ||
      !Number.isFinite(raw.loadedBytes) ||
      raw.loadedBytes < 0 ||
      typeof raw.totalBytes !== 'number' ||
      !Number.isFinite(raw.totalBytes) ||
      raw.totalBytes < 0
    ) {
      throw new TypeError('Invalid resource progress payload.');
    }
    return {
      type: 'progress',
      version: RESOURCE_PROTOCOL_VERSION,
      id: raw.id as number,
      loadedBytes: raw.loadedBytes,
      totalBytes: raw.totalBytes,
    };
  }
  if (raw.type === 'fault') {
    return { type: 'fault', version: RESOURCE_PROTOCOL_VERSION, error: _failure(raw.error) };
  }
  if (
    raw.type !== 'result' ||
    (raw.operation !== 'fetch' &&
      raw.operation !== 'image' &&
      raw.operation !== 'cache' &&
      raw.operation !== 'model' &&
      raw.operation !== 'ellipsoid' &&
      raw.operation !== 'terrainFill' &&
      raw.operation !== 'terrainRgb' &&
      raw.operation !== 'nativeRoot' &&
      raw.operation !== 'nativeGeometry' &&
      raw.operation !== 'nativeStream' &&
      raw.operation !== 'mzttTile' &&
      raw.operation !== 'mzttFine' &&
      raw.operation !== 'meshoptGeometry' &&
      raw.operation !== 'meshoptGpuGeometry' &&
      raw.operation !== 'weatherExchange' &&
      raw.operation !== 'cloudAssets' &&
      raw.operation !== 'decodeTexture' &&
      raw.operation !== 'indexJpeg' &&
      raw.operation !== 'mzn') ||
    typeof raw.success !== 'boolean'
  ) {
    throw new TypeError('Malformed resource result.');
  }
  _positive(raw.id, 'resource result id');
  if (raw.success) {
    if (raw.operation === 'image') {
      if (!(raw.result instanceof ImageBitmap)) {
        throw new TypeError('Image result must be a native ImageBitmap.');
      }
      if (typeof raw.opaque !== 'boolean') {
        throw new TypeError('Image result must state its header opacity proof.');
      }
      return {
        type: 'result',
        version: RESOURCE_PROTOCOL_VERSION,
        id: raw.id as number,
        operation: 'image',
        success: true,
        result: raw.result,
        opaque: raw.opaque,
      };
    }
    const result =
      raw.operation === 'mzttTile'
        ? readPreparedMzttTile(raw.result)
        : raw.operation === 'meshoptGpuGeometry'
          ? readMeshoptGpuGeometryData(raw.result)
          : raw.operation === 'meshoptGeometry'
            ? readMeshoptGeometryResult(raw.result)
            : raw.operation === 'nativeStream' || raw.operation === 'mzttFine'
              ? readNativeStreamResult(raw.result)
              : raw.operation === 'nativeGeometry'
                ? readNativeGeometryData(raw.result)
                : raw.operation === 'nativeRoot'
                  ? readNativeRootData(raw.result)
                  : raw.operation === 'terrainRgb'
                    ? readTerrainRgbMesh(raw.result)
                    : raw.operation === 'model'
                      ? readModelPreparationResult(raw.result)
                      : raw.operation === 'ellipsoid'
                        ? readEllipsoidTileData(raw.result)
                        : raw.operation === 'terrainFill'
                          ? readTerrainFillResult(raw.result)
                          : raw.operation === 'weatherExchange'
                            ? readWeatherExchangeEndpoint(raw.result)
                            : raw.operation === 'cloudAssets'
                              ? readCloudAssetsResult(raw.result)
                              : raw.operation === 'decodeTexture'
                                ? readDecodedTexturePayload(raw.result)
                                : raw.operation === 'indexJpeg'
                                  ? readIndexedJpegBatchResult(raw.result)
                                  : raw.operation === 'mzn'
                                    ? readMznStreamResult(raw.result)
                                    : raw.result;
    return {
      type: 'result',
      version: RESOURCE_PROTOCOL_VERSION,
      id: raw.id as number,
      operation: raw.operation,
      success: true,
      result,
    };
  }
  return {
    type: 'result',
    version: RESOURCE_PROTOCOL_VERSION,
    id: raw.id as number,
    operation: raw.operation,
    success: false,
    error: _failure(raw.error),
  };
}
/**
 * @private Receive error facts without invoking callbacks or inheriting a forged Error class.
 */
function _failure(value: unknown): ResourceFailure {
  const raw = captureResourceFields(value, failureFields, 'resource error');
  if (typeof raw.name !== 'string' || typeof raw.message !== 'string') {
    throw new TypeError('Resource error name/message must be strings.');
  }
  if (raw.stack !== undefined && typeof raw.stack !== 'string') {
    throw new TypeError('Resource error stack must be a string.');
  }
  if (
    raw.statusCode !== undefined &&
    (typeof raw.statusCode !== 'number' ||
      !Number.isInteger(raw.statusCode) ||
      raw.statusCode < 100 ||
      raw.statusCode > 599)
  ) {
    throw new TypeError('Invalid resource HTTP status.');
  }
  let responseHeaders: Readonly<Record<string, string>> | undefined;
  if (raw.responseHeaders !== undefined) {
    const headers = captureResourceFields(
      raw.responseHeaders,
      new Set(Object.getOwnPropertyNames(raw.responseHeaders)),
      'resource error headers'
    );
    for (const value of Object.values(headers)) {
      if (typeof value !== 'string') {
        throw new TypeError('Invalid resource response header.');
      }
    }
    responseHeaders = Object.freeze(headers as Record<string, string>);
  }
  return Object.freeze({
    ...raw,
    ...(responseHeaders === undefined ? {} : { responseHeaders }),
  }) as unknown as ResourceFailure;
}
/**
 * @private New connection/request IDs and budgets are checked only at message/configuration boundaries.
 */
function _positive(value: unknown, path: string): void {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new TypeError(`${path} must be a positive safe integer.`);
  }
}
