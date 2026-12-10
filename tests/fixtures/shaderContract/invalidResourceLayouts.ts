/** Exact original malformed-layout values translated into native fields;unknown permits deliberate invalid WebIDL inputs in tests only. */
export const originalInvalidResourceLayouts: readonly {
  readonly index: number;
  readonly name: string;
  readonly entry: unknown;
  readonly intent?: 'uniform' | 'storage';
}[] = [
  {
    index: 23,
    name: 'missing uniform type',
    entry: { binding: 0, visibility: 2, buffer: { hasDynamicOffset: false, minBindingSize: 0 } },
    intent: 'uniform',
  },
  {
    index: 24,
    name: 'uniform intent with storage layout',
    entry: {
      binding: 0,
      visibility: 2,
      buffer: { type: 'storage', hasDynamicOffset: false, minBindingSize: 0 },
    },
    intent: 'uniform',
  },
  {
    index: 25,
    name: 'storage intent with uniform layout',
    entry: {
      binding: 0,
      visibility: 2,
      buffer: { type: 'uniform', hasDynamicOffset: false, minBindingSize: 0 },
    },
    intent: 'storage',
  },
  {
    index: 26,
    name: 'invalid storage type read_write',
    entry: {
      binding: 0,
      visibility: 2,
      buffer: { type: 'read_write', hasDynamicOffset: false, minBindingSize: 0 },
    },
  },
  {
    index: 27,
    name: 'numeric dynamic flag',
    entry: {
      binding: 0,
      visibility: 2,
      buffer: { type: 'read-only-storage', hasDynamicOffset: 1, minBindingSize: 0 },
    },
    intent: 'storage',
  },
  {
    index: 28,
    name: 'negative uniform minimum',
    entry: {
      binding: 0,
      visibility: 2,
      buffer: { type: 'uniform', hasDynamicOffset: false, minBindingSize: -1 },
    },
    intent: 'uniform',
  },
  {
    index: 29,
    name: 'fractional uniform minimum',
    entry: {
      binding: 0,
      visibility: 2,
      buffer: { type: 'uniform', hasDynamicOffset: false, minBindingSize: 1.5 },
    },
    intent: 'uniform',
  },
  {
    index: 30,
    name: 'unsafe uniform minimum',
    entry: {
      binding: 0,
      visibility: 2,
      buffer: { type: 'uniform', hasDynamicOffset: false, minBindingSize: Number.MAX_SAFE_INTEGER + 1 },
    },
    intent: 'uniform',
  },
  {
    index: 31,
    name: 'invalid texture sample type',
    entry: {
      binding: 0,
      visibility: 2,
      texture: { sampleType: 'bad', viewDimension: '2d', multisampled: false },
    },
  },
  {
    index: 32,
    name: 'filterable multisampled texture',
    entry: {
      binding: 0,
      visibility: 2,
      texture: { sampleType: 'float', viewDimension: '2d', multisampled: true },
    },
  },
  {
    index: 33,
    name: 'multisampled texture array',
    entry: {
      binding: 0,
      visibility: 2,
      texture: { sampleType: 'unfilterable-float', viewDimension: '2d-array', multisampled: true },
    },
  },
  {
    index: 34,
    name: 'depth texture 3d',
    entry: {
      binding: 0,
      visibility: 2,
      texture: { sampleType: 'depth', viewDimension: '3d', multisampled: false },
    },
  },
  {
    index: 35,
    name: 'depth texture 1d',
    entry: {
      binding: 0,
      visibility: 2,
      texture: { sampleType: 'depth', viewDimension: '1d', multisampled: false },
    },
  },
  {
    index: 36,
    name: 'invalid storage texture access',
    entry: {
      binding: 0,
      visibility: 2,
      storageTexture: { access: 'read_write', format: 'rgba8unorm', viewDimension: '2d' },
    },
  },
  {
    index: 37,
    name: 'cube storage texture',
    entry: {
      binding: 0,
      visibility: 2,
      storageTexture: { access: 'write-only', format: 'rgba8unorm', viewDimension: 'cube' },
    },
  },
  {
    index: 38,
    name: 'invalid sampler type',
    entry: { binding: 0, visibility: 2, sampler: { type: 'linear' } },
  },
  {
    index: 39,
    name: 'extra sampler field',
    entry: { binding: 0, visibility: 2, sampler: { type: 'filtering', extra: 1 } },
  },
];
