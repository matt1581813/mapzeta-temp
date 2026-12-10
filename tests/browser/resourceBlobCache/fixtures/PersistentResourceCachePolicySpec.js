import {ResourceBlobCache as PersistentResourceCache} from "../../../../src/resource/cache/ResourceBlobCache.js";
import Resource from "../transportSeam.js";

describe("Core/PersistentResourceCache", function () {
  let manager, provider, original, calls, headers, status;
  beforeEach(async function () {
    manager = new PersistentResourceCache({
      applicationId: "spec",
      partitionId: crypto.randomUUID(),
    });
    await manager.configure({
      enabled: true,
      maxBytes: 1000,
      maxEntries: 20,
      ttlMs: 86400000,
    });
    await manager.registerSource({
      sourceId: "source",
      authPartition: "public",
      contentRevision: "1",
    });
    // Core exposes a source binding; installing it on a provider is Scene work.
    provider = { _persistentCache: manager.createSourceBinding("source") };
    original = Resource._Implementations.fetch;
    calls = 0;
    headers = { "cache-control": "max-age=3600", etag: "one" };
    status = 200;
    Resource._Implementations.fetch = async function (options) {
      calls++;
      return options.includeResponseMetadata
        ? { body: new Blob(["image"]), headers, status }
        : new Blob(["image"]);
    };
  });
  afterEach(async function () {
    await manager.getStats();
    await manager.clear();
    manager.destroy();
    Resource._Implementations.fetch = original;
  });
  it("does not persist until the original discard gate accepts bytes", async function () {
    const image = await provider._persistentCache.request({
      url: "https://example.invalid/a",
      method: "GET",
      responseType: "blob",
    });
    expect((await manager.getStats()).entries).toBe(0);
    provider._persistentCache.reject(image);
    provider._persistentCache.accept(image);
    expect((await manager.getStats()).entries).toBe(0);
    const valid = await provider._persistentCache.request({
      url: "https://example.invalid/a",
      method: "GET",
      responseType: "blob",
    });
    provider._persistentCache.accept(valid);
    expect((await manager.getStats()).entries).toBe(1);
    await provider._persistentCache.request({
      url: "https://example.invalid/a",
      method: "GET",
      responseType: "blob",
    });
    expect(calls).toBe(2);
    expect((await manager.getStats()).hits).toBe(1);
  });
  it("honours no-store, no-cache and cancels before a cache hit", async function () {
    headers = { "cache-control": "no-store" };
    const first = await provider._persistentCache.request({
      url: "https://example.invalid/a",
    });
    provider._persistentCache.accept(first);
    expect((await manager.getStats()).entries).toBe(0);
    headers = { "cache-control": "no-cache", etag: "one" };
    const second = await provider._persistentCache.request({
      url: "https://example.invalid/a",
    });
    provider._persistentCache.accept(second);
    await manager.getStats();
    status = 304;
    const third = await provider._persistentCache.request({
      url: "https://example.invalid/a",
    });
    expect(await third.text()).toBe("image");
    expect((await manager.getStats()).revalidated).toBe(1);
    const controller = new AbortController();
    controller.abort();
    await expectAsync(
      provider._persistentCache.request({
        url: "https://example.invalid/a",
        signal: controller.signal,
      }),
    ).toBeRejected();
  });
  it("skips recent-hit touch transactions without skipping fresh validity checks", async function () {
    const options = { url: "https://example.invalid/recent" };
    const image = await provider._persistentCache.request(options);
    provider._persistentCache.accept(image);
    await manager.getStats();
    const touch = spyOn(manager._store, "touch").and.callThrough();
    const current = spyOn(manager._store, "current").and.callThrough();
    const hit = await provider._persistentCache.request(options);
    expect(await hit.text()).toBe("image");
    expect(touch).not.toHaveBeenCalled();
    expect(current).toHaveBeenCalled();
    await manager.invalidate({ sourceId: "source" });
    expect(await provider._persistentCache.current(hit)).toBeFalse();
  });
  it("rejects session policies and permission aliasing", async function () {
    await expectAsync(manager.configure({ mode: "session" })).toBeRejected();
    await expectAsync(
      manager.registerSource({
        sourceId: "source",
        authPartition: "other-user",
        contentRevision: "1",
      }),
    ).toBeRejected();
  });
  it("never admits a downloaded blob after invalidation", async function () {
    const image = await provider._persistentCache.request({
      url: "https://example.invalid/a",
    });
    await manager.invalidate({ sourceId: "source" });
    provider._persistentCache.accept(image);
    expect((await manager.getStats()).entries).toBe(0);
    expect(await provider._persistentCache.current(image)).toBeFalse();
  });
  it("rejects failed invalidation and blocks local cached reuse until recovery", async function () {
    const image = await provider._persistentCache.request({
      url: "https://example.invalid/revoke",
    });
    provider._persistentCache.accept(image);
    await manager.getStats();
    const invalidate = spyOn(manager._store, "invalidate").and.throwError(
      "Injected revocation failure",
    );
    await expectAsync(
      manager.invalidate({ sourceId: "source" }),
    ).toBeRejected();
    expect(await provider._persistentCache.current(image)).toBeFalse();
    const before = calls;
    expect(
      await (
        await provider._persistentCache.request({
          url: "https://example.invalid/revoke",
        })
      ).text(),
    ).toBe("image");
    expect(calls).toBe(before + 1);
    invalidate.and.callThrough();
    expect(
      (await manager.invalidate({ sourceId: "source" })).applied,
    ).toBeTrue();
  });
  it("retries quota once and degrades storage failure without losing network bytes", async function () {
    const put = manager._store.put.bind(manager._store);
    const injected = spyOn(manager._store, "put").and.callFake(async function (
      ...args
    ) {
      if (injected.calls.count() === 1) {
        throw new DOMException(
          "Injected quota exhaustion",
          "QuotaExceededError",
        );
      }
      return await put(...args);
    });
    const image = await provider._persistentCache.request({
      url: "https://example.invalid/quota",
    });
    provider._persistentCache.accept(image);
    const stats = await manager.getStats();
    expect(injected.calls.count()).toBe(2);
    expect(stats.quotaErrors).toBe(1);
    expect(stats.entries).toBe(1);
    injected.and.callFake(async function () {
      throw new DOMException(
        "Injected persistent quota exhaustion",
        "QuotaExceededError",
      );
    });
    const second = await provider._persistentCache.request({
      url: "https://example.invalid/quota2",
    });
    provider._persistentCache.accept(second);
    expect((await manager.getStats()).storageErrors).toBe(1);
    expect(injected.calls.count()).toBe(4);
    expect(await second.text()).toBe("image");
  });
  it("updates source policy and fences pending writes without clearing existing bytes", async function () {
    const image = await provider._persistentCache.request({
      url: "https://example.invalid/policy",
    });
    await manager.configureSource("source", { enabled: false, ttlMs: 100 });
    provider._persistentCache.accept(image);
    expect((await manager.getStats()).entries).toBe(0);
    expect(await provider._persistentCache.current(image)).toBeFalse();
    await manager.configureSource("source", { enabled: true });
    const fresh = await provider._persistentCache.request({
      url: "https://example.invalid/policy",
    });
    provider._persistentCache.accept(fresh);
    expect((await manager.getStats()).entries).toBe(1);
    await manager.configure({ enabled: false });
    expect((await manager.getStats()).entries).toBe(1);
    const read = spyOn(manager._store, "readPath").and.throwError(
      "Injected storage failure",
    );
    expect(
      await (
        await provider._persistentCache.request({
          url: "https://example.invalid/online",
        })
      ).text(),
    ).toBe("image");
    expect(read).toHaveBeenCalled();
  });
});
