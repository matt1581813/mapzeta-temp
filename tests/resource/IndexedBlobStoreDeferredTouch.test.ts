import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { IndexedBlobStore } from '../../src/resource/cache/IndexedBlobStore.js';

interface StoredMetadata {
  key: string;
  lastAccessAt: number;
  expiresAt: number;
}

const originalIndexedDb = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');

afterEach(() => {
  if (originalIndexedDb === undefined) {
    Reflect.deleteProperty(globalThis, 'indexedDB');
  } else {
    Object.defineProperty(globalThis, 'indexedDB', originalIndexedDb);
  }
});

/** Minimal native-shaped IDBDatabase seam for verifying deferred touch coalescing and close flush. */
function installMockIndexedDb(rows: Map<string, StoredMetadata>) {
  let transactions = 0;
  let closed = false;
  let activeTransactions = 0;
  let closedWhileActive = false;

  const database = {
    close() {
      if (activeTransactions > 0) {
        closedWhileActive = true;
      }
      closed = true;
    },
    transaction(stores: readonly string[], mode: IDBTransactionMode) {
      if (closed) {
        throw new Error('Database is already closed.');
      }
      transactions++;
      activeTransactions++;
      let remaining = 0;
      let scheduled = false;
      const tx = {
        error: null as DOMException | null,
        oncomplete: null as (() => void) | null,
        onabort: null as (() => void) | null,
        onerror: null as (() => void) | null,
        objectStore(name: string) {
          assert.ok(stores.includes(name));
          assert.equal(mode, 'readwrite');
          return {
            get(key: string) {
              remaining++;
              const request = {
                result: undefined as StoredMetadata | undefined,
                onsuccess: null as (() => void) | null,
                onerror: null as (() => void) | null,
              };
              queueMicrotask(() => {
                const entry = rows.get(key);
                request.result = entry === undefined ? undefined : { ...entry };
                request.onsuccess?.();
                if (--remaining === 0 && !scheduled) {
                  scheduled = true;
                  queueMicrotask(() => {
                    activeTransactions--;
                    tx.oncomplete?.();
                  });
                }
              });
              return request;
            },
            put(value: StoredMetadata) {
              rows.set(value.key, { ...value });
            },
          };
        },
      };
      return tx;
    },
  };

  Object.defineProperty(globalThis, 'indexedDB', {
    configurable: true,
    value: {
      open() {
        const request = {
          result: database,
          error: null,
          onupgradeneeded: null as (() => void) | null,
          onsuccess: null as (() => void) | null,
          onerror: null as (() => void) | null,
        };
        queueMicrotask(() => {
          request.onsuccess?.();
        });
        return request;
      },
    },
  });

  return {
    get transactions() {
      return transactions;
    },
    get closed() {
      return closed;
    },
    get closedWhileActive() {
      return closedWhileActive;
    },
  };
}

describe('IndexedBlobStore deferred access coalescing', () => {
  it('coalesces multiple due touches into one transaction and flushes on close without extending expiry', async () => {
    const rows = new Map<string, StoredMetadata>([
      ['k1', { key: 'k1', lastAccessAt: 1000, expiresAt: 500000 }],
      ['k2', { key: 'k2', lastAccessAt: 1000, expiresAt: 600000 }],
      ['k3', { key: 'k3', lastAccessAt: 95000, expiresAt: 700000 }],
    ]);
    const harness = installMockIndexedDb(rows);
    const store = new IndexedBlobStore({ name: 'deferred-touch-test' });
    // Open the underlying database via one immediate touch on a non-due key first.
    await store.touch('k3', 100000);
    assert.equal(harness.transactions, 1);

    const p1 = store.touchDeferred('k1', 70000);
    const p2 = store.touchDeferred('k2', 80000);
    const p3 = store.touchDeferred('k1', 90000);
    const p4 = store.touchDeferred('k3', 100000);
    assert.equal(p1, p2);
    assert.equal(p2, p3);
    assert.equal(p3, p4);
    assert.equal(harness.transactions, 1);

    // Closing flushes the pending coalesced batch before closing the DB handle.
    store.close();
    await assert.rejects(() => store.touchDeferred('k1', 120000), /closed/);
    await p1;

    assert.equal(harness.transactions, 2);
    assert.equal(harness.closed, true);
    assert.equal(harness.closedWhileActive, false);
    assert.deepEqual(rows.get('k1'), { key: 'k1', lastAccessAt: 90000, expiresAt: 500000 });
    assert.deepEqual(rows.get('k2'), { key: 'k2', lastAccessAt: 80000, expiresAt: 600000 });
    assert.deepEqual(rows.get('k3'), { key: 'k3', lastAccessAt: 95000, expiresAt: 700000 });
  });

  it('commits pending deferred touches explicitly via flushPendingTouches before close', async () => {
    const rows = new Map<string, StoredMetadata>([
      ['k1', { key: 'k1', lastAccessAt: 1000, expiresAt: 500000 }],
      ['k2', { key: 'k2', lastAccessAt: 1000, expiresAt: 600000 }],
    ]);
    const harness = installMockIndexedDb(rows);
    const store = new IndexedBlobStore({ name: 'deferred-touch-flush-test' });
    await store.touch('k1', 1000);
    assert.equal(harness.transactions, 1);

    const p1 = store.touchDeferred('k1', 75000);
    const p2 = store.touchDeferred('k2', 85000);
    await store.flushPendingTouches();
    await Promise.all([p1, p2]);

    assert.equal(harness.transactions, 2);
    assert.equal(harness.closed, false);
    assert.equal(rows.get('k1')?.lastAccessAt, 75000);
    assert.equal(rows.get('k2')?.lastAccessAt, 85000);

    // A second flush when idle starts no extra transaction.
    await store.flushPendingTouches();
    assert.equal(harness.transactions, 2);
    store.close();
    assert.equal(harness.closed, true);
  });
});
