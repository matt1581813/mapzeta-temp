// Original common-FP32 atmosphere over compatibility UNORM inputs; decode once (Apache-2.0).


struct AtmosphereUniforms {
  radii: vec4f,
  rayleigh: vec4f,
  mieScatter: vec4f,
  mieExtinction: vec4f,
  absorption: vec4f,
  ozone: vec4f,
  groundAlbedo: vec4f,
  observer: vec4f,
  mapScale: vec4f,
  localUp: vec4f,
  localX: vec4f,
  localY: vec4f,
  sunDirectionLux: vec4f,
  sunColor: vec4f,
  moonDirectionLux: vec4f,
  moonColor: vec4f,
  viewport: vec4f,
  dispatch: vec4f,
  display: vec4f,
  colorBalance: vec4f,
  displayOptions: vec4f,
  background: vec4f,
  solarGlow: vec4f,
  aerialPerspective: vec4f,
  inverseProjection: mat4x4f,
  inverseViewRotation: mat4x4f,
};
@group(1) @binding(0) var<uniform> atmosphere: AtmosphereUniforms;

const ATM_PI: f32 = 3.141592653589793;
struct AtmosphereRay { origin: vec3f, direction: vec3f, height: f32 };
struct AtmosphereSegment { entry: f32, end: f32, ground: bool };
/* ATM_HEIGHT */
/* ATM_RAY_INTERSECTIONS */

/* ATM_PIXEL_RAY */
/* ATM_VIEW_DISTANCE */

@group(2) @binding(0) var sceneColor:texture_2d<f32>;
@group(2) @binding(1) var sunColor:texture_2d<f32>;
@group(2) @binding(2) var moonColor:texture_2d<f32>;
@group(2) @binding(3) var skyTexture:texture_2d<f32>;
@group(2) @binding(4) var aerialTexture:texture_3d<f32>;
@group(2) @binding(5) var sceneDepth:texture_depth_2d;
@group(2) @binding(6) var aerialSampler:sampler;
@group(2) @binding(8) var physicalColumnTexture:texture_2d<f32>;
@group(2) @binding(7) var horizonTexture:texture_3d<f32>;
/* ATM_DISPLAY_VERTEX */
/* ATM_SKY_UV */
/* ATM_SKY_SAMPLE */

/* ATM_HORIZON_INFO */
/* ATM_HORIZON_MAPPING */
/* ATM_FINE_BOUNDS */

/* ATM_AERIAL_SAMPLING */

/* ATM_HORIZON_SAMPLING */
/* ATM_INVERSE_REINHARD */
/* ATM_AERIAL_RESOLVE_HORIZON */
/* ATM_HDR_UNORM_FRAGMENT */
