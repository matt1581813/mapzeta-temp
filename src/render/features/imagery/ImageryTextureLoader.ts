import { Ellipsoid, Rectangle } from '@cesium/core';
import type { ImagerySourceConfiguration } from '../../../shared/protocol/ImageryProtocol.js';
import { GeographicTilingScheme } from '../../../shared/tiling/GeographicTilingScheme.js';
import { WebMercatorTilingScheme } from '../../../shared/tiling/WebMercatorTilingScheme.js';
import { createTilingScheme } from '../../../shared/tiling/TilingSchemeDescriptor.js';
import { UrlTemplateImagerySource } from '../../globe/imagery/UrlTemplateImagerySource.js';
import type { PreparedImageryImageRequest } from '../../globe/imagery/UrlTemplateImagerySource.js';
import { ResourceAdmissionError } from '../../../shared/data/ResourceAdmissionError.js';
import type {
  ImageryTextureArrayPool,
  ImageryArraySource,
} from '../../globe/imagery/ImageryTextureArrayPool.js';
import { ImageryReprojection } from '../../globe/imagery/ImageryReprojection.js';
import { TextureMipmapGenerator } from '../../gpu/textures/TextureMipmapGenerator.js';
import type { WebGPUBackend } from '../../gpu/WebGPUBackend.js';
import type { ResourceClient, ResourceOperation } from '../../resources/ResourceClient.js';
import type { SceneResourceCache } from '../../resources/SceneResourceCache.js';
import type { CachedImageryBytes } from '../../globe/imagery/SourceImageCache.js';
import type {
  ImageryColorSourceProvider,
  PreparedImageryColorSource,
} from '../../globe/imagery/ImageryColorSource.js';
import { ImageryTileDiscardPolicy } from '../../globe/imagery/ImageryTileDiscardPolicy.js';

/** Actual content owners receive local completion only; no main-thread message or callback serialization. */
export interface ImageryImageObserver {
  /** A partial mapping/opaque-proof cohort cannot admit new downloads yet. Other existing observers omit this gate. */ readonly imageDemandBlocked?: boolean;
  imageChanged(): void;
}
export interface ImagerySourceHandle {
  readonly source: UrlTemplateImagerySource;
}
export interface ImageryTextureLease {
  readonly state: 'queued' | 'loading' | 'ready' | 'discarded' | 'failed' | 'cancelled';
  readonly receipt: ImageryArraySource | undefined;
  readonly error: unknown;
  /** Ready only: the source image's encoded header proved alpha 255 everywhere. Reprojected/color variants keep the full tile rectangle, so they inherit it. */ readonly opaque: boolean;
}
/** Existing source ancestor, retained only while an actual demanded child needs fallback coverage. No new parent download is created here. */
export interface ImageryAncestorLease {
  readonly x: number;
  readonly y: number;
  readonly level: number;
  readonly lease: ImageryTextureLease;
  readonly reproject: boolean;
}
interface Group {
  handle: ImagerySourceHandle;
  key: string | undefined;
  /** Cache policy id, when a configured partition persists this source's bytes. */ sourceId:
    string | undefined;
  policy: ImageryTileDiscardPolicy | undefined;
  references: number;
  images: Map<string, Image>;
  closed: boolean;
}
interface Image {
  group: Group;
  key: string;
  x: number;
  y: number;
  level: number;
  texture: GPUTexture | undefined;
  base: Promise<boolean> | undefined;
  request: PreparedImageryImageRequest | undefined;
  operation: ResourceOperation<unknown> | undefined;
  abort: AbortController;
  native: Variant | undefined;
  geographic: Variant | undefined;
  linearNative: Variant | undefined;
  linearGeographic: Variant | undefined;
  linearTexture: GPUTexture | undefined;
  linearBase: Promise<GPUTexture> | undefined;
  /** Set only after the first consumer submits the shared base-mip copy. */ linearCopied: boolean;
  jobs: number;
  closed: boolean;
  bytes: number;
  cachedBytes: CachedImageryBytes | undefined;
  opaque: boolean;
  /** A failure of this source tile was already reported; projection/color variants of the same tile share one report. */ failureReported: boolean;
}
interface Variant extends ImageryTextureLease {
  state: ImageryTextureLease['state'];
  receipt: ImageryArraySource | undefined;
  error: unknown;
  opaque: boolean;
  image: Image;
  reproject: boolean;
  linear: boolean;
  settled: Promise<void> | undefined;
  settle: (() => void) | undefined;
  users: number;
  observers: Map<ImageryImageObserver, number>;
  abort: AbortController;
  texture: GPUTexture | undefined;
  /** Raw only: ready receipt whose mip/reprojection chain is generated on its first raw array residency. */ deferred: boolean;
  processing: Promise<void> | undefined;
  previous: Variant | undefined;
  next: Variant | undefined;
}
const maximumIdleEntries = 256;
const maximumIdleBytes = 64 * 1024 * 1024;

