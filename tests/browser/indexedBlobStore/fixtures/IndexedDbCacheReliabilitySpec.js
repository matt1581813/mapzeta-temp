import {IndexedBlobStore as IndexedDbCacheStore} from "../../../../src/resource/cache/IndexedBlobStore.js";

/** Opens a test-owned native database version without clearing user data. @param {string} name Isolated test database. @param {number} version Test version. @returns {Promise<IDBDatabase>} Native connection. @private */
async function _openVersion(name, version) {
  return await new Promise((resolve, reject) => {
    const request = indexedDB.open(name, version);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error("Unexpected blocked upgrade"));
  });
}

describe("Core/IndexedDbCacheReliability", function () {
  it("closes on a real versionchange and rejects a newer unknown schema without erasing it", async function () {
    const name = `cache-versionchange-${crypto.randomUUID()}`;
    const store = new IndexedDbCacheStore({ name });
    await store.configure({ enabled: true });
    const native = await _openVersion(name, store._database.version + 1);
    try {
      expect(store._database).toBeUndefined();
      await expectAsync(store.control()).toBeRejectedWith(
        jasmine.objectContaining({ name: "VersionError" }),
      );
      const control = await new Promise((resolve, reject) => {
        const request = native
          .transaction("control")
          .objectStore("control")
          .get("global");
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      expect(control.enabled).toBeTrue();
    } finally {
      native.close();
      store.close();
    }
  });

  it("retires a late open after close instead of leaking its connection", async function () {
    const store = new IndexedDbCacheStore({
      name: `cache-open-close-${crypto.randomUUID()}`,
    });
    const opening = store.control();
    store.close();
    await expectAsync(opening).toBeRejected();
    expect(store._database).toBeUndefined();
  });

  it("rejects an injected blocked open and closes its late success", async function () {
    const request = {};
    spyOn(indexedDB, "open").and.returnValue(request);
    const store = new IndexedDbCacheStore({ name: "injected-no-database" });
    const opening = store.control();
    const rejection = expectAsync(opening).toBeRejectedWithError(/blocked/);
    request.onblocked();
    await rejection;
    const db = { close: jasmine.createSpy("close") };
    request.result = db;
    request.onsuccess();
    expect(db.close).toHaveBeenCalledTimes(1);
    store.close();
  });

  it("aborts an active write without partial metadata or body records", async function () {
    const store = new IndexedDbCacheStore({
      name: `cache-abort-${crypto.randomUUID()}`,
    });
    try {
      await store.configure({ enabled: true });
      await store.register({
        sourceId: "source",
        authPartition: "public",
        contentRevision: "1",
        enabled: true,
      });
      const state = await store.read("source", "key", 1000);
      const signal = new AbortController();
      // Inject cancellation after the transaction installs its abort listener.
      spyOn(store, "_check").and.callFake(() => signal.abort());
      await expectAsync(
        store.put(
          state.ticket,
          {
            blob: new Blob(["accepted"]),
            validatedAt: 1000,
            expiresAt: 2000,
            lastAccessAt: 1000,
          },
          signal.signal,
        ),
      ).toBeRejected();
      expect(await store.stats()).toEqual({ entries: 0, bytes: 0 });
    } finally {
      store.close();
    }
  });

  it("bounds a 32 MiB workload and measures eviction, policy shrink and clear", async function () {
    const store = new IndexedDbCacheStore({
      name: `cache-capacity-${crypto.randomUUID()}`,
    });
    const count = 2048;
    const size = 16384;
    const bytes = new Uint8Array(size);
    crypto.getRandomValues(bytes);
    const blob = new Blob([bytes]);
    const timings = {};
    try {
      await store.configure({
        enabled: true,
        maxBytes: count * size,
        maxEntries: count,
      });
      await store.register({
        sourceId: "source",
        authPartition: "public",
        contentRevision: "1",
        enabled: true,
      });
      let started = performance.now();
      for (let i = 0; i < count + 32; i++) {
        const state = await store.read("source", `key-${i}`, 1000 + i);
        const written = await store.put(state.ticket, {
          blob,
          validatedAt: 1000 + i,
          expiresAt: 100000,
          lastAccessAt: 1000 + i,
        });
        if (!written) {
          throw new Error(`Write rejected at ${i}`);
        }
      }
      timings.writeMs = performance.now() - started;
      expect(await store.stats()).toEqual({
        entries: count,
        bytes: count * size,
      });
      expect((await store.read("source", "key-0", 5000)).entry).toBeUndefined();
      expect(
        (await store.read("source", `key-${count + 31}`, 5000)).fresh,
      ).toBeTrue();
      started = performance.now();
      await store.configure({ maxEntries: 128, maxBytes: 128 * size });
      timings.configureMs = performance.now() - started;
      // Current contract shrinks on the next write, not immediately.
      expect((await store.stats()).entries).toBe(count);
      const ticket = (await store.read("source", "trigger", 5000)).ticket;
      started = performance.now();
      await store.put(ticket, {
        blob,
        validatedAt: 5000,
        expiresAt: 100000,
        lastAccessAt: 5000,
      });
      timings.shrinkOnWriteMs = performance.now() - started;
      expect(await store.stats()).toEqual({ entries: 128, bytes: 128 * size });
      started = performance.now();
      const clear = await store.invalidate();
      timings.clearMs = performance.now() - started;
      expect(clear.deleted).toBe(128);
      expect(await store.stats()).toEqual({ entries: 0, bytes: 0 });
      console.info(
        `CacheCapacity ${JSON.stringify({ entries: count, logicalBytes: count * size, ...timings })}`,
      );
    } finally {
      store.close();
    }
  }, 60000);
});
