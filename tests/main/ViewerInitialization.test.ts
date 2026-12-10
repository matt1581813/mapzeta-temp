import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { Viewer } from '../../src/main/Viewer.js';
import type { ViewerOptions } from '../../src/main/parseViewerOptions.js';
import { SceneWorkerClient } from '../../src/main/bridge/SceneWorkerClient.js';

const recordedReply = JSON.parse(
  readFileSync('tests/fixtures/viewerInitialization/initialReply.json', 'utf8')
) as { requestId: number; snapshot: unknown };

/**
 * @private Bridge one externally observed native request into a deterministic test boundary.
 */
function _deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

/**
 * @private Supply only DOM/Worker platform ports;Viewer,SceneWorkerClient,protocol readers and public disposal remain production code.
 * @returns Native boundary observations,one held initialization request,explicit channel failure/ACK delivery and full global restoration.
 * @throws Only explicitly injected native Worker postMessage errors;no Scene/GPU implementation is supplied here.
 */
function _nativeHost() {
  const names = [
    'HTMLElement',
    'HTMLCanvasElement',
    'document',
    'window',
    'Worker',
    'MessageChannel',
    'ErrorEvent',
  ] as const;
  const originals = new Map(names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  const channels: MessageChannel[] = [];
  const entered = _deferred();
  const workers: NativeWorker[] = [];
  const canvases: NativeCanvas[] = [];
  const NativeChannel = MessageChannel;
  const requestError = { value: undefined as Error | undefined };
  class NativeElement extends EventTarget {
    clientWidth = 8;
    clientHeight = 8;
    children: NativeCanvas[] = [];
    /** Native ownership of an appended canvas only. */
    append(canvas: NativeCanvas): void {
      this.children.push(canvas);
      canvas.parent = this;
    }
  }
  class NativeCanvas extends NativeElement {
    width = 0;
    height = 0;
    tabIndex = 0;
    style: Record<string, string> = {};
    parent: NativeElement | undefined;
    removed = 0;
    ownerDocument!: Document;
    /** Observe the one native OffscreenCanvas transfer,without implementing a renderer. */
    transferControlToOffscreen(): OffscreenCanvas {
      return {} as OffscreenCanvas;
    }
    /** Release exactly this native child. */
    remove(): void {
      this.removed++;
      if (this.parent !== undefined) {
        this.parent.children = this.parent.children.filter((value) => value !== this);
        this.parent = undefined;
      }
    }
  }
  class NativeWorker extends EventTarget {
    onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
    onerror: ((event: ErrorEvent) => void) | null = null;
    onmessageerror: (() => void) | null = null;
    terminated = 0;
    posted: Record<string, unknown>[] = [];
    /** Observe actual Viewer worker construction;no native reply is generated until the test explicitly delivers it. */
    constructor(
      readonly url: URL,
      readonly options: WorkerOptions
    ) {
      super();
      workers.push(this);
    }
    /** Capture native wire data;only the terminal destroy ACK is a frozen native-message fixture. */
    postMessage(value: Record<string, unknown>): void {
      this.posted.push(value);
      if (value.type === 'initialize' && this.options.name === 'MapZeta Scene') {
        entered.resolve();
        if (requestError.value !== undefined) {
          throw requestError.value;
        }
      }
      if (value.type === 'destroy') {
        queueMicrotask(() => this.deliver(Number(value.requestId)));
      }
    }
    /** Observe native termination;the real Client decides whether to call this once or repeatedly. */
    terminate(): void {
      this.terminated++;
    }
    /** Deliver the exact captured production state at this external message boundary. */
    deliver(requestId = 1): void {
      this.onmessage?.(
        new MessageEvent('message', { data: { ...structuredClone(recordedReply), requestId } })
      );
    }
  }
  class NativeErrorEvent extends Event {
    readonly message: string;
    readonly error: unknown;
    /** Native error-event fields only. */
    constructor(type: string, options: ErrorEventInit = {}) {
      super(type);
      this.message = options.message ?? '';
      this.error = options.error;
    }
  }
  const element = new NativeElement();
  const clock = Object.assign(new EventTarget(), {
    devicePixelRatio: 1,
    /** No test schedules a main user frame task. */ requestAnimationFrame() {
      return 1;
    },
    /** Native timer removal port only. */ cancelAnimationFrame() {},
  });
  Object.defineProperty(globalThis, 'HTMLElement', { configurable: true, value: NativeElement });
  Object.defineProperty(globalThis, 'HTMLCanvasElement', { configurable: true, value: NativeCanvas });
  Object.defineProperty(globalThis, 'Worker', { configurable: true, value: NativeWorker });
  Object.defineProperty(globalThis, 'window', { configurable: true, value: clock });
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: Object.assign(new EventTarget(), {
      baseURI: 'http://localhost/',
      defaultView: clock,
      /** Native container lookup only. */ getElementById() {
        return element;
      },
      /** Native canvas allocation only. */ createElement() {
        const value = new NativeCanvas();
        value.ownerDocument = globalThis.document;
        canvases.push(value);
        return value;
      },
    }),
  });
  Object.defineProperty(globalThis, 'MessageChannel', {
    configurable: true,
    value: class extends NativeChannel {
      /** Keep genuine native ports so teardown can close them. */ constructor() {
        super();
        channels.push(this);
      }
    },
  });
  if (originals.get('ErrorEvent') === undefined) {
    Object.defineProperty(globalThis, 'ErrorEvent', { configurable: true, value: NativeErrorEvent });
  }
  return {
    element,
    workers,
    canvases,
    entered,
    requestError,
    Worker: NativeWorker,
    /** Bound the missing-signal baseline through its genuine transport-error boundary,without a product timeout or fake startup success. */
    failActive(): void {
      workers[0]?.onerror?.(
        new ErrorEvent('error', { message: 'native fixture closes unfinished initialization' })
      );
    },
    /** Exercise the real factory with expected new input fields before any implementation is changed. */
    create(signal: unknown, extra: Partial<ViewerOptions> = {}): Promise<Viewer> {
      const options = { globe: false, width: 8, height: 8, ...extra, signal } as ViewerOptions;
      return Viewer.create(element as unknown as HTMLElement, options);
    },
    /** Restore globals and native ports even after a failing assertion or partial construction. */
    restore(): void {
      for (const channel of channels) {
        channel.port1.close();
        channel.port2.close();
      }
      for (const worker of workers) {
        if (worker.terminated === 0) {
          worker.terminate();
        }
      }
      for (const name of names) {
        const descriptor = originals.get(name);
        if (descriptor === undefined) {
          Reflect.deleteProperty(globalThis, name);
        } else {
          Object.defineProperty(globalThis, name, descriptor);
        }
      }
    },
  };
}