/** Same-Scene source/image/variant ownership with bounded native jobs, actual GPU preparation and an idle-only cache. */
export class ImageryTextureLoader implements ImageryColorSourceProvider {
  private readonly _groups = new Map<string, Group>();
  private readonly _owners = new Map<ImagerySourceHandle, Group>();
  private readonly _images = new Set<Image>();
  private readonly _idle = new Set<Image>();
  private _idleBytes = 0;
  private readonly _mipmaps: TextureMipmapGenerator;
  private readonly _reprojection: ImageryReprojection;
  private readonly _linearReprojection: ImageryReprojection;
  private readonly _receipts = new Map<ImageryArraySource, Variant>();
  private readonly _jobLimit: number;
  private _head: Variant | undefined;
  private _tail: Variant | undefined;
  private _active = 0;
  private _pending = 0;
  private _ready = 0;
  private _cancelled = 0;
  private _failed = 0;
  private _reprojected = 0;
  private _closed = false;
  /**
   * @param backend Sole Scene GPU owner.
   * @param resources Existing request/publication limits.
   * @param pool Shared actual array residency.
   * @param cache Optional Viewer-lifetime policy registry; sources bind to an already committed policy.
   * @param onImageFailed Called once per source tile that reaches a terminal failure (not cancellation). Native job capacity derives once from the existing native/publication owners.
   */
  constructor(
    private readonly _backend: WebGPUBackend,
    private readonly _resources: ResourceClient,
    private readonly _pool: ImageryTextureArrayPool,
    private readonly _cache?: SceneResourceCache,
    private readonly _onImageFailed?: (
      handle: ImagerySourceHandle,
      x: number,
      y: number,
      level: number,
      error: unknown
    ) => void
  ) {
    this._mipmaps = new TextureMipmapGenerator(_backend);
    this._reprojection = new ImageryReprojection({ backend: _backend, mipmaps: this._mipmaps });
    this._linearReprojection = new ImageryReprojection({
      backend: _backend,
      mipmaps: this._mipmaps,
      colorProfile: 'linear-lighting',
    });
    this._jobLimit = Math.min(
      _resources.maximumNativeRequests,
      _resources.publications.diagnostics.maxPending
    );
  }
  /** Pending logical texture jobs, including cancelled native tails until their actual continuation exits. */
  get pending(): number {
    return this._pending;
  }
  /** Actual ready GPU variants, including finite cached records. */
  get ready(): number {
    return this._ready;
  }
  /** Source images that reached a terminal per-tile failure; the owning layer remains usable. */
  get failed(): number {
    return this._failed;
  }
  get cancelled(): number {
    return this._cancelled;
  }
  get reprojected(): number {
    return this._reprojected;
  }
  /**
   * @param configuration New clone-safe source descriptor.
   * @returns Shared source for identical validated static descriptors; stateful module factories remain independent.
   * @throws Actual source/module/closed-owner failure. Modification: Codex, 2026-11-10; reconstruct full tiling entities at source creation, preserving custom roots and native extent.
   */
  async open(configuration: ImagerySourceConfiguration): Promise<ImagerySourceHandle> {
    // Without a configured partition the policy is inert (persisted:false) and tiles load from the network.
    const {
      type: _,
      tilingScheme,
      rectangle,
      ellipsoid,
      cache: requestedPolicy,
      tileDiscardPolicyModule,
      ...options
    } = configuration;
    const policyId = this._cache === undefined ? undefined : requestedPolicy;
    const radii = ellipsoid === undefined ? Ellipsoid.WGS84 : new Ellipsoid(...ellipsoid);
    const scheme =
      typeof tilingScheme === 'object'
        ? createTilingScheme(tilingScheme)
        : tilingScheme === 'geographic'
          ? new GeographicTilingScheme({ ellipsoid: radii })
          : new WebMercatorTilingScheme({ ellipsoid: radii });
    const source = await UrlTemplateImagerySource.create(this._resources, {
      ...options,
      tilingScheme: scheme,
      ...(rectangle === undefined ? {} : { rectangle: new Rectangle(...rectangle) }),
    });
    if (this._closed) {
      source.destroy();
      throw new Error('Imagery texture loader was destroyed during source preparation.');
    }
    let policy: ImageryTileDiscardPolicy | undefined;
    if (tileDiscardPolicyModule !== undefined) {
      try {
        policy = await ImageryTileDiscardPolicy.create(this._resources, tileDiscardPolicyModule);
      } catch (error) {
        source.destroy();
        throw error;
      }
      if (this._closed) {
        policy.destroy();
        source.destroy();
        throw new DOMException('Imagery loader retired during policy import.', 'AbortError');
      }
    }
    // Only validated static descriptors can share a source. A module factory may contain per-layer callback state.
    const key =
      configuration.customTagsModule === undefined && tileDiscardPolicyModule === undefined
        ? JSON.stringify(configuration)
        : undefined;
    const existing = key === undefined ? undefined : this._groups.get(key);
    let group: Group;
    if (existing !== undefined) {
      source.destroy();
      existing.references++;
      group = existing;
    } else {
      // The policy was committed by createPolicy before main could reference it, so binding is synchronous.
      if (policyId !== undefined) {
        try {
          source.bindPersistentCache(this._cache!.attach(policyId, source));
        } catch (error) {
          policy?.destroy();
          source.destroy();
          throw error;
        }
      }
      const handle = Object.freeze({ source });
      group = { handle, key, sourceId: policyId, policy, references: 1, images: new Map(), closed: false };
      this._owners.set(handle, group);
      if (key !== undefined) {
        this._groups.set(key, group);
      }
    }
    return group.handle;
  }
  /**
   * @param handle One layer's acquired source reference.
   * @returns No value; published GPU consumers retain their image leases through the old draw's retirement.
   */
  close(handle: ImagerySourceHandle): void {
    const group = this._owners.get(handle);
    if (group === undefined) {
      return;
    }
    if (--group.references !== 0) {
      return;
    }
    group.closed = true;
    this._owners.delete(handle);
    if (group.key !== undefined) {
      this._groups.delete(group.key);
    }
    if (group.sourceId !== undefined) {
      this._cache?.detach(group.sourceId, handle.source);
    }
    handle.source.destroy();
    for (const image of group.images.values()) {
      this._abortVariant(image.native);
      this._abortVariant(image.geographic);
      this._abortVariant(image.linearNative);
      this._abortVariant(image.linearGeographic);
      this._collect(image);
    }
    group.policy?.destroy();
  }
  /**
   * @param sourceId Actual committed invalidation scope; undefined addresses this partition's cached sources only.
   * @returns Whether an owned source changed, so the collection refreshes demand once at this event boundary.
   */
  invalidate(sourceId: string | undefined): boolean {
    let changed = false;
    for (const group of this._owners.values()) {
      if (group.sourceId !== undefined && (sourceId === undefined || sourceId === group.sourceId)) {
        changed = true;
        for (const image of group.images.values()) {
          this._invalidateImage(image);
        }
      }
    }
    return changed;
  }
  /**
   * @param handle Prepared source.
   * @param x Source X.
   * @param y Source Y.
   * @param level Prepared source depth.
   * @param reproject Whether the association requires linear-latitude pixels.
   * @param observer Actual tile demand owner.
   * @returns Acquired independent reference to one shared native/linear variant.
   */
  acquire(
    handle: ImagerySourceHandle,
    x: number,
    y: number,
    level: number,
    reproject: boolean,
    observer: ImageryImageObserver
  ): ImageryTextureLease {
    const group = this._owners.get(handle)!;
    if (group === undefined || group.closed) {
      throw new Error('Imagery source owner is retired.');
    }
    const key = `${level}/${x}/${y}`;
    let image = group.images.get(key);
    if (image === undefined) {
      image = {
        group,
        key,
        x,
        y,
        level,
        texture: undefined,
        base: undefined,
        request: undefined,
        operation: undefined,
        abort: new AbortController(),
        native: undefined,
        geographic: undefined,
        linearNative: undefined,
        linearGeographic: undefined,
        linearTexture: undefined,
        linearBase: undefined,
        linearCopied: false,
        jobs: 0,
        closed: false,
        bytes: 0,
        cachedBytes: undefined,
        opaque: false,
        failureReported: false,
      };
      group.images.set(key, image);
      this._images.add(image);
    }
    this._leaveIdle(image);
    let variant = reproject ? image.geographic : image.native;
    if (variant === undefined) {
      variant = this._createVariant(image, reproject, false);
      if (reproject) {
        image.geographic = variant;
      } else {
        image.native = variant;
      }
    }
    variant.users++;
    variant.observers.set(observer, (variant.observers.get(observer) ?? 0) + 1);
    return variant;
  }
  /** Prepare the original sRGB filtering/mipmap/reprojection variant from actual retained source pixels.
   * @param source Current ready source owned by this loader,including its native/geographic projection identity.
   * @param signal Pending color-record cancellation; native tails retain their actual parent until settlement.
   * @returns Independent retained derived source; release after its array/material readers retire.
   * @throws Actual native/owner/cancellation failure; no second HTTP request or decode is issued.
   */
  async prepareLinear(source: ImageryArraySource, signal?: AbortSignal): Promise<PreparedImageryColorSource> {
    const original = this._receipts.get(source);
    if (original === undefined || this._closed) {
      throw new Error('Color source must be a live prepared imagery source.');
    }
    const image = original.image;
    let variant = original.linear
      ? original
      : original.reproject
        ? image.linearGeographic
        : image.linearNative;
    if (variant === undefined) {
      variant = this._createVariant(image, original.reproject, true);
      if (original.reproject) {
        image.linearGeographic = variant;
      } else {
        image.linearNative = variant;
      }
    }
    variant.users++;
    this._leaveIdle(image);
    this.dispatch();
    try {
      await variant.settled;
      if (signal?.aborted) {
        throw new DOMException('Imagery color source preparation superseded.', 'AbortError');
      }
      if (variant.state !== 'ready') {
        throw variant.error ?? new DOMException('Imagery color source was cancelled.', 'AbortError');
      }
      return new ColorSourceLease(this, variant);
    } catch (error) {
      this.release(variant);
      throw error;
    }
  }
  /**
   * Retain existing nearest-to-farthest ancestors with their actual sampling projection.
   * @param handle Actual live source owner.
   * @param x Demanded source tile X.
   * @param y Demanded source tile Y.
   * @param level Demanded source level.
   * @param reproject Whether the association needs geographic rather than native Mercator pixels.
   * @param observer Same tile demand owner, notified when an already-loading ancestor becomes usable.
   * @returns Finite source-parent leases; no new cache tree, HTTP work or frame lookup is added.
   * @throws Actual source ownership failure.
   */
  acquireAncestors(
    handle: ImagerySourceHandle,
    x: number,
    y: number,
    level: number,
    reproject: boolean,
    observer: ImageryImageObserver
  ): ImageryAncestorLease[] {
    const group = this._owners.get(handle)!;
    const ancestors: ImageryAncestorLease[] = [];
    while (level > handle.source.minimumLevel) {
      x = Math.floor(x / 2);
      y = Math.floor(y / 2);
      level--;
      const image = group.images.get(`${level}/${x}/${y}`);
      let variant = reproject ? image?.geographic : image?.native;
      // Geographic UV exists on every terrain mesh. A prepared geographic ancestor can also cover a native-Mercator child;
      // the reverse is invalid for a geographic/polar child and must still await real reprojection.
      if (
        !reproject &&
        (variant === undefined || variant.state !== 'ready') &&
        image?.geographic !== undefined
      ) {
        variant = image.geographic;
      }
      if (
        variant === undefined ||
        variant.state === 'failed' ||
        variant.state === 'cancelled' ||
        variant.state === 'discarded'
      ) {
        continue;
      }
      variant.users++;
      variant.observers.set(observer, (variant.observers.get(observer) ?? 0) + 1);
      this._leaveIdle(image!);
      ancestors.push({ x, y, level, lease: variant, reproject: variant.reproject });
    }
    return ancestors;
  }
  /**
   * Drive only the closest not-yet-invalid parent of a discarded target, down to original level zero.
   * @param handle Actual source owner.
   * @param x Target source X.
   * @param y Target source Y.
   * @param level Target depth.
   * @param reproject Required geographic pixel profile.
   * @param observer Existing tile demand owner.
   * @param ancestors Existing nearest-to-farthest leases, extended in place only for this actual discard event.
   * @returns Best parent or one actual pending parent; undefined only after the complete invalid chain. An exhausted real failure remains observable.
   * @throws Actual retired source failure; no new timer, parent cache tree or unbounded requests are created.
   */
  acquireDiscardAncestor(
    handle: ImagerySourceHandle,
    x: number,
    y: number,
    level: number,
    reproject: boolean,
    observer: ImageryImageObserver,
    ancestors: ImageryAncestorLease[]
  ): ImageryAncestorLease | undefined {
    const group = this._owners.get(handle)!;
    let failure: ImageryAncestorLease | undefined;
    while (level > 0) {
      x = Math.floor(x / 2);
      y = Math.floor(y / 2);
      level--;
      let index = 0;
      while (index < ancestors.length && ancestors[index]!.level > level) {
        index++;
      }
      let parent = ancestors[index]?.level === level ? ancestors[index] : undefined;
      if (parent?.lease.state === 'cancelled') {
        this.release(parent.lease, observer);
        ancestors.splice(index, 1);
        parent = undefined;
      }
      if (parent === undefined) {
        const image = group.images.get(`${level}/${x}/${y}`);
        let variant = reproject ? image?.geographic : image?.native;
        if (
          !reproject &&
          (variant === undefined || variant.state !== 'ready') &&
          image?.geographic !== undefined
        ) {
          variant = image.geographic;
        }
        const useGeographic = variant?.reproject ?? reproject;
        parent = {
          x,
          y,
          level,
          reproject: useGeographic,
          lease: this.acquire(handle, x, y, level, useGeographic, observer),
        };
        ancestors.splice(index, 0, parent);
      }
      if (parent.lease.state === 'discarded') {
        continue;
      }
      if (parent.lease.state === 'failed') {
        failure ??= parent;
        continue;
      }
      return parent;
    }
    return failure;
  }
  /**
   * @param lease Actual variant retained by a staged/published draw.
   * @returns No value; its source may leave the active tile selection without freeing this image.
   */
  retain(lease: ImageryTextureLease): void {
    const variant = lease as Variant;
    variant.users++;
    this._leaveIdle(variant.image);
  }
  /**
   * @param lease Acquired variant.
   * @param observer Omit for a draw's extra retain, provide for actual tile demand.
   * @returns No value; pending obsolete work is cancelled only after its final owner leaves.
   */
  release(lease: ImageryTextureLease, observer?: ImageryImageObserver): void {
    const variant = lease as Variant;
    if (observer !== undefined) {
      const count = variant.observers.get(observer)!;
      if (count === 1) {
        variant.observers.delete(observer);
      } else {
        variant.observers.set(observer, count - 1);
      }
    }
    variant.users--;
    this._collect(variant.image);
  }
  /** Start bounded real source jobs from demand; the renderer supplies its existing native/publication capacity.
   * Modification: Codex,2026-10-31;check actual waiting/host admission before starting new native images and rotate blocked hosts with bounded work.
   * Modification: Codex,2026-11-02; defer new requests during a real partial opacity proof, rotating blocked cohorts under the same visit limit. Any unblocked reader admits a shared source.
   * @returns No value;no timer,RPC,new native capacity or frame-time parameter validation is added.
   */
  dispatch(): void {
    let visited = 0;
    while (
      !this._closed &&
      this._head !== undefined &&
      this._active < this._jobLimit &&
      this._resources.availablePreparationRequests > 0 &&
      visited++ < this._jobLimit
    ) {
      const variant = this._head;
      const image = variant.image;
      if (variant.observers.size !== 0) {
        let allowed = false;
        for (const observer of variant.observers.keys()) {
          if (observer.imageDemandBlocked !== true) {
            allowed = true;
            break;
          }
        }
        if (!allowed) {
          this._unlink(variant);
          this._append(variant);
          continue;
        }
      }
      if (image.base === undefined) {
        const source = image.group.handle.source;
        const request = (image.request ??= source.prepareImageRequest(image.x, image.y, image.level, {
          signal: image.abort.signal,
        }));
        // A disabled/saturated host must not block another ready host. Bound visits
        // by the existing native/publication job limit,not the whole demand tree.
        if (!this._resources.canAdmitNativeRequest(request.serverKey)) {
          this._unlink(variant);
          this._append(variant);
          continue;
        }
        image.base = this._base(image, request);
      }
      this._unlink(variant);
      variant.state = 'loading';
      image.jobs++;
      this._active++;
      void this._load(variant);
    }
  }
  /** Generate deferred raw mip/reprojection chains before their first array residency copy.
   * @param sources Ordered raw batch sources; a receipt without a deferred chain is already complete.
   * @returns Pending native preparation, or undefined when every source is complete; linear-only readers never call this.
   * @throws Actual owner/device/cancellation failure through the returned Promise; a later call retries.
   */
  prepareRaw(sources: readonly ImageryArraySource[]): Promise<void> | undefined {
    let pending: Promise<void>[] | undefined;
    for (const source of sources) {
      const variant = this._receipts.get(source);
      if (variant === undefined || !variant.deferred) {
        continue;
      }
      (pending ??= []).push((variant.processing ??= this._processDeferred(variant)));
    }
    return pending === undefined ? undefined : Promise.all(pending).then(() => undefined);
  }
  /** Retire jobs/cache before the shared pool/backend.
   * @returns No value; real late native results remain with their existing resource owners.
   */
  destroy(): void {
    if (this._closed) {
      return;
    }
    this._closed = true;
    for (const group of this._owners.values()) {
      group.closed = true;
      if (group.sourceId !== undefined) {
        this._cache?.detach(group.sourceId, group.handle.source);
      }
      group.handle.source.destroy();
      group.policy?.destroy();
    }
    this._owners.clear();
    this._groups.clear();
    for (const image of this._images) {
      image.closed = true;
      image.abort.abort();
      this._abortVariant(image.native);
      this._abortVariant(image.geographic);
      this._abortVariant(image.linearNative);
      this._abortVariant(image.linearGeographic);
      if (image.jobs === 0) {
        this._dispose(image);
      }
    }
    this._reprojection.destroy();
    this._linearReprojection.destroy();
    this._mipmaps.destroy();
  }

