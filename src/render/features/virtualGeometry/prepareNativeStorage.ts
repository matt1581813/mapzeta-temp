/** Root and detail rasters coexist with Meshopt staging in the same Scene manager. Keep the byte cap. */
export const nativeModelBufferManagerOptions = { budgetBytes: 1536 * 1024 * 1024, maximumBackings: 512 };
