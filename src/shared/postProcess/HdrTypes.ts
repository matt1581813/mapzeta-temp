import type { Tonemapper } from './Tonemapper.js';

/** Cesium native settings; updates preserve UE controls and do not implicitly enable or select a pipeline. */
export interface CesiumHdrConfiguration {
  /** Default PBR_NEUTRAL; original five Cesium string identities. */
  readonly tonemapper: Tonemapper;
  /** Default1, nonnegative linear multiplier:2 doubles light,0 gives zero exposure; not EV stops. */
  readonly exposure: number;
  /** Default2.2, strictly positive finite f32 with finite f32 reciprocal; original imagery interpretation/output1/gamma. */
  readonly gamma: number;
  /** Optional camera look for daylight neutrals, after tone mapping. Strength 0 (default) to 1. */
  readonly daylightGrade?: number;
  /** Default[1,1,1], positive RGB white used only by modified Reinhard:c*(1+c/white)/(1+c); not UE color temperature. */
  readonly white: readonly number[];
}
/** Display exposure only, independent of SceneColor storage pre-exposure and Camera projection. */
export interface UnrealHdrExposure {
  /** Only manual is admitted; automatic/basic/histogram exposure has no producer here. */
  readonly mode: 'manual';
  /** Default false: follows NaturalLighting.exposureEV100 in physical scenes (unit gain in non-physical scenes) while lens attenuation and compensation remain active; true uses physical fStop/shutterSpeed/iso camera EV100. */
  readonly physicalCamera: boolean;
  /** Default 11, >=1e-6; aperture f-number (Sunny-16 daylight baseline with 1/125s ISO 100), not focal length or a depth-of-field switch. */
  readonly fStop: number;
  /** Default 125, >=1e-6 reciprocal seconds; 125 means 1/125s, not motion blur. */
  readonly shutterSpeed: number;
  /** Default 100, >=1e-6; actual UE exposure uses max(1,iso). */
  readonly iso: number;
  /** Default 0.78, >=0; exposure uses max(value,0.01), so 0 does not disable the camera. */
  readonly lensAttenuation: number;
  /** Default 0, [-100,100] EV/stops; +1 doubles exposure. */
  readonly compensation: number;
}
/** Bradford chromatic adaptation, evaluated by the later real UE LUT consumer. */
export interface UnrealHdrWhiteBalance {
  /** Default6500 Kelvin, [1000,15000]. */
  readonly temperature: number;
  /** Default0, [-1,1] green/magenta white-point shift; not additive RGB. */
  readonly tint: number;
  /** Defaulttrue adapts selected white to D65; false reverses source/destination, rather than disabling adaptation. */
  readonly temperatureWhiteBalance: boolean;
}
/** Unitless AP1 FilmToneMap curve controls; every change requires LUT content replacement. */
export interface UnrealHdrFilm {
  /** Default0.88, >=1e-6 midtone slope. */
  readonly slope: number;
  /** Default0.55, 0<=toe<1+blackClip; shadow transition shape. */
  readonly toe: number;
  /** Default0.26, 0<=shoulder<1+whiteClip; highlight compression shape. */
  readonly shoulder: number;
  /** Default0, nonnegative black-end curve control, not a direct RGB threshold. */
  readonly blackClip: number;
  /** Default0.04, nonnegative white-end curve control, not display peak brightness. */
  readonly whiteClip: number;
  /** Default1, [0,1] Film mix;0 bypasses only Film, preserving grading/adaptation/encoding. */
  readonly toneCurveAmount: number;
}
/** Each vector is [R,G,B,master], not RGBA; master multiplies RGB except offset, where it adds. */
export interface UnrealHdrGrade {
  /** Default[1,1,1,1], components>=0;0 desaturates to luminance. */
  readonly saturation: readonly number[];
  /** Defaultones, components>=1e-6; contrast power around0.18 grey. */
  readonly contrast: readonly number[];
  /** Defaultones, components>=1e-6; power1/(RGB*master), separate from output.displayGamma. */
  readonly gamma: readonly number[];
  /** Defaultones, signed finite f32 multiplicative gain. */
  readonly gain: readonly number[];
  /** Defaultzeros, signed finite f32 additive offset after gain. */
  readonly offset: readonly number[];
}
/** Global combines with each luminance group in AP1; ranges are unitless scene working luminance, not nits/EV. */
export interface UnrealHdrColorGrading {
  readonly global: UnrealHdrGrade;
  readonly shadows: UnrealHdrGrade;
  readonly midtones: UnrealHdrGrade;
  readonly highlights: UnrealHdrGrade;
  /** Default0.09, >=1e-6; shadow weight becomes0 here. */
  readonly shadowsMax: number;
  /** Default0.5, >=0; highlight weight starts increasing. */
  readonly highlightsMin: number;
  /** Default1, >=1e-6 and strictly>highlightsMin; highlight weight reaches1. */
  readonly highlightsMax: number;
}
/** UE LUT gamut controls; neither changes canvas color space nor material texture slots. */
export interface UnrealHdrGamut {
  /** Default0.6, [0,1]; blue-correction matrix mix. */
  readonly blueCorrection: number;
  /** Default1, >=0; brightness/chroma-dependent gamut expansion strength,0 disables it. */
  readonly expandGamut: number;
}
/** SDR sRGB LUT output configuration; not a GPU allocation descriptor or HDR-monitor output. */
export interface UnrealHdrOutput {
  readonly encoding: 'srgb';
  /** Default2.2, >=1e-6; applies2.2/displayGamma power before piecewise sRGB,2.2 is neutral. */
  readonly displayGamma: number;
  /** Default[1,1,1], nonnegative RGB multiplier after polynomial and before overlay. */
  readonly colorScale: readonly number[];
  /** Default[0,0,0,0], nonnegative RGB and alpha[0,1]; unlike grading, w is alpha. */
  readonly overlay: readonly number[];
  /** Default[0,1,0], signed[a,b,c] for a*film²+b*film+c. */
  readonly polynomial: readonly number[];
  /** Fixed32 means32x32x32; other quality sizes are not implemented. */
  readonly lutSize: 32;
}
/** Existing internal UE5.7.4 manual SDR settings; no automatic/local exposure, HDR10, GI or general Bloom is implied. */
export interface UnrealHdrConfiguration {
  readonly exposure: UnrealHdrExposure;
  readonly whiteBalance: UnrealHdrWhiteBalance;
  readonly film: UnrealHdrFilm;
  readonly colorGrading: UnrealHdrColorGrading;
  readonly gamut: UnrealHdrGamut;
  readonly output: UnrealHdrOutput;
}
/** Deep immutable requested values. GPU storage, temporal history and actual applied status belong to real consumers. */
export interface HdrConfigurationSnapshot {
  readonly enabled: boolean;
  readonly pipeline: 'cesium' | 'unreal';
  readonly cesium: CesiumHdrConfiguration;
  readonly unreal: UnrealHdrConfiguration;
}
export interface UnrealHdrColorGradingOptions {
  readonly global?: Partial<UnrealHdrGrade>;
  readonly shadows?: Partial<UnrealHdrGrade>;
  readonly midtones?: Partial<UnrealHdrGrade>;
  readonly highlights?: Partial<UnrealHdrGrade>;
  readonly shadowsMax?: number;
  readonly highlightsMin?: number;
  readonly highlightsMax?: number;
}
/** Plain data input; full replacement restores omitted defaults, while patch keeps omitted previous groups. Arrays replace as whole values. */
export interface HdrOptions {
  /** Defaultfalse selects independent compatibility display without discarding either pipeline's controls. */
  readonly enabled?: boolean;
  /** Defaultcesium; selection alone does not install an unavailable GPU consumer. */
  readonly pipeline?: 'cesium' | 'unreal';
  readonly cesium?: Partial<CesiumHdrConfiguration>;
  readonly unreal?: {
    readonly exposure?: Partial<UnrealHdrExposure>;
    readonly whiteBalance?: Partial<UnrealHdrWhiteBalance>;
    readonly film?: Partial<UnrealHdrFilm>;
    readonly colorGrading?: UnrealHdrColorGradingOptions;
    readonly gamut?: Partial<UnrealHdrGamut>;
    readonly output?: Partial<UnrealHdrOutput>;
  };
}
