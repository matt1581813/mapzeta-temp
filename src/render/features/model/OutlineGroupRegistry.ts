import type { NormalizedModelOutlineStyle } from '../../../shared/protocol/ModelStyleProtocol.js';

export const MAX_OUTLINE_GROUPS = 255;

export interface OutlineGroupRecord {
  readonly groupId: number;
  readonly style: NormalizedModelOutlineStyle;
  readonly key: string;
  refs: number;
}

function outlineStyleKey(s: NormalizedModelOutlineStyle): string {
  return (
    s.color.join(',') +
    '|' +
    s.width +
    '|' +
    (s.xray ? '1' : '0') +
    '|' +
    s.occludedColor.join(',') +
    '|' +
    (s.xrayDash ? '1' : '0') +
    '|' +
    s.xrayFillAlpha
  );
}

/**
 * Scene-wide deduplicated outline style registry (groupId 1..255) shared between unified Nanite MZTT
 * models and static glTF models so both composite through one SelectionOutlinePass.
 */
export class OutlineGroupRegistry {
  private readonly _byKey = new Map<string, OutlineGroupRecord>();
  private readonly _byId: (OutlineGroupRecord | undefined)[] = new Array(MAX_OUTLINE_GROUPS + 1);
  private _activeCount = 0;
  private _activeXrayCount = 0;
  private _revision = 0;

  get hasActiveOutlines(): boolean {
    return this._activeCount > 0;
  }

  get hasActiveXrayOutlines(): boolean {
    return this._activeXrayCount > 0;
  }

  get revision(): number {
    return this._revision;
  }

  getGroups(): readonly OutlineGroupRecord[] {
    const out: OutlineGroupRecord[] = [];
    for (let id = 1; id <= MAX_OUTLINE_GROUPS; id++) {
      const rec = this._byId[id];
      if (rec !== undefined && rec.refs > 0) {
        out.push(rec);
      }
    }
    return out;
  }

  acquire(style: NormalizedModelOutlineStyle): number {
    const key = outlineStyleKey(style);
    const existing = this._byKey.get(key);
    if (existing !== undefined) {
      existing.refs++;
      this._activeCount++;
      if (style.xray) {
        this._activeXrayCount++;
      }
      return existing.groupId;
    }
    let freeId = 0;
    for (let id = 1; id <= MAX_OUTLINE_GROUPS; id++) {
      if (this._byId[id] === undefined) {
        freeId = id;
        break;
      }
    }
    if (freeId === 0) {
      throw new RangeError(`Exceeded maximum concurrent distinct outline styles (${MAX_OUTLINE_GROUPS}).`);
    }
    const rec: OutlineGroupRecord = { groupId: freeId, style, key, refs: 1 };
    this._byId[freeId] = rec;
    this._byKey.set(key, rec);
    this._activeCount++;
    if (style.xray) {
      this._activeXrayCount++;
    }
    this._revision++;
    return freeId;
  }

  release(groupId: number): void {
    if (groupId <= 0 || groupId > MAX_OUTLINE_GROUPS) {
      return;
    }
    const rec = this._byId[groupId];
    if (rec === undefined || rec.refs <= 0) {
      return;
    }
    rec.refs--;
    this._activeCount--;
    if (rec.style.xray) {
      this._activeXrayCount--;
    }
    if (rec.refs === 0) {
      this._byId[groupId] = undefined;
      this._byKey.delete(rec.key);
      this._revision++;
    }
  }

  clear(): void {
    this._byKey.clear();
    this._byId.fill(undefined);
    this._activeCount = 0;
    this._activeXrayCount = 0;
    this._revision++;
  }
}
