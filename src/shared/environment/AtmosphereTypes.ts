/** RGB values/directions retain Float64 CPU precision until uniform packing. */
export type AtmosphereVector3 = readonly [number, number, number];
export type AtmosphereQualityId = 'low' | 'standard' | 'high';
/** Public SI medium: metres, inverse metres, dimensionless albedo and phase anisotropy. */
export interface AtmosphereParameters {
  readonly bottomRadius: number;
  readonly atmosphereHeight: number;
  readonly rayleighScattering: AtmosphereVector3;
  readonly mieScattering: AtmosphereVector3;
  readonly mieExtinction: AtmosphereVector3;
  readonly absorptionExtinction: AtmosphereVector3;
  readonly rayleighScaleHeight: number;
  readonly mieScaleHeight: number;
  readonly mieAnisotropy: number;
  readonly ozoneLowerHeight: number;
  readonly ozonePeakHeight: number;
  readonly ozoneUpperHeight: number;
  readonly groundAlbedo: AtmosphereVector3;
}
/** Same field layout as public parameters; distances are km and coefficients inverse km. */
export type AtmosphereKilometres = AtmosphereParameters;
export interface AtmosphereColor {
  /** RGB radiance gains for the visible sky before tone mapping. Defaults to neutral. */
  readonly skyRadianceScale?: AtmosphereVector3;
  /** Linear gain on the scene clear color behind the atmosphere. Zero gives black space. */
  readonly spaceBackgroundScale?: number;
  readonly whiteBalance: AtmosphereVector3;
  readonly contrast: number;
  readonly saturation: number;
}
/** Artistic source controls apply to the Sky integral only, separately from the medium and display. */
export interface AtmosphereSolarGlow {
  readonly strength: number;
  readonly radiusScale: number;
  readonly softness: number;
  readonly edgeStrength: number;
  readonly key: string;
}
export interface AtmosphereQuality {
  /** Width, height, integration steps. */
  readonly transmittance: readonly [number, number, number];
  /** Width, height, integration steps, Fibonacci direction count. */
  readonly multipleScattering: readonly [number, number, number, number];
  readonly skyView: readonly [number, number, number];
  /** Width, height, depth samples, midpoint budget per depth interval. */
  readonly aerialPerspective: readonly [number, number, number, number];
  readonly horizonPerspective?: readonly [number, number, number, number];
}
/** User replacement, with omitted fields defaulted at the receiving configuration boundary. */
export interface AtmosphereOptions {
  readonly enabled?: boolean;
  readonly style?: string;
  readonly quality?: AtmosphereQualityId;
  readonly parameters?: Partial<AtmosphereParameters>;
  readonly color?: Partial<AtmosphereColor>;
}
export interface AtmosphereSnapshot {
  readonly enabled: boolean;
  readonly style: string;
  readonly quality: AtmosphereQualityId;
  readonly parameters: Partial<AtmosphereParameters>;
  readonly color: Partial<AtmosphereColor>;
}
export interface ResolvedAtmosphereParameters {
  readonly parameters: AtmosphereParameters;
  readonly km: AtmosphereKilometres;
  readonly transmittanceKey: string;
  readonly mediumKey: string;
}
/** Configuration-owned immutable dependencies; frames borrow this value without parsing or serializing it. */
export interface ResolvedAtmosphere extends ResolvedAtmosphereParameters {
  /** Teacher air and cloud radiance share one exposure conversion in weather mode. */
  readonly weatherAirScale?: number;
  readonly enabled: boolean;
  readonly quality: AtmosphereQuality;
  readonly qualityID: AtmosphereQualityId;
  readonly solarGlow: AtmosphereSolarGlow;
  readonly solarGlowKey: string;
  readonly color: AtmosphereColor;
}
export interface AtmosphereStyle {
  readonly id: string;
  readonly parameters: AtmosphereParameters;
  readonly color: AtmosphereColor;
  readonly solarGlow: AtmosphereSolarGlow;
  readonly unsupported: readonly string[];
}
