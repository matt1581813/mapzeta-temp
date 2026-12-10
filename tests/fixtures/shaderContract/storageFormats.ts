/** Frozen original Manifest format inputs;expected bytes are independent little-endian1x1 texel oracles,not a GPU support declaration. */
export const originalStorageFormats: readonly {
  readonly index: number;
  readonly format: GPUTextureFormat;
  readonly value: string;
  readonly expectedBytes: readonly number[];
}[] = [
  { index: 40, format: 'r32uint', value: 'vec4u(11,23,47,89)', expectedBytes: [11, 0, 0, 0] },
  { index: 41, format: 'r32sint', value: 'vec4i(-11,23,-47,89)', expectedBytes: [245, 255, 255, 255] },
  { index: 42, format: 'r32float', value: 'vec4f(1,0.5,0.25,0)', expectedBytes: [0, 0, 128, 63] },
  { index: 43, format: 'rg32uint', value: 'vec4u(11,23,47,89)', expectedBytes: [11, 0, 0, 0, 23, 0, 0, 0] },
  {
    index: 44,
    format: 'rg32sint',
    value: 'vec4i(-11,23,-47,89)',
    expectedBytes: [245, 255, 255, 255, 23, 0, 0, 0],
  },
  {
    index: 45,
    format: 'rg32float',
    value: 'vec4f(1,0.5,0.25,0)',
    expectedBytes: [0, 0, 128, 63, 0, 0, 0, 63],
  },
  { index: 46, format: 'rgba8unorm', value: 'vec4f(1,0,1,1)', expectedBytes: [255, 0, 255, 255] },
  { index: 47, format: 'rgba8snorm', value: 'vec4f(1,-1,0,1)', expectedBytes: [127, 129, 0, 127] },
  { index: 48, format: 'rgba8uint', value: 'vec4u(11,23,47,89)', expectedBytes: [11, 23, 47, 89] },
  { index: 49, format: 'rgba8sint', value: 'vec4i(-11,23,-47,89)', expectedBytes: [245, 23, 209, 89] },
  {
    index: 50,
    format: 'rgba16uint',
    value: 'vec4u(11,23,47,89)',
    expectedBytes: [11, 0, 23, 0, 47, 0, 89, 0],
  },
  {
    index: 51,
    format: 'rgba16sint',
    value: 'vec4i(-11,23,-47,89)',
    expectedBytes: [245, 255, 23, 0, 209, 255, 89, 0],
  },
  {
    index: 52,
    format: 'rgba16float',
    value: 'vec4f(1,0.5,0.25,0)',
    expectedBytes: [0, 60, 0, 56, 0, 52, 0, 0],
  },
  {
    index: 53,
    format: 'rgba32uint',
    value: 'vec4u(11,23,47,89)',
    expectedBytes: [11, 0, 0, 0, 23, 0, 0, 0, 47, 0, 0, 0, 89, 0, 0, 0],
  },
  {
    index: 54,
    format: 'rgba32sint',
    value: 'vec4i(-11,23,-47,89)',
    expectedBytes: [245, 255, 255, 255, 23, 0, 0, 0, 209, 255, 255, 255, 89, 0, 0, 0],
  },
  {
    index: 55,
    format: 'rgba32float',
    value: 'vec4f(1,0.5,0.25,0)',
    expectedBytes: [0, 0, 128, 63, 0, 0, 0, 63, 0, 0, 128, 62, 0, 0, 0, 0],
  },
  { index: 56, format: 'bgra8unorm', value: 'vec4f(1,0,1,1)', expectedBytes: [255, 0, 255, 255] },
];

/** Original unsupported-baseline declarations;current native rejection remains a distinct receiving-boundary test. */
export const originalUnsupportedStorageFormats: readonly {
  readonly index: number;
  readonly format: string;
}[] = [
  { index: 57, format: '' },
  { index: 58, format: 'bad' },
  { index: 59, format: 'rgba8unorm-srgb' },
  { index: 60, format: 'depth32float' },
  { index: 61, format: 'bc1-rgba-unorm' },
  { index: 62, format: 'r8unorm' },
];
