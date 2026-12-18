import { IndexedBlobStore } from '../../../src/resource/cache/IndexedBlobStore.js';

describe('Resource/IndexedBlobStore schema compatibility', function () {
  it('preserves zero policy epoch for earlier version-1 source records', async function () {
    const name = `mapzeta-cache-schema-${crypto.randomUUID()}`,
      store = new IndexedBlobStore({ name });
    let native;
    try {
      await store.configure({ enabled: true });
      await store.register({
        sourceId: 'source',
        authPartition: 'public',
        contentRevision: '1',
        enabled: true,
      });
      native = await new Promise((resolve, reject) => {
        const request = indexedDB.open(name);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      // Version 1 in the original source permits a source record predating policyEpoch.
      await new Promise((resolve, reject) => {
        const tx = native.transaction('sources', 'readwrite'),
          sources = tx.objectStore('sources'),
          request = sources.get('source');
        request.onsuccess = () => {
          const source = request.result;
          delete source.policyEpoch;
          sources.put(source, 'source');
        };
        tx.oncomplete = resolve;
        tx.onabort = () => reject(tx.error);
      });
      const state = await store.read('source', 'key', 1000);
      expect(state.ticket.policyEpoch).toBe(0);
      expect(await store.current(state.ticket)).toBeTrue();
      expect(
        await store.put(state.ticket, {
          blob: new Blob(['schema']),
          validatedAt: 1000,
          expiresAt: 2000,
          lastAccessAt: 1000,
        })
      ).toBeTrue();
      const updated = await store.configureSource('source', { enabled: true });
      expect(updated.policyEpoch).toBe(1);
      expect(await store.current(state.ticket)).toBeFalse();
    } finally {
      native?.close();
      store.close();
    }
  });
});

describe('Resource/IndexedBlobStore transactional usage', function () {
  const payload = (text) => ({
    blob: new Blob([text]),
    validatedAt: 1000,
    expiresAt: 2000,
    lastAccessAt: 1000,
  });
  async function write(store, key, text, source = 'source') {
    const state = await store.read(source, key, 1000);
    expect(await store.put(state.ticket, payload(text))).toBeTrue();
  }

  for (const phase of ['body written', 'transaction committed']) {
    it('settles a real put canceled at ' + phase, async function () {
      const store = new IndexedBlobStore({ name: 'mztt-cancel-' + crypto.randomUUID() });
      const controller = new AbortController();
      const uncaught = [];
      const recordError = (event) => {
        uncaught.push(event.error?.stack ?? event.message);
        event.preventDefault();
      };
      self.addEventListener('error', recordError);
      try {
        await store.configure({ enabled: true });
        await store.register({
          sourceId: 'source',
          authPartition: 'public',
          contentRevision: '1',
          enabled: true,
        });
        await write(store, 'root', 'old');
        const { ticket } = await store.read('source', 'root', 1000);
        if (phase === 'body written') {
          const put = IDBObjectStore.prototype.put;
          spyOn(IDBObjectStore.prototype, 'put').and.callFake(function (...args) {
            const request = put.apply(this, args);
            if (this.name === 'bodies') {
              request.addEventListener('success', () => controller.abort(), { once: true });
            }
            return request;
          });
        } else {
          const db = store._database;
          const transaction = db.transaction.bind(db);
          spyOn(db, 'transaction').and.callFake((...args) => {
            const tx = transaction(...args);
            if (tx.mode === 'readwrite') {
              // Run before the store receives complete, after Chromium has made the write irreversible.
              tx.addEventListener('complete', () => controller.abort(), { once: true });
            }
            return tx;
          });
        }
        const writing = store.put(ticket, payload('replacement'), controller.signal);
        if (phase === 'body written') {
          await expectAsync(writing).toBeRejected();
        } else {
          expect(await writing).toBeTrue();
        }
        expect(controller.signal.aborted).toBeTrue();
        const expected = phase === 'body written' ? 'old' : 'replacement';
        const { entry } = await store.read('source', 'root', 1000);
        expect(await entry.blob.text()).toBe(expected);
        expect(await store.stats()).toEqual({ entries: 1, bytes: expected.length });
        expect(uncaught).toEqual([]);
      } finally {
        self.removeEventListener('error', recordError);
        store.close();
      }
    });
  }

  it('registers one stable model identity and reads its blocks directly across connections', async function () {
    const name = 'mapzeta-model-blocks-' + crypto.randomUUID();
    const a = new IndexedBlobStore({ name });
    const b = new IndexedBlobStore({ name });
    try {
      await a.configure({ enabled: true });
      for (const sourceId of ['source', 'other']) {
        await a.register({ sourceId, authPartition: 'public', contentRevision: '1', enabled: true });
      }
      const path = 'https://example.test/tower/03/tile.mztt';
      const [model, peer] = await Promise.all([
        a.registerModel('source', path, 'v1'),
        b.registerModel('source', path, 'v1'),
      ]);
      expect(peer.id).toBe(model.id);
      expect(model.legacyPaths).toBeFalse();
      expect((await a.registerModel('source', path, 'v2')).id).not.toBe(model.id);
      expect((await a.registerModel('other', path, 'v1')).id).not.toBe(model.id);
      const transactions = spyOn(a, '_transaction').and.callThrough();
      const first = await a.readModelBlock('source', model, 'geometry/3/0/pair', '', 1000);
      expect(transactions.calls.count()).toBe(1);
      expect(await a.put(first.ticket, payload('block'))).toBeTrue();
      const hit = await b.readModelBlock('source', peer, 'geometry/3/0/pair', '', 1001);
      expect(await hit.entry.blob.text()).toBe('block');
      expect((await b.readModelBlock('source', peer, 'geometry/4/0/pair', '', 1001)).entry).toBeUndefined();
      await b.invalidate({ sourceId: 'source', keys: [first.ticket.key] });
      expect(await a.current(first.ticket)).toBeFalse();

      const oldPath = JSON.stringify(['source', 'oldURL', 'range']);
      const legacy = await a.readPath('source', oldPath, 1000);
      expect(await a.put(legacy.ticket, payload('old'))).toBeTrue();
      const upgraded = await b.registerModel('source', path, 'import');
      expect(upgraded.legacyPaths).toBeTrue();
      const recovered = await b.readModelBlock('source', upgraded, 'index/0', oldPath, 1001);
      expect(await recovered.entry.blob.text()).toBe('old');
      expect(recovered.ticket.key).toBe(legacy.ticket.key);
      const migrating = spyOn(b, '_transaction').and.callThrough();
      const oldHit = await b.readModelBlock('source', upgraded, 'index/0', oldPath, 1001);
      expect(migrating.calls.count()).toBe(1);
      expect(await b.current(oldHit.ticket)).toBeTrue();
      const expired = await b.readModelBlock('source', upgraded, 'index/0', oldPath, 2000);
      expect(expired.ticket.key).toBe(upgraded.id + '/index/0');
      expect(await b.put(expired.ticket, payload('new'))).toBeTrue();
      expect(
        await (await a.readModelBlock('source', upgraded, 'index/0', oldPath, 1001)).entry.blob.text()
      ).toBe('new');
    } finally {
      a.close();
      b.close();
    }
  });

  it('keeps a model-block key invalidation within its source even before the first write', async function () {
    const store = new IndexedBlobStore({ name: 'model-scope-' + crypto.randomUUID() });
    try {
      await store.configure({ enabled: true });
      for (const sourceId of ['a', 'b'])
        await store.register({ sourceId, authPartition: 'public', contentRevision: '1', enabled: true });
      const model = await store.registerModel('a', 'https://example.test/tile', 'v1');
      const read = await store.readModelBlock('a', model, 'root', '', 1000);
      await store.invalidate({ sourceId: 'b', keys: [read.ticket.key] });
      expect(await store.current(read.ticket)).toBeTrue();
      expect(await store.put(read.ticket, payload('A'))).toBeTrue();
      expect((await store.read('b', read.ticket.key, 1000)).entry).toBeUndefined();
      expect(await (await store.read('a', read.ticket.key, 1000)).entry.blob.text()).toBe('A');
    } finally {
      store.close();
    }
  });

  it('revokes an already borrowed legacy block when its direct model key is invalidated', async function () {
    const store = new IndexedBlobStore({ name: 'model-fence-' + crypto.randomUUID() });
    try {
      await store.configure({ enabled: true });
      await store.register({ sourceId: 'a', authPartition: 'public', contentRevision: '1', enabled: true });
      const path = JSON.stringify(['a', 'old-range']);
      const legacy = await store.readPath('a', path, 1000);
      await store.put(legacy.ticket, payload('bytes'));
      const model = await store.registerModel('a', 'https://example.test/tile', 'v1');
      const hit = await store.readModelBlock('a', model, 'root', path, 1000);
      expect(hit.fresh).toBeTrue();
      await store.invalidate({ sourceId: 'a', keys: [model.id + '/root'] });
      expect(await store.current(hit.ticket)).toBeFalse();
      expect(await store.put(hit.ticket, payload('late'))).toBeFalse();
      expect((await store.readModelBlock('a', model, 'root', path, 1000)).entry).toBeUndefined();
    } finally {
      store.close();
    }
  });

  it('removes just the requested keys and preserves the usage total for the next write', async function () {
    const store = new IndexedBlobStore({ name: 'model-point-clear-' + crypto.randomUUID() });
    try {
      await store.configure({ enabled: true, maxBytes: 20 });
      await store.register({
        sourceId: 'source',
        authPartition: 'public',
        contentRevision: '1',
        enabled: true,
        category: 'model',
      });
      await write(store, 'keep', '123');
      await write(store, 'drop', '1234');
      const cursor = spyOn(IDBObjectStore.prototype, 'openCursor').and.callThrough();
      const scan = spyOn(IDBObjectStore.prototype, 'getAll').and.callThrough();
      const result = await store.invalidate({ sourceId: 'source', keys: ['drop', 'drop', 'missing'] });
      expect(result.deleted).toBe(1);
      await write(store, 'new', '56');
      expect(cursor).not.toHaveBeenCalled();
      expect(scan).not.toHaveBeenCalled();
      expect(await store.stats()).toEqual({ entries: 2, bytes: 5 });
      expect((await store.read('source', 'drop', 1000)).ticket.keyEpoch).toBe(1);
    } finally {
      store.close();
    }
  });

  it('issues a cold ticket at registration and reads bytes if another connection wins registration', async function () {
    const name = 'mapzeta-path-registration-' + crypto.randomUUID();
    const a = new IndexedBlobStore({ name });
    const b = new IndexedBlobStore({ name });
    try {
      await a.configure({ enabled: true });
      await a.register({
        sourceId: 'source',
        authPartition: 'public',
        contentRevision: '1',
        enabled: true,
        ttlMs: 750,
      });
      const transactions = spyOn(a, '_transaction').and.callThrough();
      const cold = await a.readPath('source', 'new', 1000);
      expect(transactions.calls.allArgs().map(([names, mode]) => [names, mode])).toEqual([
        [['paths'], 'readonly'],
        [['control', 'sources', 'paths'], 'readwrite'],
      ]);
      expect(cold.ttlMs).toBe(750);
      expect(cold).toEqual(await b.read('source', cold.ticket.key, 1000));
      await b.invalidate({ sourceId: 'source', keys: [cold.ticket.key] });
      expect(await a.put(cold.ticket, payload('old'))).toBeFalse();

      // Let the peer commit bytes precisely between the first connection's miss and its registration.
      let peerKey;
      transactions.and.callFake(async (...args) => {
        const result = await transactions.and.originalFn.apply(a, args);
        if (args[0].length === 1 && args[0][0] === 'paths') {
          const peer = await b.readPath('source', 'race', 1000);
          peerKey = peer.ticket.key;
          expect(await b.put(peer.ticket, payload('peer'))).toBeTrue();
        }
        return result;
      });
      const winner = await a.readPath('source', 'race', 1000);
      expect(winner.ticket.key).toBe(peerKey);
      expect(winner.fresh).toBeTrue();
      expect(await winner.entry.blob.text()).toBe('peer');
    } finally {
      a.close();
      b.close();
    }
  });

  for (const version of [2, 3]) {
    it(`adopts a populated v${version} store, its numeric key epoch and existing bytes`, async function () {
      const name = 'mapzeta-usage-v2-' + crypto.randomUUID();
      const seed = await new Promise((resolve, reject) => {
        const req = indexedDB.open(name, version);
        req.onupgradeneeded = () => {
          const db = req.result;
          db.createObjectStore('control').put(
            { ...IndexedBlobStore.defaults(), enabled: true, maxBytes: 8 },
            'global'
          );
          db.createObjectStore('sources').put(
            {
              sourceId: 'source',
              authPartition: 'public',
              contentRevision: '1',
              enabled: true,
              epoch: 0,
              category: 'model',
            },
            'source'
          );
          db.createObjectStore('keys').put(7, 'old');
          if (version === 3)
            db.createObjectStore('usage').put({ entries: 1, bytes: 6, categories: { model: 6 } }, 'global');
          const m = db.createObjectStore('metadata', { keyPath: 'key' });
          m.createIndex('source', 'sourceId');
          m.put({
            sourceId: 'source',
            key: 'old',
            size: 6,
            category: 'model',
            controlEpoch: 0,
            sourceEpoch: 0,
            keyEpoch: 7,
            policyEpoch: 0,
            validatedAt: 1000,
            expiresAt: 2000,
            lastAccessAt: 999,
          });
          db.createObjectStore('bodies').put(new Blob(['oldold']), 'old');
          const paths = db.createObjectStore('paths', { keyPath: ['sourceId', 'path'] });
          paths.createIndex('id', 'id', { unique: true });
          paths.add({ sourceId: 'source', path: 'tile', id: 'old' });
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      seed.close();
      const store = new IndexedBlobStore({ name });
      try {
        const old = await store.readPath('source', 'tile', 1000);
        expect(old.ticket.key).toBe('old');
        expect(old.ticket.keyEpoch).toBe(7);
        await store.register({
          sourceId: 'other',
          authPartition: 'public',
          contentRevision: '1',
          enabled: true,
        });
        await store.invalidate({ sourceId: 'other', keys: ['old'] });
        expect(await store.current(old.ticket)).toBeTrue();
        expect((await store.read('other', 'old', 1000)).ticket.keyEpoch).toBe(8);
        expect(await old.entry.blob.text()).toBe('oldold');
        await write(store, 'new', '1234');
        expect(await store.stats()).toEqual({ entries: 1, bytes: 4 });
        expect((await store.readPath('source', 'tile', 1000)).entry).toBeUndefined();
      } finally {
        store.close();
      }
    });
  }

  it('shares usage across connections and retains category budgets after replacement, invalidation and prune', async function () {
    const name = 'mapzeta-usage-peer-' + crypto.randomUUID();
    const a = new IndexedBlobStore({ name }),
      b = new IndexedBlobStore({ name });
    try {
      await a.configure({ enabled: true, maxBytes: 12, categories: { model: { maxBytes: 8 } } });
      for (const [sourceId, category] of [
        ['source', 'model'],
        ['terrain', 'terrain'],
      ]) {
        await a.register({
          sourceId,
          category,
          authPartition: 'public',
          contentRevision: '1',
          enabled: true,
        });
      }
      await Promise.all([write(a, 'a', '1234'), write(b, 'b', '1234')]);
      await write(a, 't', '1234', 'terrain');
      await write(b, 'b', '123456');
      expect((await a.read('source', 'a', 1000)).entry).toBeUndefined();
      expect(await a.stats()).toEqual({ entries: 2, bytes: 10 });
      await a.invalidate({ sourceId: 'source', keys: ['b'] });
      await write(b, 'c', '12345678');
      expect(await b.stats()).toEqual({ entries: 2, bytes: 12 });
      await a.prune(3000);
      await write(b, 'c', '12345678');
      expect(await b.stats()).toEqual({ entries: 1, bytes: 8 });
    } finally {
      a.close();
      b.close();
    }
  });

  it('falls back to lock-scoped exclusive OPFS when readwrite-unsafe is unavailable and stays multi-connection safe', async function () {
    const proto = FileSystemFileHandle.prototype;
    const originalCreate = proto.createSyncAccessHandle;
    if (typeof originalCreate !== 'function') {
      pending('OPFS sync access handles are unavailable in this runtime.');
      return;
    }
    const name = 'mapzeta-exclusive-opfs-' + crypto.randomUUID();
    // Emulate Safari 15.2+ / Firefox 111+ / Chromium 108-120 where mode: 'readwrite-unsafe' is rejected.
    spyOn(proto, 'createSyncAccessHandle').and.callFake(function (options) {
      if (options?.mode === 'readwrite-unsafe') {
        return Promise.reject(new TypeError('Unsupported sync access handle mode.'));
      }
      return originalCreate.call(this);
    });
    const a = new IndexedBlobStore({ name });
    const b = new IndexedBlobStore({ name });
    try {
      await a.configure({ enabled: true });
      await a.register({
        sourceId: 'source',
        authPartition: 'public',
        contentRevision: '1',
        enabled: true,
        category: 'model',
      });
      const [modelA, modelB] = await Promise.all([
        a.registerModel('source', 'https://example.test/exclusive/tile.mztt', 'v1'),
        b.registerModel('source', 'https://example.test/exclusive/tile.mztt', 'v1'),
      ]);
      const reads = await Promise.all(
        Array.from({ length: 16 }, (_, i) => a.readModelBlock('source', modelA, `page/${i}`, '', 1000))
      );
      const written = await Promise.all(
        reads.map((r, i) => a.put(r.ticket, payload(`exclusive-block-${i}`)))
      );
      expect(written.every(Boolean)).toBeTrue();
      expect(a._opfsMode).toBe('exclusive-scoped');
      expect(a._database.version).toBe(6);

      // Peer connection reads all 16 blocks concurrently through exclusive-scoped OPFS without lock errors.
      const peerHits = await Promise.all(
        Array.from({ length: 16 }, (_, i) => b.readModelBlock('source', modelB, `page/${i}`, '', 1001, true))
      );
      expect(b._opfsMode).toBe('exclusive-scoped');
      for (let i = 0; i < 16; i++) {
        expect(peerHits[i].fresh).toBeTrue();
        expect(peerHits[i].entry.packFile).toBe('partition.pack');
        expect(new TextDecoder().decode(peerHits[i].entry.blob)).toBe(`exclusive-block-${i}`);
      }

      // Cross-connection write + invalidation stay coherent under exclusive-scoped handles.
      const extra = await b.readModelBlock('source', modelB, 'page/extra', '', 1002);
      expect(await b.put(extra.ticket, payload('from-peer'))).toBeTrue();
      const seenByA = await a.readModelBlock('source', modelA, 'page/extra', '', 1003, true);
      expect(seenByA.fresh).toBeTrue();
      expect(new TextDecoder().decode(seenByA.entry.blob)).toBe('from-peer');
    } finally {
      a.close();
      b.close();
    }
  });

  it('coalesces concurrent model-block puts into one transaction with isolated per-item abort, fence and LRU eviction', async function () {
    const name = 'mapzeta-batch-put-' + crypto.randomUUID();
    const store = new IndexedBlobStore({ name });
    try {
      await store.configure({ enabled: true });
      await store.register({
        sourceId: 'source',
        authPartition: 'public',
        contentRevision: '1',
        enabled: true,
        category: 'model',
      });
      const model = await store.registerModel('source', 'https://example.test/batch/tile.mztt', 'v1');
      const reads = await Promise.all(
        Array.from({ length: 24 }, (_, i) => store.readModelBlock('source', model, `b/${i}`, '', 1000))
      );

      const rawTxSpy = spyOn(store, '_rawTransaction').and.callThrough();
      const results = await store.putBatch(
        reads.map((r, i) => ({ ticket: r.ticket, entry: payload(`chunk-${i.toString().padStart(2, '0')}`) }))
      );
      expect(results.every(Boolean)).toBeTrue();
      const readwriteCalls = rawTxSpy.calls.allArgs().filter(([, mode]) => mode === 'readwrite');
      expect(readwriteCalls.length).toBe(1);

      const verify = await Promise.all(
        Array.from({ length: 24 }, (_, i) => store.readModelBlock('source', model, `b/${i}`, '', 1001, true))
      );
      for (let i = 0; i < 24; i++) {
        expect(verify[i].fresh).toBeTrue();
        expect(new TextDecoder().decode(verify[i].entry.blob)).toBe(`chunk-${i.toString().padStart(2, '0')}`);
      }

      // Isolated per-item abort and stale ticket inside one batch must not poison valid siblings.
      const mixedReads = await Promise.all(
        Array.from({ length: 5 }, (_, i) => store.readModelBlock('source', model, `mix/${i}`, '', 1000))
      );
      await store.invalidate({ sourceId: 'source', keys: [mixedReads[1].ticket.key] });
      const aborted = new AbortController();
      aborted.abort();
      const settled = await Promise.allSettled([
        store.put(mixedReads[0].ticket, payload('ok-0')),
        store.put(mixedReads[1].ticket, payload('stale-1')),
        store.put(mixedReads[2].ticket, payload('abort-2'), aborted.signal),
        store.put(mixedReads[3].ticket, payload('ok-3')),
        store.put(mixedReads[4].ticket, payload('ok-4')),
      ]);
      expect(settled[0]).toEqual({ status: 'fulfilled', value: true });
      expect(settled[1]).toEqual({ status: 'fulfilled', value: false });
      expect(settled[2].status).toBe('rejected');
      expect(settled[3]).toEqual({ status: 'fulfilled', value: true });
      expect(settled[4]).toEqual({ status: 'fulfilled', value: true });

      // Over-budget coalesced batch enforces exact expired-first LRU eviction across all items.
      await store.invalidate({});
      await store.configure({ enabled: true, maxBytes: 24, maxEntries: 10 });
      const evictModel = await store.registerModel('source', 'https://example.test/evict/tile.mztt', 'v1');
      const evictReads = await Promise.all(
        Array.from({ length: 5 }, (_, i) => store.readModelBlock('source', evictModel, `e/${i}`, '', 1000))
      );
      const evictResults = await Promise.all(
        evictReads.map((r, i) =>
          store.put(r.ticket, {
            blob: new Blob([`1234567${i}`]), // 8 bytes each; 5 * 8 = 40 > 24 -> keeps newest 3
            validatedAt: 1000 + i,
            expiresAt: 5000 + i,
            lastAccessAt: 1000 + i,
          })
        )
      );
      expect(evictResults.every(Boolean)).toBeTrue();
      expect(await store.stats()).toEqual({ entries: 3, bytes: 24 });
      expect((await store.readModelBlock('source', evictModel, 'e/0', '', 1010)).entry).toBeUndefined();
      expect((await store.readModelBlock('source', evictModel, 'e/1', '', 1010)).entry).toBeUndefined();
      expect((await store.readModelBlock('source', evictModel, 'e/4', '', 1010)).fresh).toBeTrue();
    } finally {
      store.close();
    }
  });

  it('keeps large 600-block models in the in-memory address snapshot with zero-IDB write-through OPFS reads', async function () {
    const name = 'mapzeta-large-snapshot-' + crypto.randomUUID();
    const store = new IndexedBlobStore({ name });
    try {
      await store.configure({ enabled: true });
      await store.register({
        sourceId: 'source',
        authPartition: 'public',
        contentRevision: '1',
        enabled: true,
        category: 'model',
      });
      const model = await store.registerModel('source', 'https://example.test/large/tile.mztt', 'v1');

      // Populate 600 model blocks (exceeding the old 512-row overflow cliff) in coalesced batches.
      for (let start = 0; start < 600; start += 32) {
        const count = Math.min(32, 600 - start);
        const reads = await Promise.all(
          Array.from({ length: count }, (_, j) =>
            store.readModelBlock('source', model, `g/${start + j}`, '', 1000)
          )
        );
        const ok = await store.putBatch(
          reads.map((r, j) => ({ ticket: r.ticket, entry: payload(`v-${start + j}`) }))
        );
        expect(ok.every(Boolean)).toBeTrue();
      }

      // Prime the revision address snapshot once, then verify subsequent reads hit OPFS with 0 IDB transactions!
      const prime = await store.readModelBlock('source', model, 'g/0', '', 1001, true);
      expect(prime.fresh).toBeTrue();
      expect(store._addressSnapshot?.models.get(model.id)).not.toBe('overflow');

      const txSpy = spyOn(store, '_transaction').and.callThrough();
      const fastHits = await Promise.all([
        store.readModelBlock('source', model, 'g/1', '', 1001, true),
        store.readModelBlock('source', model, 'g/299', '', 1001, true),
        store.readModelBlock('source', model, 'g/599', '', 1001, true),
      ]);
      expect(txSpy.calls.count()).toBe(0);
      expect(new TextDecoder().decode(fastHits[0].entry.blob)).toBe('v-1');
      expect(new TextDecoder().decode(fastHits[1].entry.blob)).toBe('v-299');
      expect(new TextDecoder().decode(fastHits[2].entry.blob)).toBe('v-599');

      // Append 16 more blocks and confirm write-through updates the live snapshot -> still 0 IDB read transactions!
      const extraReads = await Promise.all(
        Array.from({ length: 16 }, (_, j) => store.readModelBlock('source', model, `g/${600 + j}`, '', 1002))
      );
      await store.putBatch(extraReads.map((r, j) => ({ ticket: r.ticket, entry: payload(`v-${600 + j}`) })));
      txSpy.calls.reset();
      const wtHit = await store.readModelBlock('source', model, 'g/615', '', 1003, true);
      expect(txSpy.calls.count()).toBe(0);
      expect(wtHit.fresh).toBeTrue();
      expect(new TextDecoder().decode(wtHit.entry.blob)).toBe('v-615');
    } finally {
      store.close();
    }
  });
});
