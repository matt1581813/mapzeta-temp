import { runMaterialInspectionGate } from './materialInspectionGate.js';
const scope = self as unknown as DedicatedWorkerGlobalScope;
/** Run retained material/motion/resize/independent-target assertions on the transferred real canvas. */
scope.onmessage = async (event: MessageEvent<{ canvas: OffscreenCanvas }>): Promise<void> => {
  try {
    scope.postMessage({ type: 'result', result: await runMaterialInspectionGate(event.data.canvas) });
  } catch (error) {
    scope.postMessage({ type: 'failure', message: error instanceof Error ? error.stack : String(error) });
  }
};
