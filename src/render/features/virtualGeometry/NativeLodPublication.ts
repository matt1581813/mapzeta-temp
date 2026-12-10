/** Initial visibility of a native collection. LOD continues to stream after publication. */
export type NativeLoadingMode = 'progressive' | 'lodReady';

export interface NativeLoadingMember {
  /** Components with the same key are first drawn together. An omitted key uses the default group. */
  readonly loadingGroup?: string;
}

interface ReadyNative {
  readonly set: { readonly currentGpuLodReady: boolean };
  readonly shared?: { readonly ready: () => boolean };
}

interface Group<Native> {
  readonly key: string | undefined;
  readonly natives: Native[];
  nativeCount: number;
  glassCount: number;
  missing: number;
  state: 'hidden' | 'staged' | 'visible';
}

/** Stage whole groups against a completed GPU LOD snapshot and commit at the Scene submit boundary. */
export class NativeLodPublication<Native extends ReadyNative, Glass> {
  readonly nativeDraws: Native[] = [];
  readonly glassDraws: Glass[] = [];
  private readonly _groups = new Map<string | undefined, Group<Native>>();
  private readonly _nativeGroups: Group<Native>[];
  private readonly _glassGroups: Group<Native>[];
  private readonly _nativeRows: (Native | undefined)[];
  private readonly _glassRows: (Glass | undefined)[];
  private readonly _staged: Group<Native>[] = [];
  private _visible = 0;
  private _snapshot = 0;
  private _membershipChanged = false;

  constructor(natives: readonly NativeLoadingMember[], glass: readonly NativeLoadingMember[]) {
    this._nativeRows = new Array(natives.length);
    this._glassRows = new Array(glass.length);
    this._nativeGroups = natives.map(({ loadingGroup }) => {
      const group = this._group(loadingGroup);
      group.nativeCount++;
      return group;
    });
    this._glassGroups = glass.map(({ loadingGroup }) => {
      const group = this._group(loadingGroup);
      group.glassCount++;
      return group;
    });
  }

  get complete(): boolean {
    return this._visible === this._groups.size;
  }

  get visibleGroupCount(): number {
    return this._visible;
  }

  adoptNative(index: number, row: Native): void {
    const group = this._nativeGroups[index]!;
    this._nativeRows[index] = row;
    group.natives.push(row);
    group.missing--;
    this._membershipChanged = true;
  }

  adoptGlass(index: number, row: Glass): void {
    this._glassRows[index] = row;
    this._glassGroups[index]!.missing--;
    this._membershipChanged = true;
  }

  /** Snapshot zero means demand for the prepared camera or residency is awaiting an accepted GPU result. */
  stage(snapshot: number): boolean {
    // A frame can fail before the backend enters draw's submit/settle boundary.
    const restored = this._staged.length !== 0 && this.settle(false);
    if (this.complete || snapshot === 0 || (snapshot === this._snapshot && !this._membershipChanged)) {
      return restored;
    }
    this._snapshot = snapshot;
    this._membershipChanged = false;
    for (const group of this._groups.values()) {
      if (
        group.state === 'hidden' &&
        group.missing === 0 &&
        group.natives.every((row) => row.shared?.ready() ?? row.set.currentGpuLodReady)
      ) {
        group.state = 'staged';
        this._staged.push(group);
      }
    }
    if (this._staged.length === 0) {
      return restored;
    }
    this._rebuildDraws();
    return true;
  }

  /** A rejected submit releases the staged visibility so the next camera can establish a fresh cut. */
  settle(submitted: boolean): boolean {
    if (this._staged.length === 0) {
      return false;
    }
    for (const group of this._staged) {
      group.state = submitted ? 'visible' : 'hidden';
    }
    if (submitted) {
      this._visible += this._staged.length;
    }
    this._staged.length = 0;
    if (submitted) {
      return false;
    }
    this._membershipChanged = true;
    this._rebuildDraws();
    return true;
  }

  /** Detached diagnostics for explicit inspection. */
  inspect() {
    return Array.from(this._groups.values(), ({ key, nativeCount, glassCount, state }) => ({
      key,
      nativeCount,
      glassCount,
      visible: state === 'visible',
    }));
  }

  private _group(key: string | undefined): Group<Native> {
    let group = this._groups.get(key);
    if (group === undefined) {
      group = { key, natives: [], nativeCount: 0, glassCount: 0, missing: 0, state: 'hidden' };
      this._groups.set(key, group);
    }
    group.missing++;
    return group;
  }

  private _rebuildDraws(): void {
    this.nativeDraws.length = 0;
    this.glassDraws.length = 0;
    for (let i = 0; i < this._nativeRows.length; i++) {
      if (this._nativeGroups[i]!.state !== 'hidden') {
        this.nativeDraws.push(this._nativeRows[i]!);
      }
    }
    for (let i = 0; i < this._glassRows.length; i++) {
      if (this._glassGroups[i]!.state !== 'hidden') {
        this.glassDraws.push(this._glassRows[i]!);
      }
    }
  }
}