/** The old early-instance destruction contract is adapted into cancellation before the async Viewer is published. */
test('Viewer rejects invalid Timeline options before allocating DOM or Workers', async () => {
  const fixture = _nativeHost();
  try {
    for (const value of [null, 'true', 1, {}]) {
      await assert.rejects(
        () =>
          Viewer.create(fixture.element as unknown as HTMLElement, { timeline: value as unknown as boolean }),
        /timeline must be a boolean/
      );
    }
    assert.equal(fixture.canvases.length, 0);
    assert.equal(fixture.workers.length, 0);
  } finally {
    fixture.restore();
  }
});

/** The old early-instance destruction contract is adapted into cancellation before the async Viewer is published. */
test('Viewer rejects a pre-aborted initialization before creating any canvas or Worker', async () => {
  const f = _nativeHost();
  const controller = new AbortController();
  const reason = new DOMException('cancel before startup', 'AbortError');
  controller.abort(reason);
  try {
    const creating = f.create(controller.signal);
    f.failActive();
    await assert.rejects(creating, (error) => error === reason);
    assert.equal(f.canvases.length, 0);
    assert.equal(f.workers.length, 0);
  } finally {
    f.restore();
  }
});

/** Native signals are unknown public input even for callers with TypeScript declarations. */
test('Viewer validates its local initialization signal once before creating native owners', async () => {
  const f = _nativeHost();
  try {
    const creating = f.create({ aborted: false });
    f.failActive();
    await assert.rejects(creating, /Viewer signal must be a local AbortSignal/);
    assert.equal(f.canvases.length, 0);
    assert.equal(f.workers.length, 0);
  } finally {
    f.restore();
  }
});

/** Abort uses the native reason and the original Client terminal path,not a cancel RPC or GPU wait. */
test('Viewer cancellation while initialization waits terminates both Workers once and preserves its reason', async () => {
  const f = _nativeHost();
  const controller = new AbortController();
  const reason = { kind: 'application cancellation' };
  try {
    const creating = f.create(controller.signal);
    await f.entered.promise;
    controller.abort(reason);
    f.failActive();
    await assert.rejects(creating, (error) => error === reason);
    assert.deepEqual(
      f.workers.map((worker) => worker.terminated),
      [1, 1]
    );
    assert.equal(f.element.children.length, 0);
    assert.equal(f.canvases[0]!.removed, 1);
    assert.equal(Object.hasOwn(f.workers[0]!.posted[0]!, 'signal'), false);
    assert.equal(f.workers[0]!.posted.length, 1);
  } finally {
    f.restore();
  }
});

