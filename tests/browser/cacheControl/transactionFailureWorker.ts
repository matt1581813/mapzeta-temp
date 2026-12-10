/// <reference lib="webworker" />
import { ResourceWorkerRuntime } from '../../../src/resource/ResourceWorkerRuntime.js';
const scope = self as DedicatedWorkerGlobalScope;
const nativeClose = IDBDatabase.prototype.close;
const nativeTransaction = IDBDatabase.prototype.transaction;
/** Fail the first native transaction after a real successful open; the next operation uses the original dependency. */
IDBDatabase.prototype.transaction = function (): IDBTransaction {
  IDBDatabase.prototype.transaction = nativeTransaction;
  throw new Error('controlled initial native transaction failure');
};
/** Observe actual native close; never synthesize ownership retirement. */
IDBDatabase.prototype.close = function (): void {
  nativeClose.call(this);
  scope.postMessage({ type: 'databaseClosed' });
};
const runtime = new ResourceWorkerRuntime(scope);
/** Execute the production native endpoint on the actual direct port. */
scope.onmessage = (event) => runtime.initialize(event.data);
