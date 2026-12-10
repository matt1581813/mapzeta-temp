import {ResourceBlobCache as PersistentResourceCache} from "../../../../src/resource/cache/ResourceBlobCache.js";
import Resource from "../transportSeam.js";

/** Returns one real store-ticket-shaped identity for controlled cache misses.
 * @returns {{sourceId:string,key:string,controlEpoch:number,sourceEpoch:number,
 * policyEpoch:number,keyEpoch:number}} Original fence fields, not a new schema.
 * @private */
function _ticket() {
  return {
    sourceId: "source",
    key: "tile-key",
    controlEpoch: 0,
    sourceEpoch: 0,
    policyEpoch: 0,
    keyEpoch: 0,
  };
}

/** Returns the same immutable imagery transport identity for every subscriber.
 * @param {AbortSignal} [signal] Independent subscriber cancellation.
 * @returns {object} Native Blob transport with explicit imagery key.
 * @private */
function _options(signal) {
  return {
    url: "https://imagery.invalid/tile.png",
    responseType: "blob",
    shareKey: "source/tile",
    includeResponseMetadata: true,
    signal,
  };
}

/** Settles a held production transport with content-distinguishable bytes.
 * @param {{resolve:Function}} operation Held native transport.
 * @param {string} content Independent fixture content.
 * @returns {void} Resumes all subscribers of that exact transport.
 * @private */
function _release(operation, content) {
  operation.resolve({
    body: new Blob([content], { type: "image/png" }),
    status: 200,
    headers: { "content-type": "image/png" },
  });
}

/** Checks one new original ticket boundary against an older held response.
 * @param {PersistentResourceCache} cache Production owner under test.
 * @param {object[]} operations Observed transport operations, not cached state.
 * @param {object} changed Changed original ticket fields.
 * @returns {Promise<void>} Independent bytes and retirement assertions.
 * @private */
async function _assertIsolation(cache, operations, changed) {
  const first = cache._fetchNetwork("source", _options(), _ticket());
  const second = cache._fetchNetwork("source", _options(), changed);
  expect(operations.length).toBe(2);
  _release(operations[1], "new-generation");
  const b = await second;
  expect(await b.body.text()).toBe("new-generation");
  expect(cache._inflight.size).toBe(1);
  _release(operations[0], "old-generation");
  const a = await first;
  expect(await a.body.text()).toBe("old-generation");
  expect(cache._inflight.size).toBe(0);
}

