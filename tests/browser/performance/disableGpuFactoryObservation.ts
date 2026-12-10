/** Test-only dependency evaluated before the actual Scene runtime and its finite performance recorder. */
(
  self as unknown as DedicatedWorkerGlobalScope & { __mapzetaGpuFactoryObservation: boolean }
).__mapzetaGpuFactoryObservation = false;
export {};
