/** Shared cold fixture capacities, used by the Resource owner, Scene owner and their pre-browser CPU gate. */
export const nativeGpuLodBatchFixture = {
  resources: ['mesh88', 'mesh89', 'mesh90', 'mesh103', 'mesh93', 'mesh99', 'mesh100', 'mesh101'],
  nativeMetadata: { maximumResources: 8, maximumBytes: 8 * 1024 * 1024 },
  geometryBudgetBytes: 3 * 1024 * 1024,
  bufferManager: { budgetBytes: 8 * 1024 * 1024, maximumBackings: 128 },
} as const;
