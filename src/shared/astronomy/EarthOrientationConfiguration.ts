import type { EarthOrientationCoverage } from '@cesium/core';
import { captureResourceFields } from '../data/ResourceRequest.js';

/** Scene reference-frame choice; these are data inputs,never functions or a main-thread math RPC. */
export interface EarthOrientationOptions {
  /** Defaultapproximate preserves the accepted natural-body TEME/pseudo-fixed display. icrf requests original IAU2006 XYS/ICRF calculations. */
  readonly mode?: 'approximate' | 'icrf';
  /** Optional observed EOP JSON URL. Omission explicitly selects Cesium's zero-EOP model. */
  readonly eopUrl?: string | undefined;
  /** Original official-dataset chunk template. Main supplies the deployed asset URL by default; direct Worker callers supply it explicitly. */
  readonly xysFileUrlTemplate?: string | undefined;
  /** Defaulttrue matches Cesium; updates only this Scene realm after complete real EOP admission. */
  readonly addNewLeapSeconds?: boolean;
}
export interface EarthOrientationConfiguration {
  readonly mode: 'approximate' | 'icrf';
  readonly eopUrl: string | undefined;
  readonly xysFileUrlTemplate: string | undefined;
  readonly addNewLeapSeconds: boolean;
}
/** ready means actual CPU data/transform availability,not monitor presentation or satellite propagation. */
export interface EarthOrientationSnapshot {
  readonly revision: number;
  readonly requested: EarthOrientationConfiguration;
  readonly activeRevision: number | undefined;
  readonly status: 'approximate' | 'preparing' | 'ready' | 'unavailable' | 'failed';
  readonly quality: 'approximate' | 'zero-eop' | 'observed-eop' | 'eop-out-of-range' | 'xys-out-of-range';
  readonly referenceFrame: 'teme-pseudo-fixed' | 'icrf-fixed';
  readonly eopCoverage: EarthOrientationCoverage | undefined;
  readonly error: string | undefined;
}
const fields = new Set(['mode', 'eopUrl', 'xysFileUrlTemplate', 'addNewLeapSeconds']);

/** Admit a complete immutable reference-frame configuration at the actual public/Worker trust boundary.
 * @param input External mode,table URLs and realm-local leap policy; omitted fields restore defaults.
 * @param defaultXysTemplate Optional actual deployed template supplied by the main module at configuration time.
 * @returns Captured primitive fields; approximate requests never retain unused precision URLs.
 * @throws TypeError for unsupported fields/modes,invalid URL values or an icrf request without a deployment address.
 */
export function readEarthOrientationConfiguration(
  input: unknown,
  defaultXysTemplate?: string
): EarthOrientationConfiguration {
  const raw = captureResourceFields(input, fields, 'earthOrientation');
  const mode = raw.mode === undefined ? 'approximate' : raw.mode;
  const addNewLeapSeconds = raw.addNewLeapSeconds === undefined ? true : raw.addNewLeapSeconds;
  if (mode !== 'approximate' && mode !== 'icrf') {
    throw new TypeError('earthOrientation.mode must be approximate or icrf.');
  }
  if (typeof addNewLeapSeconds !== 'boolean') {
    throw new TypeError('earthOrientation.addNewLeapSeconds must be boolean.');
  }
  const eopUrl = raw.eopUrl;
  const xysFileUrlTemplate =
    raw.xysFileUrlTemplate === undefined
      ? mode === 'icrf'
        ? defaultXysTemplate
        : undefined
      : raw.xysFileUrlTemplate;
  if (eopUrl !== undefined && (typeof eopUrl !== 'string' || eopUrl.length === 0)) {
    throw new TypeError('earthOrientation.eopUrl must be a nonempty URL string.');
  }
  if (
    xysFileUrlTemplate !== undefined &&
    (typeof xysFileUrlTemplate !== 'string' || xysFileUrlTemplate.length === 0)
  ) {
    throw new TypeError('earthOrientation.xysFileUrlTemplate must be a nonempty URL string.');
  }
  if (mode === 'approximate' && (eopUrl !== undefined || xysFileUrlTemplate !== undefined)) {
    throw new TypeError('Precision URLs require icrf mode.');
  }
  if (mode === 'icrf' && xysFileUrlTemplate === undefined) {
    throw new TypeError('icrf mode requires the actual XYS xysFileUrlTemplate.');
  }
  return Object.freeze({ mode, eopUrl, xysFileUrlTemplate, addNewLeapSeconds });
}

/** Admit actual low-rate Worker reference-frame state at the main transport boundary.
 * @param value Unknown plain state containing revision,requested configuration,reference/coverage labels and optional failure.
 * @returns Captured requested primitives and the validated numerical/state fields.
 * @throws TypeError for malformed external state; no checks enter rendering or mathematical interpolation.
 */
export function readEarthOrientationSnapshot(value: unknown): EarthOrientationSnapshot {
  const raw = captureResourceFields(
    value,
    new Set([
      'revision',
      'requested',
      'activeRevision',
      'status',
      'quality',
      'referenceFrame',
      'eopCoverage',
      'error',
    ]),
    'earthOrientation state'
  );
  if (
    typeof raw.revision !== 'number' ||
    !Number.isSafeInteger(raw.revision) ||
    raw.revision < 0 ||
    (raw.activeRevision !== undefined &&
      (typeof raw.activeRevision !== 'number' ||
        !Number.isSafeInteger(raw.activeRevision) ||
        raw.activeRevision < 0 ||
        raw.activeRevision > raw.revision))
  ) {
    throw new TypeError('Invalid earthOrientation revision.');
  }
  if (
    !['approximate', 'preparing', 'ready', 'unavailable', 'failed'].includes(raw.status as string) ||
    !['approximate', 'zero-eop', 'observed-eop', 'eop-out-of-range', 'xys-out-of-range'].includes(
      raw.quality as string
    ) ||
    (raw.referenceFrame !== 'teme-pseudo-fixed' && raw.referenceFrame !== 'icrf-fixed')
  ) {
    throw new TypeError('Invalid earthOrientation state.');
  }
  if (
    (raw.eopCoverage !== undefined &&
      !['none', 'before', 'inside', 'after'].includes(raw.eopCoverage as string)) ||
    (raw.error !== undefined && typeof raw.error !== 'string')
  ) {
    throw new TypeError('Invalid earthOrientation coverage/error.');
  }
  return {
    ...(value as EarthOrientationSnapshot),
    requested: readEarthOrientationConfiguration(raw.requested),
  };
}
