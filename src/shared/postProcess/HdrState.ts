import { captureResourceFields } from '../data/ResourceRequest.js';
import { HdrConfiguration } from './HdrConfiguration.js';
import type { HdrConfigurationSnapshot } from './HdrTypes.js';

/** Received configuration is distinct from an actual accepted Scene submission, including while a replacement prepares or fails. */
export interface HdrState {
  readonly revision: number;
  readonly requested: HdrConfigurationSnapshot;
  readonly status: 'disabled' | 'preparing' | 'ready' | 'failed';
  readonly activeRevision: number | undefined;
  readonly active: HdrConfigurationSnapshot | undefined;
  readonly error: string | undefined;
}
const fields = new Set(['revision', 'requested', 'status', 'activeRevision', 'active', 'error']);
/** Decode one low-rate authoritative HDR state at the main-thread message ingress.
 * @param value Unknown cloned requested/active configuration, revisions, status and optional failure text.
 * @returns Independent admitted config snapshots; an absent active frame stays absent.
 * @throws TypeError/RangeError for invalid metadata, configuration or impossible publication revision.
 */
export function readHdrState(value: unknown): HdrState {
  const raw = captureResourceFields(value, fields, 'HDR state');
  if (
    typeof raw.revision !== 'number' ||
    !Number.isSafeInteger(raw.revision) ||
    raw.revision < 0 ||
    !['disabled', 'preparing', 'ready', 'failed'].includes(raw.status as string) ||
    (raw.error !== undefined && typeof raw.error !== 'string')
  ) {
    throw new TypeError('Invalid HDR state.');
  }
  if (
    raw.activeRevision !== undefined &&
    (typeof raw.activeRevision !== 'number' ||
      !Number.isSafeInteger(raw.activeRevision) ||
      raw.activeRevision < 0 ||
      raw.activeRevision > raw.revision ||
      raw.active === undefined)
  ) {
    throw new TypeError('Invalid HDR active revision.');
  }
  return {
    revision: raw.revision,
    requested: HdrConfiguration.normalize(raw.requested),
    status: raw.status as HdrState['status'],
    activeRevision: raw.activeRevision as number | undefined,
    active: raw.active === undefined ? undefined : HdrConfiguration.normalize(raw.active),
    error: raw.error as string | undefined,
  };
}
