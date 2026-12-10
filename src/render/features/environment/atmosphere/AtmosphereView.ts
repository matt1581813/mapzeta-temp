/** View-dependent numerical input is borrowed synchronously or captured at an actual preparation change; it is never a JSON key. */
export interface AtmosphereView {
  readonly observer: readonly number[];
  readonly height: number;
  readonly mapScale: readonly number[];
  readonly up: readonly number[];
  readonly tangentX: readonly number[];
  readonly tangentY: readonly number[];
  readonly viewport: readonly number[];
  readonly orthographic: boolean;
  readonly inverseProjection: readonly number[];
  readonly inverseViewRotation: readonly number[];
}
/** Already-admitted physical light values; original lux is separate from FP16 storage normalization. */
export interface AtmosphereLight {
  readonly solar: boolean;
  readonly direction: readonly number[];
  readonly color: readonly number[];
  readonly illuminanceLux: number;
  readonly moonDirection: readonly number[];
  /** Geocentric lunar position in metres for the compositor's observer-relative lobe. */
  readonly moonPosition?: readonly number[];
  readonly moonDirectional?: boolean;
  readonly moonColor: readonly number[];
  readonly moonIlluminanceLux: number;
}

/** Current Camera matrix port. The renderer reuses this adapter; revisions and physical viewport are copied into immutable captures. */
export interface AtmosphereViewSource {
  positionWC: { readonly x: number; readonly y: number; readonly z: number };
  viewMatrix: { readonly [index: number]: number };
  inverseProjection: { readonly [index: number]: number };
  projectionKind: 'perspective' | 'orthographic';
  viewRevision: number;
  projectionRevision: number;
  readonly viewport: { x: number; y: number; width: number; height: number };
}
/** Numeric historical proof owns its matrices/vectors; the mutable source is retained only for the next revision/identity comparison. */
export interface CapturedAtmosphereView extends AtmosphereView {
  readonly sourceDepth: AtmosphereViewSource;
  readonly sourceViewRevision: number;
  readonly sourceProjectionRevision: number;
  readonly radii: readonly number[];
  readonly bottomRadius: number;
  readonly ecef: readonly number[];
}
/** Physical lighting owner increments revision only for real source changes. Display exposure is not part of it. */
export interface AtmosphereLightSnapshot extends AtmosphereLight {
  readonly revision: number;
}
