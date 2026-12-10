// Request/feedback staging adapted from accepted SceneWorkerAntiAliasingBinding (Cesium,Apache-2.0).
import { AntiAliasingConfiguration } from '../shared/postProcess/AntiAliasingConfiguration.js';
import type {
  AntiAliasingOptions,
  AntiAliasingSnapshot,
} from '../shared/postProcess/AntiAliasingConfiguration.js';
import type { AntiAliasingState } from '../shared/postProcess/AntiAliasingState.js';
import type { SceneOperation, SceneSnapshot } from '../shared/protocol/SceneProtocol.js';

/** Existing bounded main-to-Scene transport,not a new Worker/RPC or frame queue. */
export interface AntiAliasingHost {
  requireLive(): void;
  request(
    operation: Extract<SceneOperation, { type: 'configureAntiAliasing' | 'resetAntiAliasingHistory' }>
  ): Promise<Pick<SceneSnapshot, 'antiAliasing'>>;
}

/** Main request mirror;actual jitter,history,GPU preparation and adoption remain entirely in the Scene Worker. */
export class AntiAliasingBinding {
  private readonly _configuration = new AntiAliasingConfiguration();
  private _state: AntiAliasingState;
  private _remote: AntiAliasingState | undefined;
  private _sequence = 0;
  /**
   * @param _host Existing Scene control transport.
   * @param initial Decoded initialization receipt;use its real revision,including non-default Off.
   */
  constructor(
    private readonly _host: AntiAliasingHost,
    initial?: AntiAliasingState
  ) {
    if (initial !== undefined) {
      this._configuration.adopt(initial.requested);
      this._remote = Object.freeze(initial);
    }
    this._state =
      this._remote ??
      Object.freeze({
        revision: 0,
        requested: this._configuration.getSnapshot(),
        status: 'disabled',
        activeRevision: undefined,
        active: undefined,
        error: undefined,
      });
  }
  /** Stable immutable current request;no clone,validation or remote query. */
  get configuration(): AntiAliasingSnapshot {
    return this._configuration.getSnapshot();
  }
  /** Last received native status or a newer locally staged request;only explicit config/feedback boundaries replace this object. */
  get state(): AntiAliasingState {
    return this._state;
  }
  /** Patch the current request before awaiting its receipt,so consecutive caller edits preserve issue order.
   * @param patch Public supported controls;omitted values retain current request settings.
   * @returns This command's actual Worker receipt;a newer queued request remains independently pending in state.
   * @throws Configuration/profile,transport or Worker admission error without changing the last accepted render.
   */
  async update(patch: AntiAliasingOptions): Promise<AntiAliasingState> {
    this._host.requireLive();
    const previous = this._configuration.getSnapshot();
    const next = AntiAliasingConfiguration.normalize(patch, previous);
    const changed = !AntiAliasingConfiguration.equals(next, previous);
    if (!changed && this._state.status !== 'failed') {
      return this._state;
    }
    // Native clone/queue admission happens before local publication. Both errors and old receipts are correlated to this explicit control request,never to render frames.
    const pending = this._host.request({ type: 'configureAntiAliasing', configuration: next });
    const sequence = ++this._sequence;
    const before = this._state;
    this._configuration.adopt(next);
    this._state = Object.freeze({
      revision: before.revision + Number(changed),
      requested: this._configuration.getSnapshot(),
      status: 'preparing',
      activeRevision: before.activeRevision,
      active: before.active,
      error: undefined,
    });
    try {
      const received = (await pending).antiAliasing!;
      this._remember(received);
      if (sequence === this._sequence) {
        this._configuration.adopt(received.requested);
        this._state = Object.freeze(received);
      } else {
        this.applyFeedback(received);
      }
      return received;
    } catch (error) {
      if (sequence === this._sequence) {
        const actual = this._remote ?? before;
        this._configuration.adopt(actual.requested);
        this._state = Object.freeze(actual);
      }
      throw error;
    }
  }
  /**
   * @param value Already decoded low-rate native state.
   * @returns Whether this publication applies to the current request;older results still provide an authoritative rollback base.
   */
  applyFeedback(value: AntiAliasingState): boolean {
    this._remember(value);
    if (value.revision < this._state.revision) {
      return false;
    }
    this._configuration.adopt(value.requested);
    this._state = Object.freeze(value);
    return true;
  }
  /**
   * @returns Completion after an explicit camera-cut reset receipt;no GPU completion or frame is awaited.
   * @throws Actual lifetime/transport/Worker error.
   */
  async resetHistory(): Promise<void> {
    this._host.requireLive();
    const received = await this._host.request({ type: 'resetAntiAliasingHistory' });
    if (received.antiAliasing !== undefined) {
      this.applyFeedback(received.antiAliasing);
    }
  }
  /**
   * @private An earlier valid request can finish while a newer one is pending;retain that actual receipt if the newer command is rejected.
   */
  private _remember(value: AntiAliasingState): void {
    if (this._remote === undefined || value.revision >= this._remote.revision) {
      this._remote = Object.freeze(value);
    }
  }
}
