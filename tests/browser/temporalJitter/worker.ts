import { evaluateProjectionJitter } from './evaluateProjectionJitter.js';
const scope = self as unknown as DedicatedWorkerGlobalScope;
/** This standalone calculation consumer proves actual Worker execution without adding a product RPC or a fake Scene renderer. */
scope.onmessage = () => {
  try {
    scope.postMessage({
      type: 'result',
      workerRealm: typeof document === 'undefined',
      results: [evaluateProjectionJitter(false), evaluateProjectionJitter(true)],
    });
  } catch (error) {
    scope.postMessage({ type: 'failure', message: error instanceof Error ? error.stack : String(error) });
  }
};