/** User option access precedes native startup;an abort from such an access must be observed before DOM/Worker ownership begins. */
test('Viewer observes cancellation during initial option capture before allocating native owners', async () => {
  const f = _nativeHost();
  const controller = new AbortController();
  const reason = new Error('cancel during options');
  try {
    const options = {
      globe: false as const,
      signal: controller.signal,
      /** External configuration access can synchronously cancel its caller. */ get clearColor() {
        controller.abort(reason);
        return [0, 0, 0, 1] as const;
      },
    };
    const creating = Viewer.create(f.element as unknown as HTMLElement, options);
    f.failActive();
    await assert.rejects(creating, (error) => error === reason);
    assert.equal(f.canvases.length, 0);
    assert.equal(f.workers.length, 0);
  } finally {
    f.restore();
  }
});

/** The abort callback and factory catch share this real terminal transition;neither may terminate a native Worker twice. */
test('SceneWorkerClient disposal is idempotent and settles outstanding operations with the supplied reason', async () => {
  const f = _nativeHost();
  let client: SceneWorkerClient | undefined;
  try {
    const first = new f.Worker(new URL('http://localhost/sceneWorker.js'), { name: 'MapZeta Scene' });
    const second = new f.Worker(new URL('http://localhost/resourceWorker.js'), { name: 'MapZeta Resource' });
    client = new SceneWorkerClient(first as unknown as Worker, second as unknown as Worker);
    const pending = client.request({ type: 'inspect' });
    const reason = new Error('cancelled initialization transport');
    const dispose = client.dispose as (reason?: unknown) => void;
    dispose.call(client, reason);
    dispose.call(client, reason);
    await assert.rejects(pending, (error) => error === reason);
    assert.deepEqual([first.terminated, second.terminated], [1, 1]);
    assert.throws(() => client!.requireLive(), /destroyed/);
  } finally {
    client?.dispose();
    f.restore();
  }
});

/** An ACK resolves the native request before the awaiting factory continuation runs;the Signal still governs that publication boundary. */
test('Viewer does not publish a handle cancelled after its initialization ACK', async () => {
  const f = _nativeHost();
  const controller = new AbortController();
  const reason = new DOMException('cancel at publication', 'AbortError');
  let published: Viewer | undefined;
  try {
    const creating = f.create(controller.signal).then((value) => {
      published = value;
      return value;
    });
    await f.entered.promise;
    f.workers[0]!.deliver();
    controller.abort(reason);
    await assert.rejects(creating, (error) => error === reason);
    assert.equal(published, undefined);
    assert.deepEqual(
      f.workers.map((worker) => worker.terminated),
      [1, 1]
    );
    assert.equal(f.element.children.length, 0);
  } finally {
    await published?.destroy();
    f.restore();
  }
});

/** A failing native transfer must not leave the signal listener able to re-enter a disposed client. */
test('Viewer removes the initialization abort listener after a native startup failure', async () => {
  const f = _nativeHost();
  const controller = new AbortController();
  const add = controller.signal.addEventListener.bind(controller.signal);
  const remove = controller.signal.removeEventListener.bind(controller.signal);
  let added = 0;
  let removed = 0;
  /** Observe genuine listener registration at the native Signal boundary. */ controller.signal.addEventListener =
    (...args: Parameters<AbortSignal['addEventListener']>) => {
      added++;
      add(...args);
    };
  /** Observe genuine listener cleanup at either successful or failed initialization settlement. */ controller.signal.removeEventListener =
    (...args: Parameters<AbortSignal['removeEventListener']>) => {
      removed++;
      remove(...args);
    };
  f.requestError.value = new Error('native startup clone failed');
  try {
    await assert.rejects(f.create(controller.signal), /native startup clone failed/);
    assert.equal(added, 1);
    assert.equal(removed, 1);
    controller.abort();
    assert.deepEqual(
      f.workers.map((worker) => worker.terminated),
      [1, 1]
    );
    assert.equal(f.element.children.length, 0);
  } finally {
    f.restore();
  }
});
