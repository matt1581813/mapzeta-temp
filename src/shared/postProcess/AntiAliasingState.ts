import { captureResourceFields } from '../data/ResourceRequest.js';
import { AntiAliasingConfiguration } from './AntiAliasingConfiguration.js';
import type { AntiAliasingSnapshot } from './AntiAliasingConfiguration.js';

/** Requested controls stay distinct from the last accepted real Scene frame during preparation and failures. */
export interface AntiAliasingState {
  readonly revision: number;
  readonly requested: AntiAliasingSnapshot;
  readonly status: 'disabled' | 'preparing' | 'ready' | 'failed';
  readonly activeRevision: number | undefined;
  readonly active: AntiAliasingSnapshot | undefined;
  readonly error: string | undefined;
}
const fields = new Set(['revision', 'requested', 'status', 'activeRevision', 'active', 'error']);
/** Admit one asynchronous low-rate Worker publication at the main-thread boundary.
 * @param value Unknown cloned revision,requested/active controls,status and optional failure.
 * @returns Independent immutable configuration snapshots;no native resource is exposed.
 * @throws TypeError for impossible revision/status/error metadata or the original configuration admission error.
 */
export function readAntiAliasingState(value: unknown): AntiAliasingState {
  const raw = captureResourceFields(value, fields, 'AA state');
  if (
    typeof raw.revision !== 'number' ||
    !Number.isSafeInteger(raw.revision) ||
    raw.revision < 0 ||
    !['disabled', 'preparing', 'ready', 'failed'].includes(raw.status as string) ||
    (raw.error !== undefined && typeof raw.error !== 'string')
  ) {
    throw new TypeError('Invalid AA state.');
  }
  if (
    raw.activeRevision !== undefined &&
    (typeof raw.activeRevision !== 'number' ||
      !Number.isSafeInteger(raw.activeRevision) ||
      raw.activeRevision < 0 ||
      raw.activeRevision > raw.revision ||
      raw.active === undefined)
  ) {
    throw new TypeError('Invalid AA active revision.');
  }
  return {
    revision: raw.revision,
    requested: AntiAliasingConfiguration.normalize(raw.requested),
    status: raw.status as AntiAliasingState['status'],
    activeRevision: raw.activeRevision as number | undefined,
    active: raw.active === undefined ? undefined : AntiAliasingConfiguration.normalize(raw.active),
    error: raw.error as string | undefined,
  };
}
