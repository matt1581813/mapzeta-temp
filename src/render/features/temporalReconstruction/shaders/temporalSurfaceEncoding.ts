/** Empty raster sample;distinct from both covered rawDepth0 and a covered surface without a usable predecessor. */
export const temporalBackground = -2;
/** Covered geometry whose prior material/pose/coverage is not usable. */
export const temporalInvalid = -1;
/** Static terrain's expected depth is reconstructed from its current point;rigid previous depths retain the entire original0..1 range. */
export const temporalTerrain = 2;
/** A depth-tested translucent fragment contributed color. Ordinary UV motion is clamped to [-2, 2]. */
const temporalTranslucentCoverage = 3;
export const temporalCurrentTranslucency = 32;
export const temporalPreviousTranslucency = 64;
/** Shared WGSL declarations,assembled once at module loading from the same numeric ABI used by clear descriptors. */
export const temporalSurfaceEncodingShader = `
const temporalBackground: f32 = ${temporalBackground}.0;
const temporalInvalid: f32 = ${temporalInvalid}.0;
const temporalTerrain: f32 = ${temporalTerrain}.0;
const temporalTranslucentCoverage: f32 = ${temporalTranslucentCoverage}.0;
// The RG16 motion attachment stores a fixed glass surface as (binary exponent - 4, mantissa).
// For raw Reverse-Z in [0,1] its first channel is at most -3; ordinary motion is in [-2,2].
const temporalGlassExponentBias: i32 = 4;
const temporalStaticGlass: f32 = 4.0;
fn isStaticGlassSample(encoded:vec2f)->bool { return encoded.x < -2.0; }
const temporalCurrentTranslucency: u32 = ${temporalCurrentTranslucency}u;
const temporalPreviousTranslucency: u32 = ${temporalPreviousTranslucency}u;
`;