  /**
   * @private One finite projection/color variant uses the existing linked native-work queue; its terminal Promise is observed only by color preparation.
   */
  private _createVariant(image: Image, reproject: boolean, linear: boolean): Variant {
    let settle: (() => void) | undefined;
    const settled = linear
      ? new Promise<void>((resolve) => {
          settle = resolve;
        })
      : undefined;
    const variant: Variant = {
      state: 'queued',
      receipt: undefined,
      error: undefined,
      opaque: false,
      image,
      reproject,
      linear,
      settled,
      settle,
      users: 0,
      observers: new Map(),
      abort: new AbortController(),
      texture: undefined,
      deferred: false,
      processing: undefined,
      previous: undefined,
      next: undefined,
    };
    this._append(variant);
    this._pending++;
    return variant;
  }
  /**
   * @private New or genuinely displaced demand reuses the same FIFO node;no native operation or retry timer is created here.
   */
  private _append(variant: Variant): void {
    variant.previous = this._tail;
    variant.next = undefined;
    if (this._tail === undefined) {
      this._head = variant;
    } else {
      this._tail.next = variant;
    }
    this._tail = variant;
  }
  /**
   * @private Generate one variant's mip chain, or reproject into its preallocated output with that output's mips.
   * Modification: Codex,2026-11-08; the first linear consumer copies base mip 0 in this same encoder, eliminating a copy-only submission.
   */
  private async _process(variant: Variant, source: GPUTexture, output: GPUTexture): Promise<void> {
    const image = variant.image;
    if (variant.reproject) {
      const rectangle = image.group.handle.source.tilingScheme.tileXYToRectangle(
        image.x,
        image.y,
        image.level
      );
      const reprojection = variant.linear ? this._linearReprojection : this._reprojection;
      const prepared = await reprojection.prepare({
        sourceTexture: source,
        outputTexture: output,
        rectangle,
        signal: variant.abort.signal,
      });
      try {
        await this._resources.schedulePreparation({
          execute: () => {
            this._variantActive(variant);
            const encoder = this._backend.createTextureWorkEncoder();
            this._encodeLinearBase(variant, encoder);
            reprojection.encode(prepared, encoder);
            this._backend.submitTextureWork(encoder);
            if (variant.linear) {
              image.linearCopied = true;
            }
          },
        }).promise;
      } finally {
        reprojection.release(prepared);
      }
      this._reprojected++;
      return;
    }
    const prepared = await this._mipmaps.prepare({ texture: source, signal: variant.abort.signal });
    try {
      await this._resources.schedulePreparation({
        execute: () => {
          this._variantActive(variant);
          // A 1x1 linear source has no mip passes but still needs its initial copy. Raw one-level sources need no encoder.
          if (prepared.passCount === 0 && (!variant.linear || image.linearCopied)) {
            return;
          }
          const encoder = this._backend.createTextureWorkEncoder();
          this._encodeLinearBase(variant, encoder);
          this._mipmaps.encode(prepared, encoder);
          this._backend.submitTextureWork(encoder);
          if (variant.linear) {
            image.linearCopied = true;
          }
        },
      }).promise;
    } finally {
      this._mipmaps.release(prepared);
    }
  }
  /**
   * @private Encode the shared copy immediately before its first GPU reader; caller commits linearCopied only after submit returns.
   * @param variant Actual native/geographic consumer; both borrow one image's linear texture.
   * @param encoder Current preparation encoder, outside an active Scene frame.
   * @returns No value; synchronous preparation callbacks serialize copy/submit/commit without a new queue or GPU wait.
   * @throws Native copy failure; an unsubmitted copy remains pending for another live consumer.
   */
  private _encodeLinearBase(variant: Variant, encoder: GPUCommandEncoder): void {
    const image = variant.image;
    if (variant.linear && !image.linearCopied) {
      const source = image.texture!;
      encoder.copyTextureToTexture({ texture: source }, { texture: image.linearTexture! }, [
        source.width,
        source.height,
      ]);
    }
  }
  /**
   * @private One shared deferred raw chain; counted as an image job so collection waits for its native work like loading does.
   */
  private async _processDeferred(variant: Variant): Promise<void> {
    const image = variant.image;
    image.jobs++;
    try {
      await this._process(variant, image.texture!, variant.texture ?? image.texture!);
      variant.deferred = false;
    } finally {
      variant.processing = undefined;
      image.jobs--;
      this._collect(image);
    }
  }
  /**
   * @private Allocate shared sRGB storage; its first consuming encoder copies the original bytes before generating any mip/reprojection output.
   */
  private async _prepareLinearBase(image: Image): Promise<GPUTexture> {
    const source = image.texture!;
    await this._resources.schedulePreparation({
      execute: () => {
        if (this._closed) {
          throw new DOMException('Imagery loader retired.', 'AbortError');
        }
        const texture = (image.linearTexture = this._backend.createTextureResource({
          size: [source.width, source.height],
          format: 'rgba8unorm-srgb',
          mipLevelCount: source.mipLevelCount,
          usage:
            GPUTextureUsage.COPY_SRC |
            GPUTextureUsage.COPY_DST |
            GPUTextureUsage.TEXTURE_BINDING |
            GPUTextureUsage.RENDER_ATTACHMENT,
        }));
        image.bytes += this._bytes(texture);
      },
    }).promise;
    return image.linearTexture!;
  }
  /**
   * @private A source canonical texture is shared by both projection variants, with cancellation owned by the image rather than the first caller.
   */
  private async _base(image: Image, request: PreparedImageryImageRequest): Promise<boolean> {
    const owner = image.group.handle.source;
    const operation = owner.requestPreparedImage(request);
    image.operation = operation;
    const bitmap = await operation.promise;
    image.cachedBytes = owner.takeCachedBytes(bitmap);
    image.opaque = this._resources.isOpaqueImage(bitmap);
    try {
      this._imageActive(image);
      if (image.group.policy !== undefined) {
        const discarded = await image.group.policy.evaluate(bitmap, image.abort.signal);
        this._imageActive(image);
        if (discarded) {
          return false;
        }
      }
      const upload = this._resources.schedulePreparation({
        execute: () => {
          this._imageActive(image);
          const levels = 1 + Math.floor(Math.log2(Math.max(bitmap.width, bitmap.height)));
          image.texture = this._backend.createTextureResource({
            size: [bitmap.width, bitmap.height],
            format: 'rgba8unorm',
            mipLevelCount: levels,
            usage:
              GPUTextureUsage.COPY_SRC |
              GPUTextureUsage.COPY_DST |
              GPUTextureUsage.TEXTURE_BINDING |
              GPUTextureUsage.RENDER_ATTACHMENT,
          });
          image.bytes = this._bytes(image.texture);
          this._backend.device.queue.copyExternalImageToTexture(
            { source: bitmap },
            { texture: image.texture, premultipliedAlpha: false },
            { width: bitmap.width, height: bitmap.height }
          );
        },
      });
      image.operation = upload;
      await upload.promise;
      this._imageActive(image);
      return true;
    } finally {
      bitmap.close();
      image.operation = undefined;
    }
  }
  /**
   * @private Prepare source pixels under the existing publication budget;actual surface consumers reserve/copy their own array batches.
   * Modification: Codex,2026-10-31 — image readiness precedes draw demand. Reserving here charged unused ancestors,projection/color inputs and cached images against the finite bank budget before a material needed them.
   */
  private async _load(variant: Variant): Promise<void> {
    const image = variant.image;
    const base = image.base!;
    let retry = false;
    try {
      const valid = await base;
      this._variantActive(variant);
      if (!valid) {
        variant.state = 'discarded';
        for (const observer of variant.observers.keys()) {
          observer.imageChanged();
        }
        return;
      }
      const source = variant.linear
        ? await (image.linearBase ??= this._prepareLinearBase(image))
        : image.texture!;
      this._variantActive(variant);
      let output = source;
      if (variant.reproject) {
        const allocate = this._resources.schedulePreparation({
          execute: () => {
            this._variantActive(variant);
            variant.texture = this._backend.createTextureResource({
              size: [source.width, source.height],
              format: source.format,
              mipLevelCount: source.mipLevelCount,
              usage:
                GPUTextureUsage.COPY_SRC |
                GPUTextureUsage.TEXTURE_BINDING |
                GPUTextureUsage.RENDER_ATTACHMENT,
            });
            image.bytes += this._bytes(variant.texture);
          },
        });
        await allocate.promise;
        this._variantActive(variant);
        output = variant.texture!;
      }
      // Codex,2026-11-08: linear colors read only the raw base mip 0. Generating the raw chain here made every UE-HDR tile build two
      // full mip/reprojection chains and twice the short-lived views, bind groups and passes; raw readers now request it via prepareRaw.
      // Cached bytes keep their existing complete-GPU-preparation acceptance boundary: deferring this work would
      // accept/release the byte lease before a cache clear can fence the pending mip/reprojection result.
      if (variant.linear || image.cachedBytes !== undefined) {
        await this._process(variant, source, output);
      } else {
        variant.deferred = true;
      }
      this._variantActive(variant);
      const register = this._resources.schedulePreparation({
        execute: () => {
          this._variantActive(variant);
          variant.receipt = this._pool.registerSource({
            texture: output,
            sampler: {
              minFilter: 'linear',
              magFilter: 'linear',
              mipmapFilter: 'linear',
              addressModeU: 'clamp-to-edge',
              addressModeV: 'clamp-to-edge',
            },
          });
          this._receipts.set(variant.receipt, variant);
        },
      });
      await register.promise;
      this._variantActive(variant);
      // Byte validity can change during upload, mip/reprojection or native pipeline waits. Verify at actual GPU readiness, never reuse an earlier true across those awaits.
      if (image.cachedBytes !== undefined) {
        if (!(await image.cachedBytes.current())) {
          this._invalidateImage(image);
          throw new DOMException(
            'Cached imagery bytes became obsolete before GPU publication.',
            'AbortError'
          );
        }
        this._variantActive(variant);
        image.cachedBytes.accept();
      }
      variant.opaque = image.opaque;
      variant.state = 'ready';
      this._ready++;
      for (const observer of variant.observers.keys()) {
        observer.imageChanged();
      }
    } catch (error) {
      if (
        error instanceof ResourceAdmissionError &&
        !this._closed &&
        !image.closed &&
        !variant.abort.signal.aborted
      ) {
        // A priority/shrink victim never executed native work. Keep the actual live
        // demand and its prepared URL,not the rejected base Promise or a new lease.
        if (image.base === base) {
          image.base = undefined;
          image.operation = undefined;
        }
        variant.state = 'queued';
        variant.error = undefined;
        this._append(variant);
        retry = true;
      } else {
        variant.error = error;
        variant.state = variant.abort.signal.aborted || image.closed ? 'cancelled' : 'failed';
        if (variant.state === 'failed') {
          this._failed++;
          if (!image.failureReported) {
            image.failureReported = true;
            this._onImageFailed?.(image.group.handle, image.x, image.y, image.level, error);
          }
        }
        for (const observer of variant.observers.keys()) {
          observer.imageChanged();
        }
      }
    } finally {
      this._active--;
      image.jobs--;
      if (!retry) {
        this._pending--;
        variant.settle?.();
      }
      if (image.jobs === 0) {
        image.cachedBytes?.release();
        image.cachedBytes = undefined;
      }
      this._collect(image);
    }
  }
  /**
   * @private Remove only this stale canonical generation from future acquisition. Existing published draw leases keep their real textures until replacement; pending native tails still own their cleanup.
   */
  private _invalidateImage(image: Image): void {
    image.closed = true;
    image.abort.abort();
    image.operation?.cancel();
    this._abortVariant(image.native);
    this._abortVariant(image.geographic);
    this._abortVariant(image.linearNative);
    this._abortVariant(image.linearGeographic);
    if (image.group.images.get(image.key) === image) {
      image.group.images.delete(image.key);
    }
    this._leaveIdle(image);
    this._collect(image);
  }
  /**
   * @private Native source or variant waits can cross actual cancellation; no configuration fields are revalidated.
   */
  private _imageActive(image: Image): void {
    if (this._closed || image.closed || image.abort.signal.aborted) {
      throw new DOMException('Imagery image was aborted.', 'AbortError');
    }
  }
  /**
   * @private Each projection has its own actual cancellation lifetime.
   */
  private _variantActive(variant: Variant): void {
    if (!variant.linear) {
      this._imageActive(variant.image);
    }
    if (this._closed || variant.abort.signal.aborted) {
      throw new DOMException('Imagery variant was aborted.', 'AbortError');
    }
  }
  /**
   * @private Keep only idle completed images in the byte/entry-bounded cache; native tails retain their actual source lifetime.
   */
  private _collect(image: Image): void {
    if (
      (image.native?.users ?? 0) +
        (image.geographic?.users ?? 0) +
        (image.linearNative?.users ?? 0) +
        (image.linearGeographic?.users ?? 0) !==
      0
    ) {
      return;
    }
    if (image.jobs !== 0) {
      image.closed = true;
      image.abort.abort();
      image.operation?.cancel();
      this._abortVariant(image.native);
      this._abortVariant(image.geographic);
      this._abortVariant(image.linearNative);
      this._abortVariant(image.linearGeographic);
      if (image.group.images.get(image.key) === image) {
        image.group.images.delete(image.key);
      }
      this._leaveIdle(image);
      return;
    }
    if (!this._closed && !image.closed && !image.group.closed && image.texture !== undefined) {
      if (!this._idle.has(image)) {
        this._idle.add(image);
        this._idleBytes += image.bytes;
      }
      while (this._idle.size > maximumIdleEntries || this._idleBytes > maximumIdleBytes) {
        this._dispose(this._idle.values().next().value!);
      }
    } else {
      this._dispose(image);
    }
  }
  /**
   * @private Remove one exact queued owner without scanning all pending image demands.
   */
  private _unlink(variant: Variant): void {
    if (variant.previous === undefined) {
      this._head = variant.next;
    } else {
      variant.previous.next = variant.next;
    }
    if (variant.next === undefined) {
      this._tail = variant.previous;
    } else {
      variant.next.previous = variant.previous;
    }
    variant.previous = undefined;
    variant.next = undefined;
  }
  /**
   * @private Cancel logical variant demand once; real native continuations own their final cleanup.
   */
  private _abortVariant(variant: Variant | undefined): void {
    if (
      variant === undefined ||
      variant.state === 'cancelled' ||
      variant.state === 'failed' ||
      variant.state === 'ready' ||
      variant.state === 'discarded'
    ) {
      return;
    }
    if (variant.state === 'queued') {
      this._unlink(variant);
      this._pending--;
      variant.state = 'cancelled';
      variant.settle?.();
    }
    variant.abort.abort();
    this._cancelled++;
  }
  /**
   * @private Idle accounting follows actual membership, including repeat acquisitions.
   */
  private _leaveIdle(image: Image): void {
    if (this._idle.delete(image)) {
      this._idleBytes -= image.bytes;
    }
  }
  /**
   * @private Retire only a record whose native jobs and all actual users are gone.
   */
  private _dispose(image: Image): void {
    this._leaveIdle(image);
    image.closed = true;
    this._abortVariant(image.native);
    this._abortVariant(image.geographic);
    this._abortVariant(image.linearNative);
    this._abortVariant(image.linearGeographic);
    for (const variant of [image.native, image.geographic, image.linearNative, image.linearGeographic]) {
      if (variant !== undefined) {
        if (variant.receipt !== undefined) {
          this._receipts.delete(variant.receipt);
          this._pool.releaseSource(variant.receipt);
        }
        if (variant.state === 'ready') {
          this._ready--;
        }
        variant.receipt = undefined;
        variant.state = 'cancelled';
        if (variant.texture !== undefined) {
          this._backend.releaseTextureResource(variant.texture);
          variant.texture = undefined;
        }
      }
    }
    if (image.linearTexture !== undefined) {
      this._backend.releaseTextureResource(image.linearTexture);
      image.linearTexture = undefined;
    }
    if (image.texture !== undefined) {
      this._backend.releaseTextureResource(image.texture);
      image.texture = undefined;
    }
    if (image.group.images.get(image.key) === image) {
      image.group.images.delete(image.key);
    }
    this._images.delete(image);
  }
  /**
   * @private Exact RGBA mip allocation, used only at native creation/cache admission.
   */
  private _bytes(texture: GPUTexture): number {
    let bytes = 0;
    for (let level = 0; level < texture.mipLevelCount; level++) {
      bytes += Math.max(texture.width >> level, 1) * Math.max(texture.height >> level, 1) * 4;
    }
    return bytes;
  }
}

/** One real derived-source retain,owned by its prepared material/color record. */
class ColorSourceLease implements PreparedImageryColorSource {
  readonly source: ImageryArraySource;
  private _closed = false;
  /**
   * @param loader Actual original source owner.
   * @param variant Complete actual GPU variant,already retained before native awaits.
   */
  constructor(
    private readonly loader: ImageryTextureLoader,
    private readonly variant: Variant
  ) {
    this.source = variant.receipt!;
  }
  /**
   * @returns No value; repeated record retirement cannot drop another reader's source retain.
   */
  release(): void {
    if (this._closed) {
      return;
    }
    this._closed = true;
    this.loader.release(this.variant);
  }
}
