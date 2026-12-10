import type { NativeStreamOpen } from '../../../shared/nanite/NativeStream.js';
import type { NativeDetailRequest } from '../../../shared/nanite/NativeGeometry.js';
import type { MeshoptGpuRange, MeshoptGpuRequest } from '../../../shared/data/MeshoptGpuData.js';
import { NATIVE_STREAM_MAXIMUM_PAGES } from '../../../shared/nanite/NativeProfileLimits.js';
import {
  nativeRootCatalogMagic,
  nativeRootCatalogVersion,
  nativeRootCatalogHeaderWords,
  nativeRootCatalogResourceWords,
  nativeRootCatalogPageWords,
  nativeRootCatalogBlockWords,
  nativeRootCatalogShaBytes,
  noCatalogBlock,
} from '../../../shared/nanite/NativeRootCatalogLayout.js';

type Block = MeshoptGpuRange;

/** Read an export-validated, independently hashed transport catalog owned by the Resource Worker. */
export class NativeRootCatalog {
  private readonly _resources: Uint32Array;
  private readonly _pages: Uint32Array;
  private readonly _blocks: Uint32Array;
  private readonly _deps: Uint32Array;
  private readonly _urls: readonly string[];
  readonly count: number;

  constructor(
    bytes: ArrayBuffer,
    origin: string,
    readonly key: string
  ) {
    if (bytes.byteLength < nativeRootCatalogHeaderWords * 4) {
      throw new RangeError('Native root catalog header is truncated.');
    }
    const header = new Uint32Array(bytes, 0, nativeRootCatalogHeaderWords);
    const [magic, version, count, pages, blocks, deps, urls, urlBytes] = header as Uint32Array;
    if (
      magic !== nativeRootCatalogMagic ||
      (version !== 1 && version !== nativeRootCatalogVersion) ||
      count! < 1 ||
      count! > 4096 ||
      pages! < count! ||
      pages! > count! * NATIVE_STREAM_MAXIMUM_PAGES ||
      blocks! < count! ||
      blocks! > count! + 3 * pages! ||
      deps! > pages! * NATIVE_STREAM_MAXIMUM_PAGES ||
      urls! < 1 ||
      urls! > blocks!
    ) {
      throw new RangeError('Native root catalog dimensions or version are invalid.');
    }
    const resourcesEnd = nativeRootCatalogHeaderWords + count! * nativeRootCatalogResourceWords;
    const pagesEnd = resourcesEnd + pages! * nativeRootCatalogPageWords;
    const blocksEnd = pagesEnd + blocks! * nativeRootCatalogBlockWords;
    const depsEnd = blocksEnd + deps!;
    const urlStart = depsEnd * 4 + (version === 1 ? blocks! * nativeRootCatalogShaBytes : 0);
    if (urlStart + urlBytes! !== bytes.byteLength) {
      throw new RangeError('Native root catalog sections differ from the manifest.');
    }
    this.count = count!;
    this._resources = new Uint32Array(
      bytes,
      nativeRootCatalogHeaderWords * 4,
      count! * nativeRootCatalogResourceWords
    );
    this._pages = new Uint32Array(bytes, resourcesEnd * 4, pages! * nativeRootCatalogPageWords);
    this._blocks = new Uint32Array(bytes, pagesEnd * 4, blocks! * nativeRootCatalogBlockWords);
    this._deps = new Uint32Array(bytes, blocksEnd * 4, deps!);
    const decoder = new TextDecoder('utf-8', { fatal: true });
    const paths = decoder.decode(new Uint8Array(bytes, urlStart, urlBytes)).split('\n');
    if (paths.length !== urls) {
      throw new RangeError('Native root catalog URL table differs from the header.');
    }
    this._urls = paths.map((path) => {
      const url = new URL(path, origin);
      if (!path.startsWith('/') || url.origin !== origin) {
        throw new TypeError('Native root catalog requires same-origin paths.');
      }
      return url.href;
    });
    this._checkTables(pages!, blocks!);
  }