describe("Core/PersistentResourceCache in-flight transactional fences", function () {
  let cache, originalFetch, operations;
  beforeEach(function () {
    cache = new PersistentResourceCache({
      applicationId: "inflight-spec",
      partitionId: "cpu-only",
    });
    operations = [];
    originalFetch = Resource._Implementations.fetch;
    // This is only the transport seam. Sharing, cloning, cancellation and
    // receipt association remain in the actual Core owner under test.
    Resource._Implementations.fetch = function (options) {
      return new Promise((resolve, reject) => {
        operations.push({ options, resolve, reject });
        options.signal?.addEventListener(
          "abort",
          () => reject(new DOMException("Cancelled", "AbortError")),
          { once: true },
        );
      });
    };
  });
  afterEach(function () {
    cache.destroy();
    Resource._Implementations.fetch = originalFetch;
  });

  it("shares an equal-ticket download while retaining independent Blob identities", async function () {
    const first = cache._fetchNetwork("source", _options(), _ticket());
    const second = cache._fetchNetwork("source", _options(), _ticket());
    expect(operations.length).toBe(1);
    _release(operations[0], "same-generation");
    const [a, b] = await Promise.all([first, second]);
    expect(a.body).not.toBe(b.body);
    expect(await a.body.text()).toBe("same-generation");
    expect(await b.body.text()).toBe("same-generation");
    expect(cache._inflight.size).toBe(0);
  });

  it("isolates a new global epoch while the old response is held", async function () {
    await _assertIsolation(cache, operations, {
      ..._ticket(),
      controlEpoch: 1,
    });
  });
  it("isolates a new source epoch while the old response is held", async function () {
    await _assertIsolation(cache, operations, { ..._ticket(), sourceEpoch: 1 });
  });
  it("isolates a new policy epoch while the old response is held", async function () {
    await _assertIsolation(cache, operations, { ..._ticket(), policyEpoch: 1 });
  });
  it("isolates a new key epoch while the old response is held", async function () {
    await _assertIsolation(cache, operations, { ..._ticket(), keyEpoch: 1 });
  });
  it("isolates a different exact cache key while the old response is held", async function () {
    await _assertIsolation(cache, operations, {
      ..._ticket(),
      key: "different-tile",
    });
  });

  it("never assigns held old bytes to a post-invalidation request receipt", async function () {
    let epoch = 0;
    let wakeRead;
    let readDone = new Promise((resolve) => {
      wakeRead = resolve;
    });
    cache._opening = Promise.resolve({
      async readPath(sourceId, key) {
        const state = {
          enabled: true,
          fresh: false,
          ttlMs: 86400000,
          ticket: { ..._ticket(), sourceId, key, sourceEpoch: epoch },
        };
        wakeRead();
        return state;
      },
      async invalidate() {
        return { applied: true, sourceEpoch: ++epoch };
      },
    });
    const a = cache._request("source", _options());
    await readDone;
    // _request resumes after the read; awaiting the next microtask reaches the
    // existing _fetchNetwork boundary without adding an artificial delay.
    await Promise.resolve();
    expect(operations.length).toBe(1);
    await cache.invalidate({ sourceId: "source" });
    readDone = new Promise((resolve) => {
      wakeRead = resolve;
    });
    const b = cache._request("source", _options());
    await readDone;
    await Promise.resolve();
    expect(operations.length).toBe(2);
    _release(operations[1], "new-generation");
    const newBlob = await b;
    _release(operations[0], "old-generation");
    const oldBlob = await a;
    expect(cache._pending.get(oldBlob).ticket.sourceEpoch).toBe(0);
    expect(cache._pending.get(newBlob).ticket.sourceEpoch).toBe(1);
    expect(await oldBlob.text()).toBe("old-generation");
    expect(await newBlob.text()).toBe("new-generation");
  });

  it("cancels only one same-generation subscriber and aborts after the last one", async function () {
    const a = new AbortController();
    const b = new AbortController();
    const first = cache._fetchNetwork("source", _options(a.signal), _ticket());
    const second = cache._fetchNetwork("source", _options(b.signal), _ticket());
    const caughtFirst = expectAsync(first).toBeRejected();
    const caughtSecond = expectAsync(second).toBeRejected();
    a.abort();
    await caughtFirst;
    expect(operations[0].options.signal.aborted).toBeFalse();
    b.abort();
    await caughtSecond;
    expect(operations[0].options.signal.aborted).toBeTrue();
    expect(cache._inflight.size).toBe(0);
  });

  it("cancels the old generation without aborting its independent replacement", async function () {
    const controller = new AbortController();
    const first = cache._fetchNetwork(
      "source",
      _options(controller.signal),
      _ticket(),
    );
    const second = cache._fetchNetwork("source", _options(), {
      ..._ticket(),
      sourceEpoch: 1,
    });
    const caught = expectAsync(first).toBeRejected();
    controller.abort();
    await caught;
    expect(operations[0].options.signal.aborted).toBeTrue();
    expect(operations[1].options.signal.aborted).toBeFalse();
    _release(operations[1], "replacement");
    expect(await (await second).body.text()).toBe("replacement");
    expect(cache._inflight.size).toBe(0);
  });

  it("does not claim same-generation reuse when no valid store ticket exists", async function () {
    const first = cache._fetchNetwork("source", _options());
    const second = cache._fetchNetwork("source", _options());
    expect(operations.length).toBe(2);
    _release(operations[0], "first");
    _release(operations[1], "second");
    const [a, b] = await Promise.all([first, second]);
    expect(await a.body.text()).toBe("first");
    expect(await b.body.text()).toBe("second");
    expect(cache._inflight.size).toBe(0);
  });
});
