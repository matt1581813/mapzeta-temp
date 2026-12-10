import {IndexedBlobStore as IndexedDbCacheStore} from "../../../../src/resource/cache/IndexedBlobStore.js";

describe("Core/IndexedDbCacheStore", function () {
  let store;
  const blob = new Blob(["tile"], { type: "image/png" });
  beforeEach(async function () {
    store = new IndexedDbCacheStore({
      name: `cesium-idb-spec-${crypto.randomUUID()}`,
    });
    await store.configure({ enabled: true, maxBytes: 100, maxEntries: 4 });
    await store.register({
      sourceId: "source",
      authPartition: "public",
      contentRevision: "1",
      enabled: true,
    });
  });
  afterEach(async function () {
    await store.invalidate();
    store.close();
  });
  /** Writes one accepted test entry with a captured transactional ticket. */
  async function put(key, now = 1000, expiresAt = 2000) {
    const state = await store.read("source", key, now);
    await store.put(state.ticket, {
      blob,
      validatedAt: now,
      expiresAt,
      lastAccessAt: now,
    });
    return state.ticket;
  }
  it("uses a fixed expiry and preserves bytes across connections", async function () {
    await put("a");
    expect((await store.read("source", "a", 1999)).fresh).toBeTrue();
    await store.touch("a", 1999);
    expect((await store.read("source", "a", 2000)).fresh).toBeFalse();
    const other = new IndexedDbCacheStore({ name: store._name });
    expect(
      await (await other.read("source", "a", 1500)).entry.blob.text(),
    ).toBe("tile");
    other.close();
  });
  it("issues all fence reads before waiting for any result and joins out-of-order callbacks", function () {
    const requests = [];
    const tx = {
      objectStore(name) {
        return {
          get() {
            const request = {
              result:
                name === "control"
                  ? { enabled: true, epoch: 2 }
                  : name === "sources"
                    ? { enabled: true, epoch: 3, policyEpoch: 4 }
                    : 5,
            };
            requests.push(request);
            return request;
          },
        };
      },
    };
    const finish = jasmine.createSpy("finish");
    store._check(
      tx,
      {
        sourceId: "source",
        key: "a",
        controlEpoch: 2,
        sourceEpoch: 3,
        policyEpoch: 4,
        keyEpoch: 5,
      },
      finish,
    );
    expect(requests.length).toBe(3);
    requests[2].onsuccess();
    requests[0].onsuccess();
    expect(finish).not.toHaveBeenCalled();
    requests[1].onsuccess();
    expect(finish).toHaveBeenCalledOnceWith(
      true,
      { ...IndexedDbCacheStore.defaults(), enabled: true, epoch: 2 },
      { enabled: true, epoch: 3, policyEpoch: 4 },
    );
  });
  it("starts Blob and fence reads together but never exposes speculative stale bytes", async function () {
    const requests = [];
    const deferred = Promise.withResolvers();
    const done = jasmine.createSpy("snapshot").and.callFake(deferred.resolve);
    const tx = {
      objectStore(name) {
        return {
          get() {
            const request = {
              result:
                name === "control"
                  ? { enabled: true, epoch: 1, ttlMs: 1000 }
                  : name === "sources"
                    ? { enabled: true, epoch: 2 }
                    : name === "keys"
                      ? 0
                      : name === "bodies"
                        ? blob
                        : {
                            sourceEpoch: 1,
                            keyEpoch: 0,
                            validatedAt: 1000,
                            expiresAt: 2000,
                          },
            };
            requests.push(request);
            return request;
          },
        };
      },
    };
    const transaction = spyOn(store, "_transaction").and.callFake(
      async function (names, mode, action) {
        expect(mode).toBe("readonly");
        action(tx, done);
        return await deferred.promise;
      },
    );
    const reading = store.read("source", "a", 1500);
    expect(requests.length).toBe(5);
    // Native completions may arrive in any order, including bytes first.
    requests[4].onsuccess();
    requests[3].onsuccess();
    requests[2].onsuccess();
    requests[0].onsuccess();
    expect(done).not.toHaveBeenCalled();
    requests[1].onsuccess();
    const state = await reading;
    expect(state.enabled).toBeTrue();
    expect(state.ticket.sourceEpoch).toBe(2);
    expect(state.entry).toBeUndefined();
    expect(state.fresh).toBeUndefined();
    transaction.and.callThrough();
  });
  it("fences writes after disable, clear, source invalidation and key invalidation", async function () {
    for (const operation of ["disable", "clear", "source", "key"]) {
      await store.configure({ enabled: true });
      const ticket = await put("a");
      const other = new IndexedDbCacheStore({ name: store._name });
      if (operation === "disable") {
        await other.configure({ enabled: false });
      }
      if (operation === "clear") {
        await other.invalidate();
      }
      if (operation === "source") {
        await other.invalidate({ sourceId: "source" });
      }
      if (operation === "key") {
        await other.invalidate({ sourceId: "source", keys: ["a"] });
      }
      expect(await store.current(ticket))
        .withContext(operation)
        .toBeFalse();
      expect(
        await store.put(ticket, {
          blob,
          validatedAt: 1000,
          expiresAt: 2000,
          lastAccessAt: 1000,
        }),
      ).toBeFalse();
      other.close();
    }
  });
  it("batches queued checks but never reuses the pre-invalidation transaction", async function () {
    const ticket = await put("a");
    const transactions = spyOn(store, "_transaction").and.callThrough();
    const first = store.current(ticket);
    const queued = Array.from({ length: 32 }, () => store.current(ticket));
    await store.invalidate({ sourceId: "source" });
    expect(await first).toBeTrue();
    expect(await Promise.all(queued)).toEqual(new Array(32).fill(false));
    expect(
      transactions.calls.allArgs().filter((args) => args[1] === "readonly")
        .length,
    ).toBe(2);
  });
  it("admits only one Blob write while fresh invalidation checks bypass queued writes", async function () {
    const ticket = (await store.read("source", "queued", 1000)).ticket;
    const barrier = Promise.withResolvers();
    const original = store._transaction;
    let held = false;
    const transactions = spyOn(store, "_transaction").and.callFake(
      async function (names, mode, action, signal) {
        if (!held && mode === "readwrite" && names.includes("bodies")) {
          held = true;
          await barrier.promise;
        }
        return await original.call(this, names, mode, action, signal);
      },
    );
    const entry = {
      blob,
      validatedAt: 1000,
      expiresAt: 2000,
      lastAccessAt: 1000,
    };
    const first = store.put(ticket, entry);
    const second = store.put(ticket, entry);
    expect(transactions.calls.count()).toBe(1);
    // These operations must complete while the first write is still held.
    expect(await store.current(ticket)).toBeTrue();
    await store.invalidate({ sourceId: "source" });
    expect(await store.current(ticket)).toBeFalse();
    barrier.resolve();
    expect(await first).toBeFalse();
    expect(await second).toBeFalse();
    expect((await store.stats()).entries).toBe(0);
  });
  it("does not let an aborted write poison later admission", async function () {
    const ticket = (await store.read("source", "live", 1000)).ticket;
    const entry = {
      blob,
      validatedAt: 1000,
      expiresAt: 2000,
      lastAccessAt: 1000,
    };
    const aborter = new AbortController();
    aborter.abort();
    const rejected = store.put(ticket, entry, aborter.signal);
    const live = store.put(ticket, entry);
    await expectAsync(rejected).toBeRejected();
    expect(await live).toBeTrue();
    expect(store._putTail).toBeUndefined();
    expect((await store.stats()).entries).toBe(1);
  });
  it("queues access accounting with Blob writes without blocking fresh fences", async function () {
    const ticket = await put("a");
    const barrier = Promise.withResolvers();
    const original = store._transaction;
    let held = false;
    const transactions = spyOn(store, "_transaction").and.callFake(
      async function (names, mode, action, signal) {
        if (!held && mode === "readwrite") {
          held = true;
          await barrier.promise;
        }
        return await original.call(this, names, mode, action, signal);
      },
    );
    const first = store.touch("a", 62000);
    const next = store.touch("a", 62001);
    const write = store.put(ticket, {
      blob,
      validatedAt: 1000,
      expiresAt: 2000,
      lastAccessAt: 1000,
    });
    expect(transactions.calls.count()).toBe(1);
    expect(await store.current(ticket)).toBeTrue();
    await store.invalidate({ sourceId: "source" });
    expect(await store.current(ticket)).toBeFalse();
    barrier.resolve();
    await Promise.all([first, next]);
    expect(await write).toBeFalse();
    expect(await store.stats()).toEqual({ entries: 0, bytes: 0 });
    expect(store._putTail).toBeUndefined();
  });
  it("does not inspect eviction order when the transactional budget fits", function () {
    const recent = { key: "a", size: 4 };
    Object.defineProperty(recent, "lastAccessAt", {
      get() {
        throw new Error("unneeded sort");
      },
    });
    Object.defineProperty(recent, "expiresAt", {
      get() {
        throw new Error("unneeded sort");
      },
    });
    expect(
      store._selectEvictionVictims(
        [recent],
        "b",
        4,
        undefined,
        undefined,
        { maxBytes: 8, maxEntries: 2 },
        1000,
      ),
    ).toEqual([]);
  });
  it("collects fresh usage with one bulk metadata request and no Blob or cursor reads", async function () {
    await put("a");
    await put("b");
    const cursor = spyOn(
      IDBObjectStore.prototype,
      "openCursor",
    ).and.callThrough();
    const get = spyOn(IDBObjectStore.prototype, "get").and.callThrough();
    const all = spyOn(IDBObjectStore.prototype, "getAll").and.callThrough();
    expect(await store.stats()).toEqual({ entries: 2, bytes: 8 });
    expect(all).toHaveBeenCalledTimes(1);
    expect(get).not.toHaveBeenCalled();
    expect(cursor).not.toHaveBeenCalled();
  });
  it("updates due access time without extending expiry and recovers from a failed touch", async function () {
    await put("a", 1000, 100000);
    const original = store._transaction;
    let fail = true;
    spyOn(store, "_transaction").and.callFake(async function (...args) {
      if (fail) {
        fail = false;
        throw new Error("injected touch failure");
      }
      return await original.call(this, ...args);
    });
    const rejected = store.touch("a", 62000);
    const accepted = store.touch("a", 63000);
    await expectAsync(rejected).toBeRejectedWithError("injected touch failure");
    await accepted;
    const state = await store.read("source", "a", 64000);
    expect(state.entry.lastAccessAt).toBe(63000);
    expect(state.entry.expiresAt).toBe(100000);
    expect(state.entry.validatedAt).toBe(1000);
    await store.touch("a", 64000);
    expect((await store.read("source", "a", 64000)).entry.lastAccessAt).toBe(
      63000,
    );
  });
  it("does not resurrect expired data on TTL extension and respects shortened TTL", async function () {
    await put("a", 1000, 2000);
    await store.configure({ ttlMs: 100000 });
    expect((await store.read("source", "a", 2001)).fresh).toBeFalse();
    await store.configure({ ttlMs: 10 });
    expect((await store.read("source", "a", 1011)).fresh).toBeFalse();
    expect((await store.read("source", "a", 999)).fresh).toBeFalse();
    await store.configure({ ttlMs: 100000 });
    expect((await store.read("source", "a", 1011)).fresh).toBeFalse();
  });
  it("enforces entry/byte budgets and independent source/key invalidation", async function () {
    await store.configure({ maxBytes: 8, maxEntries: 2 });
    await put("a", 1000);
    await put("b", 1001);
    await put("c", 1002);
    expect(await store.stats()).toEqual({ entries: 2, bytes: 8 });
    expect((await store.read("source", "a", 1500)).entry).toBeUndefined();
    await store.invalidate({ sourceId: "source", keys: ["b"] });
    expect((await store.read("source", "c", 1500)).fresh).toBeTrue();
    expect(await store.stats()).toEqual({ entries: 1, bytes: 4 });
  });
  it("rejects stale version comparison without reverting the current revision", async function () {
    const initial = await store.source("source");
    await store.invalidate({
      sourceId: "source",
      revision: "new",
      expectedEpoch: initial.epoch,
    });
    expect(
      (
        await store.invalidate({
          sourceId: "source",
          revision: "old",
          expectedEpoch: initial.epoch,
        })
      ).applied,
    ).toBeFalse();
    expect((await store.source("source")).contentRevision).toBe("new");
  });
  it("keeps replacement accounting and expired-first stable LRU eviction", async function () {
    await store.configure({ maxEntries: 3, maxBytes: 12 });
    await put("fresh-old", 1000, 10000);
    await put("expired", 1100, 1200);
    await put("fresh-new", 1200, 10000);
    // Replacing an existing key must not count its old bytes or evict a peer.
    await put("fresh-new", 1300, 10000);
    expect(await store.stats()).toEqual({ entries: 3, bytes: 12 });
    expect((await store.read("source", "expired", 1300)).entry).toBeDefined();
    await put("incoming", 1400, 10000);
    expect((await store.read("source", "expired", 1500)).entry).toBeUndefined();
    expect((await store.read("source", "fresh-old", 1500)).fresh).toBeTrue();
    await store.configure({ maxBytes: 8 });
    await put("incoming", 1600, 10000);
    expect(await store.stats()).toEqual({ entries: 2, bytes: 8 });
    expect(
      (await store.read("source", "fresh-old", 1700)).entry,
    ).toBeUndefined();
  });
  it("retains key-order ties and only clamps the selected source", async function () {
    await store.configure({ maxEntries: 2 });
    await put("b", 1000, 10000);
    await put("a", 1000, 10000);
    await put("c", 1100, 10000);
    expect((await store.read("source", "a", 1200)).entry).toBeUndefined();
    expect((await store.read("source", "b", 1200)).fresh).toBeTrue();
    await store.register({
      sourceId: "other",
      authPartition: "public",
      enabled: true,
      contentRevision: "1",
    });
    const ticket = (await store.read("other", "other-key", 1000)).ticket;
    await store.configure({ maxEntries: 4 });
    const current = (await store.read("other", "other-key", 1000)).ticket;
    expect(await store.current(ticket)).toBeFalse();
    await store.put(current, {
      blob,
      validatedAt: 1000,
      expiresAt: 10000,
      lastAccessAt: 1000,
    });
    await store.configureSource("source", { ttlMs: 10 });
    expect((await store.read("source", "b", 1200)).fresh).toBeFalse();
    expect((await store.read("other", "other-key", 1200)).fresh).toBeTrue();
    await store.configureSource("source", { ttlMs: 100000 });
    expect((await store.read("source", "b", 1200)).fresh).toBeFalse();
  });
  it("enforces a shared budget across simultaneous connections", async function () {
    await store.configure({ maxEntries: 2, maxBytes: 8 });
    const other = new IndexedDbCacheStore({ name: store._name });
    try {
      const a = (await store.read("source", "a", 1000)).ticket;
      const b = (await other.read("source", "b", 1000)).ticket;
      const c = (await other.read("source", "c", 1000)).ticket;
      const entry = {
        blob,
        validatedAt: 1000,
        expiresAt: 2000,
        lastAccessAt: 1000,
      };
      expect(
        await Promise.all([
          store.put(a, entry),
          other.put(b, entry),
          other.put(c, entry),
        ]),
      ).toEqual([true, true, true]);
      expect(await store.stats()).toEqual({ entries: 2, bytes: 8 });
      expect((await store.read("source", "c", 1500)).fresh).toBeTrue();
    } finally {
      other.close();
    }
  });
  it("fences cancellation before the write transaction and permission races", async function () {
    const state = await store.read("source", "cancel", 1000);
    const controller = new AbortController();
    controller.abort();
    await expectAsync(
      store.put(
        state.ticket,
        { blob, validatedAt: 1000, expiresAt: 2000, lastAccessAt: 1000 },
        controller.signal,
      ),
    ).toBeRejected();
    expect((await store.stats()).entries).toBe(0);
    await expectAsync(
      store.register({
        sourceId: "source",
        authPartition: "other",
        contentRevision: "1",
        enabled: true,
      }),
    ).toBeRejected();
    expect((await store.source("source")).authPartition).toBe("public");
  });
});