  /** Convert the selected component once on the Resource side. The store then owns its regular page descriptors. */
  read(id: number): NativeStreamOpen {
    if (id >= this.count) {
      throw new RangeError('Native root catalog resource ID is out of range.');
    }
    const row = id * nativeRootCatalogResourceWords;
    const directory = this._wholeBlock(this._resources[row]!);
    const first = this._resources[row + 1]!;
    const count = this._resources[row + 2]!;
    const root = this._wholeBlock(this._pages[first * nativeRootCatalogPageWords]!);
    const details = new Array<NativeDetailRequest>(count - 1);
    const hasGpu = this._pages[first * nativeRootCatalogPageWords + 1] !== noCatalogBlock;
    const gpuPages = hasGpu ? new Array<MeshoptGpuRequest>(count) : undefined;
    for (let index = 0; index < count; index++) {
      const base = (first + index) * nativeRootCatalogPageWords;
      if (index !== 0) {
        const dep = this._pages[base + 4]!;
        details[index - 1] = {
          ...this._range(this._pages[base]!),
          pageIndex: index,
          paddedByteLength: this._pages[base + 3]!,
          dependencyPageIndices: Array.from(this._deps.subarray(dep, dep + this._pages[base + 5]!)),
        };
      }
      if (gpuPages !== undefined) {
        gpuPages[index] = {
          metadata: this._range(this._pages[base + 1]!),
          source: this._range(this._pages[base + 2]!),
        };
      }
    }
    const geometry = { root, details, pageCount: count, cut: 'root' as const };
    return {
      action: 'open',
      directory,
      geometry: gpuPages === undefined ? geometry : { ...geometry, gpuPages },
    };
  }

  private _wholeBlock(id: number) {
    const b = id * nativeRootCatalogBlockWords;
    return {
      url: this._urls[this._blocks[b]!]!,
      byteLength: this._blocks[b + 1]!,
      storedByteLength: this._blocks[b + 2]!,
    };
  }

  private _range(id: number): Block {
    const b = id * nativeRootCatalogBlockWords;
    return {
      ...this._wholeBlock(id),
      storedByteOffset: this._blocks[b + 3]!,
      containerByteLength: this._blocks[b + 4]!,
    };
  }

  /** Validate all addressing once, before a root can be resolved by ID. */
  private _checkTables(pageCount: number, blockCount: number): void {
    for (let b = 0; b < this._blocks.length; b += nativeRootCatalogBlockWords) {
      const location = this._blocks[b + 3]!;
      const size = this._blocks[b + 2]!;
      const decoded = this._blocks[b + 1]!;
      if (
        this._blocks[b]! >= this._urls.length ||
        size < 1 ||
        decoded < 1 ||
        size > 1048576 ||
        decoded > 1048576 ||
        location + size > this._blocks[b + 4]! ||
        this._blocks[b + 6] !== 0
      ) {
        throw new RangeError('Invalid native root catalog block range.');
      }
    }
    let expectedPage = 0;
    for (let resource = 0; resource < this._resources.length; resource += nativeRootCatalogResourceWords) {
      const first = this._resources[resource + 1]!;
      const count = this._resources[resource + 2]!;
      if (
        this._resources[resource]! >= blockCount ||
        first !== expectedPage ||
        count < 1 ||
        count > NATIVE_STREAM_MAXIMUM_PAGES ||
        first + count > pageCount
      ) {
        throw new RangeError('Invalid native root catalog resource range.');
      }
      const hasGpu = this._pages[first * nativeRootCatalogPageWords + 1] !== noCatalogBlock;
      for (let i = 0; i < count; i++) {
        const base = (first + i) * nativeRootCatalogPageWords;
        const gpuMetadata = this._pages[base + 1]!;
        const gpuSource = this._pages[base + 2]!;
        const start = this._pages[base + 4]!;
        const end = start + this._pages[base + 5]!;
        if (
          this._pages[base]! >= blockCount ||
          end > this._deps.length ||
          (hasGpu
            ? gpuMetadata >= blockCount || gpuSource >= blockCount
            : gpuMetadata !== noCatalogBlock || gpuSource !== noCatalogBlock)
        ) {
          throw new RangeError('Invalid native root catalog page record.');
        }
        for (let dependency = start; dependency < end; dependency++) {
          if (this._deps[dependency]! >= i) {
            throw new RangeError('Invalid native root catalog parent.');
          }
        }
      }
      expectedPage += count;
    }
    if (expectedPage !== pageCount) {
      throw new RangeError('Native root catalog has unused page records.');
    }
  }
}
