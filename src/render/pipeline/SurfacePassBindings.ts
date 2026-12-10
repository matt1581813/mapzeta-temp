import type { BindGroupRecord } from '../gpu/shaders/BindGroupCache.js';
import type { PreparedDrawBindings, PreparedGroupCommand } from '../gpu/shaders/DrawBindingCompiler.js';
import { bindPreparedDrawGroups } from '../gpu/shaders/DrawBindingCompiler.js';

const noOffsets: readonly number[] = Object.freeze([]);
/** Prepared shared pass data; its configuration/record owner retains the underlying native resource. */
export interface SurfacePassProfile {
  readonly command: PreparedGroupCommand;
}
/** Stable matrix/geometry bindings with only the existing pass or imagery material group replaced. */
export class SurfacePassBindings implements PreparedDrawBindings {
  readonly records: BindGroupRecord[];
  readonly bindGroups: PreparedGroupCommand[];
  private readonly _materialCommand:
    { index: number; record: BindGroupRecord; dynamicOffsets: readonly number[] } | undefined;
  /**
   * @param surface Prepared retained numeric writer/common groups.
   * @param profile Optional actual gamma/physical light owner.
   * @param material Actual imagery batch resources; absent keeps the native terrain material.
   * @param offsets Material dynamic offsets (shared slab slot), empty for a static group.
   */
  constructor(
    private readonly surface: PreparedDrawBindings,
    profile?: SurfacePassProfile,
    material?: BindGroupRecord,
    offsets: readonly number[] = noOffsets
  ) {
    this.records = Array.from(surface.records);
    this.bindGroups = Array.from(surface.bindGroups);
    if (material !== undefined) {
      this._materialCommand = { index: 2, record: material, dynamicOffsets: offsets };
      this.records[2] = material;
      this.bindGroups[2] = this._materialCommand;
    }
    this.setProfile(profile);
  }
  /**
   * @param profile Complete new pass binding,or undefined to restore the original empty group.
   * @returns No value; only real adoption/publication changes this retained command.
   */
  setProfile(profile: SurfacePassProfile | undefined): void {
    const command = profile?.command ?? this.surface.bindGroups[1]!;
    this.records[1] = command.record;
    this.bindGroups[1] = command;
  }
  /**
   * @param material Prepared actual source-page/material combination for this imagery packet.
   * @returns No value; mutate the imagery-owned command at adoption without allocating another packet or group wrapper.
   * @param offsets The batch slot's retained offsets.
   */
  setMaterial(material: BindGroupRecord, offsets: readonly number[] = noOffsets): void {
    const command = this._materialCommand!;
    command.record = material;
    command.dynamicOffsets = offsets;
    this.records[2] = material;
  }
  /**
   * @returns No value; write only the surface's fixed private matrices/color/spatial vectors.
   */
  writeUniforms(): void {
    this.surface.writeUniforms();
  }
  /**
   * @param pass Existing native surface encoder.
   * @param draw Actual prepared group3 override,or original Off command.
   * @returns No value;four native calls retain current pass/material commands and original revocation.
   * @throws Existing retired-bind-group lifecycle error.
   * Modification: Codex,2026-10-31;bind the actual temporal draw group once while retaining later color/material adoption.
   */
  setBindGroups(pass: Pick<GPURenderPassEncoder, 'setBindGroup'>, draw?: PreparedGroupCommand): void {
    bindPreparedDrawGroups(pass, this.bindGroups, draw);
  }
}
