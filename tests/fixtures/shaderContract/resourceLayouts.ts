/** Original Manifest cases1..6,expressed as native layout inputs;CPU uniform references remain at semantic binding preparation. */
export const originalResourceLayouts: readonly {
  readonly index: number;
  readonly name: string;
  readonly entry: GPUBindGroupLayoutEntry;
}[] = [
  {
    index: 1,
    name: 'uniform-buffer uniform',
    entry: {
      binding: 0,
      visibility: 2,
      buffer: { type: 'uniform', hasDynamicOffset: false, minBindingSize: 80 },
    },
  },
  {
    index: 2,
    name: 'storage-buffer read-only-storage',
    entry: {
      binding: 0,
      visibility: 2,
      buffer: { type: 'read-only-storage', hasDynamicOffset: false, minBindingSize: 16 },
    },
  },
  {
    index: 3,
    name: 'storage-buffer storage',
    entry: {
      binding: 0,
      visibility: 2,
      buffer: { type: 'storage', hasDynamicOffset: true, minBindingSize: 16 },
    },
  },
  {
    index: 4,
    name: 'sampled-texture texture_2d<f32>',
    entry: {
      binding: 0,
      visibility: 2,
      texture: { sampleType: 'float', viewDimension: '2d', multisampled: false },
    },
  },
  {
    index: 5,
    name: 'storage-texture rgba8unorm write-only',
    entry: {
      binding: 0,
      visibility: 2,
      storageTexture: { access: 'write-only', format: 'rgba8unorm', viewDimension: '2d' },
    },
  },
  {
    index: 6,
    name: 'sampler filtering',
    entry: { binding: 0, visibility: 2, sampler: { type: 'filtering' } },
  },
];
