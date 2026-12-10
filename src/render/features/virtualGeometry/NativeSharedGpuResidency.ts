import type { NativeGeometryBank } from './NativeGeometryBank.js';
import type { NativeGeometrySet } from './NativeGeometrySet.js';

export interface NativeInstanceDemand {
  readonly wanted: Uint8Array;
  triangles: number;
}

type PublishPage = (page: number, ready: boolean) => void;

/** One residency and request owner for every placement of an immutable geometry. */
export class NativeSharedGpuResidency {
  private readonly _counts: Uint32Array;
  private readonly _wanted: Uint32Array;
  private readonly _publishers: PublishPage[] = [];
  private _changed = false;
  private _triangles = 0;

  constructor(
    private readonly _bank: NativeGeometryBank,
    private readonly _owner: NativeGeometrySet
  ) {
    const pages = _bank.directory.pages.length;
    this._counts = new Uint32Array(pages);
    this._wanted = new Uint32Array(pages);
  }

  createDemand(): NativeInstanceDemand {
    return { wanted: new Uint8Array(this._wanted.length), triangles: 0 };
  }

  /** A late loading group may join after earlier placements installed details. */
  attach(publish: PublishPage): void {
    this._publishers.push(publish);
    if (this._publishers.length === 1) {
      this._owner.attachGpuSelection(this._publishPage, true);
      return;
    }
    for (let page = 1; page < this._wanted.length; page++) {
      if (this._bank.pageInstalled(page)) {
        publish(page, true);
      }
    }
  }

  private readonly _publishPage: PublishPage = (page, ready) => {
    for (const publish of this._publishers) {
      publish(page, ready);
    }
  };

  /** Accumulate every placement in the completed GPU snapshot before submitting the union. */
  replace(demand: NativeInstanceDemand, pages: Uint32Array, triangles: number): void {
    if (demand.triangles !== triangles) {
      this._triangles += triangles - demand.triangles;
      demand.triangles = triangles;
      this._changed = true;
    }
    for (let page = 0; page < pages.length; page++) {
      const next = pages[page]! === 0 ? 0 : 1;
      const previous = demand.wanted[page]!;
      if (next !== previous) {
        demand.wanted[page] = next;
        const count = this._counts[page]! + next - previous;
        this._counts[page] = count;
        this._wanted[page] = count === 0 ? 0 : 1;
        this._changed = true;
      }
    }
  }

  flush(): void {
    if (this._changed) {
      this._owner.applyGpuDemand(this._wanted, this._triangles);
      this._changed = false;
    }
  }

  /** Publication for one placement only waits for that placement's current detail demand. */
  ready(demand: NativeInstanceDemand): boolean {
    const wanted = demand.wanted;
    for (let page = 0; page < wanted.length; page++) {
      if (wanted[page] !== 0 && !this._bank.pageInstalled(page)) {
        return false;
      }
    }
    return true;
  }
}
