import { inspectPresentationTextureLifetime } from './presentationTextureLifetime.js';
import '../sceneFrameGraph/worker.js';
interface Scope {
  postMessage(value: unknown): void;
}
const scope = self as unknown as Scope;
const nativePost = scope.postMessage;
/** Add lifetime facts after the original native graph fixture settles;do not replace any original execution/assertion. */
scope.postMessage = function (value: unknown): void {
  const message = value as { type: string; result?: Record<string, unknown> };
  nativePost.call(
    scope,
    message.type === 'result'
      ? {
          ...message,
          result: { ...message.result, presentationTextureLifetime: inspectPresentationTextureLifetime() },
        }
      : value
  );
};
