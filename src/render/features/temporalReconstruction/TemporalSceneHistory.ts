import type { WebGPUBackend } from '../../gpu/WebGPUBackend.js';
import type { Camera } from '../../scene/Camera.js';
import type { PreparedSurfaceColor, SurfaceColorState } from '../../pipeline/SurfaceColorState.js';
import { TemporalGeometry } from './TemporalGeometry.js';
import { TemporalFrameState } from './TemporalFrameState.js';
import type { TemporalSurfaceRequirements } from './TemporalSignal.js';

/** Same-extent HDR records share physical history/pose/photometric continuity;each environment record owns one reference. */
export interface TemporalSceneHistoryEntry {
  readonly requirements: TemporalSurfaceRequirements;
  readonly geometry: TemporalGeometry;
  readonly state: TemporalFrameState;
  references: number;
}
/** Bounded actual current/candidate histories,prepared by the existing serialized environment/resize owner. */
export class TemporalSceneHistory {
  private readonly _entries = new Set<TemporalSceneHistoryEntry>();
  private _closed = false;
  /**
   * @param backend Sole Scene GPU owner.
   * @param camera Actual public Camera.
   * @param colors Existing current/late geometry preparation/adoption boundary.
   */
  constructor(
    private readonly _backend: WebGPUBackend,
    private readonly _camera: Camera,
    private readonly _colors: SurfaceColorState
  ) {}
  /**
   * @param width Actual current/unpublished physical width.
   * @param height Actual current/unpublished physical height.
   * @param requirements Actual TAA consumer's complete motion/surface/previous-pose requirement; partial allocation is not implemented.
   * @returns One owned reference to a complete fixed extent;profile/LUT changes reuse the same history.
   * @throws Actual allocation/native preparation or Scene retirement,after partial cleanup.
   */
  async acquire(
    width: number,
    height: number,
    requirements: TemporalSurfaceRequirements,
    color?: PreparedSurfaceColor
  ): Promise<TemporalSceneHistoryEntry> {
    if (this._closed) {
      throw new Error('Temporal Scene history is retired.');
    }
    for (const entry of this._entries) {
      if (entry.geometry.history.width === width && entry.geometry.history.height === height) {
        entry.references++;
        return entry;
      }
    }
    const geometry = await TemporalGeometry.create(this._backend, this._camera, { width, height });
    try {
      await this._colors.prepareTemporal(geometry, color);
      if (this._closed) {
        throw new Error('Temporal Scene history retired during native preparation.');
      }
      const entry = {
        requirements,
        geometry,
        state: new TemporalFrameState(geometry.history),
        references: 1,
      };
      this._entries.add(entry);
      return entry;
    } catch (error) {
      this._colors.releaseTemporal(geometry);
      geometry.destroy();
      throw error;
    }
  }
  /**
   * @param entry Complete matching extent,or undefined for actual Off.
   * @returns No value;publish draw readers and Backend attachments in the same synchronous adoption boundary.
   */
  adopt(entry: TemporalSceneHistoryEntry | undefined): void {
    this._colors.adoptTemporal(entry?.geometry);
    this._backend.setTemporalGeometry(entry?.geometry);
  }
  /**
   * @param entry Exact record-owned reference after its resolve/display readers retire.
   * @returns No value;only the final reference releases native geometry/history.
   */
  release(entry: TemporalSceneHistoryEntry): void {
    if (!this._entries.has(entry)) {
      return;
    }
    if (--entry.references !== 0) {
      return;
    }
    this._entries.delete(entry);
    this._colors.releaseTemporal(entry.geometry);
    entry.geometry.destroy();
  }
  /**
   * @returns No value;Scene teardown revokes native dependencies and prevents late acquisitions from becoming live records.
   */
  destroy(): void {
    if (this._closed) {
      return;
    }
    this._closed = true;
    this.adopt(undefined);
    for (const entry of this._entries) {
      this._colors.releaseTemporal(entry.geometry);
      entry.geometry.destroy();
    }
    this._entries.clear();
  }
}
