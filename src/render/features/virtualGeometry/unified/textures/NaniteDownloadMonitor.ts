import type {
  NaniteActiveDownloadItem,
  NaniteCompletedDownloadItem,
  NaniteDownloadItemKind,
  NaniteDownloadMonitorDiagnostics,
} from '../../../../../shared/nanite/NanitePbrMaterial.js';

const BUCKET_MS = 250;
const BUCKET_COUNT = 24; // 6 seconds of live sparkline history
const WINDOW_BUCKETS = 4; // 1.0s sliding throughput window
const MAX_RECENT_ITEMS = 16;

interface ActiveRecord {
  readonly id: number;
  readonly label: string;
  readonly kind: NaniteDownloadItemKind;
  expectedBytes: number;
  receivedBytes: number;
  readonly startedAtMs: number;
}

/**
 * Lightweight real-time telemetry monitor tracking active & recent texture/SVT/NTC transfers,
 * network vs OPFS cache throughput, and a 6-second 250ms-bucket speed history sparkline.
 */
export class NaniteDownloadMonitor {
  private _nextId = 1;
  private readonly _active = new Map<number, ActiveRecord>();
  private readonly _recent: NaniteCompletedDownloadItem[] = [];

  private readonly _netBuckets = new Float64Array(BUCKET_COUNT);
  private readonly _cacheBuckets = new Float64Array(BUCKET_COUNT);
  private readonly _bucketSlotIndex = new Int32Array(BUCKET_COUNT).fill(-1);

  private _peakNetBytesPerSec = 0;
  private _peakActiveExpectedBytes = 0;
  private _totalNetBytes = 0;
  private _totalCacheBytes = 0;
  private _totalCompleted = 0;

  begin(label: string, kind: NaniteDownloadItemKind, expectedBytes = 0): number {
    const id = this._nextId++;
    this._active.set(id, {
      id,
      label,
      kind,
      expectedBytes: Math.max(0, Math.round(expectedBytes)),
      receivedBytes: 0,
      startedAtMs: performance.now(),
    });
    let activeBytes = 0;
    for (const r of this._active.values()) {
      activeBytes += r.expectedBytes;
    }
    if (activeBytes > this._peakActiveExpectedBytes) {
      this._peakActiveExpectedBytes = activeBytes;
    }
    return id;
  }

  /**
   * Record live streaming chunk progress as HTTP bytes arrive, updating throughput buckets,
   * peak speed, and total network bytes in real time instead of waiting for whole-file completion.
   */
  progress(id: number, loadedBytes: number, totalBytes = 0): void {
    const rec = this._active.get(id);
    if (rec === undefined) {
      return;
    }
    const safeTotal = Math.max(0, Math.round(totalBytes));
    if (safeTotal > rec.expectedBytes) {
      rec.expectedBytes = safeTotal;
    }
    const safeLoaded = Math.max(rec.receivedBytes, Math.round(loadedBytes));
    const delta = safeLoaded - rec.receivedBytes;
    if (delta <= 0) {
      return;
    }
    rec.receivedBytes = safeLoaded;
    this._totalNetBytes += delta;
    const nowMs = performance.now();
    this._addToCurrentBucket(nowMs, delta, false);
    this._updatePeakNetSpeed(nowMs);
  }

  finish(id: number, bytes: number, fromCache: boolean, ok = true): void {
    const rec = this._active.get(id);
    if (rec === undefined) {
      return;
    }
    this._active.delete(id);
    const nowMs = performance.now();
    const durationMs = Math.max(0.5, nowMs - rec.startedAtMs);
    const safeBytes = ok ? Math.max(0, Math.round(bytes)) : 0;

    if (ok && safeBytes > 0) {
      this._totalCompleted++;
      if (fromCache) {
        this._totalCacheBytes += safeBytes;
        this._addToCurrentBucket(nowMs, safeBytes, true);
      } else {
        const remainder = Math.max(0, safeBytes - rec.receivedBytes);
        if (remainder > 0) {
          this._totalNetBytes += remainder;
          if (rec.receivedBytes > 0) {
            this._addToCurrentBucket(nowMs, remainder, false);
          } else {
            // Unprogressed small single-chunk transfer: record into recent bucket(s) without multi-second smearing.
            this._distributeToBuckets(Math.max(rec.startedAtMs, nowMs - BUCKET_MS), nowMs, remainder, false);
          }
        }
        this._updatePeakNetSpeed(nowMs);
      }
    }

    this._recent.unshift({
      id: rec.id,
      label: rec.label,
      kind: rec.kind,
      bytes: safeBytes,
      durationMs: Math.round(durationMs),
      fromCache,
      ok,
    });
    if (this._recent.length > MAX_RECENT_ITEMS) {
      this._recent.length = MAX_RECENT_ITEMS;
    }
  }

  reset(): void {
    this._active.clear();
    this._recent.length = 0;
    this._netBuckets.fill(0);
    this._cacheBuckets.fill(0);
    this._bucketSlotIndex.fill(-1);
    this._peakNetBytesPerSec = 0;
    this._peakActiveExpectedBytes = 0;
    this._totalNetBytes = 0;
    this._totalCacheBytes = 0;
    this._totalCompleted = 0;
  }

  inspect(): NaniteDownloadMonitorDiagnostics {
    const nowMs = performance.now();
    const curSlot = Math.floor(nowMs / BUCKET_MS);

    let netWindowBytes = 0;
    let cacheWindowBytes = 0;
    const speedHistoryMBps = new Array<number>(BUCKET_COUNT);

    for (let i = 0; i < BUCKET_COUNT; i++) {
      const slot = curSlot - (BUCKET_COUNT - 1 - i);
      const idx = ((slot % BUCKET_COUNT) + BUCKET_COUNT) % BUCKET_COUNT;
      const valid = this._bucketSlotIndex[idx] === slot;
      const netB = valid ? this._netBuckets[idx]! : 0;
      const cacheB = valid ? this._cacheBuckets[idx]! : 0;
      const mbps = (netB * (1000 / BUCKET_MS)) / 1048576;
      speedHistoryMBps[i] = Number(mbps.toFixed(2));
      if (slot > curSlot - WINDOW_BUCKETS) {
        netWindowBytes += netB;
        cacheWindowBytes += cacheB;
      }
    }

    const windowSec = (WINDOW_BUCKETS * BUCKET_MS) / 1000;
    const currentNetBps = netWindowBytes / windowSec;
    const currentCacheBps = cacheWindowBytes / windowSec;
    if (currentNetBps > this._peakNetBytesPerSec) {
      this._peakNetBytesPerSec = currentNetBps;
    }

    const inFlight: NaniteActiveDownloadItem[] = [];
    let activeReceivedBytes = 0;
    let activeExpectedBytes = 0;
    for (const rec of this._active.values()) {
      activeReceivedBytes += rec.receivedBytes;
      activeExpectedBytes += rec.expectedBytes;
      inFlight.push({
        id: rec.id,
        label: rec.label,
        kind: rec.kind,
        receivedBytes: rec.receivedBytes,
        expectedBytes: rec.expectedBytes,
        elapsedMs: Math.max(0, Math.round(nowMs - rec.startedAtMs)),
      });
    }
    if (activeExpectedBytes > this._peakActiveExpectedBytes) {
      this._peakActiveExpectedBytes = activeExpectedBytes;
    }

    return {
      activeCount: inFlight.length,
      activeReceivedBytes,
      activeExpectedBytes,
      peakActiveExpectedBytes: this._peakActiveExpectedBytes,
      currentNetworkBytesPerSec: Math.round(currentNetBps),
      currentCacheBytesPerSec: Math.round(currentCacheBps),
      peakNetworkBytesPerSec: Math.round(this._peakNetBytesPerSec),
      totalNetworkBytes: this._totalNetBytes,
      totalCacheBytes: this._totalCacheBytes,
      totalCompleted: this._totalCompleted,
      speedHistoryMBps,
      inFlight,
      recent: this._recent.slice(0, MAX_RECENT_ITEMS),
    };
  }

  private _addToCurrentBucket(nowMs: number, bytes: number, fromCache: boolean): void {
    const slot = Math.floor(nowMs / BUCKET_MS);
    const idx = ((slot % BUCKET_COUNT) + BUCKET_COUNT) % BUCKET_COUNT;
    if (this._bucketSlotIndex[idx] !== slot) {
      this._bucketSlotIndex[idx] = slot;
      this._netBuckets[idx] = 0;
      this._cacheBuckets[idx] = 0;
    }
    if (fromCache) {
      this._cacheBuckets[idx] = this._cacheBuckets[idx]! + bytes;
    } else {
      this._netBuckets[idx] = this._netBuckets[idx]! + bytes;
    }
  }

  private _updatePeakNetSpeed(nowMs: number): void {
    const curSlot = Math.floor(nowMs / BUCKET_MS);
    let netWindowBytes = 0;
    for (let i = 0; i < WINDOW_BUCKETS; i++) {
      const slot = curSlot - i;
      const idx = ((slot % BUCKET_COUNT) + BUCKET_COUNT) % BUCKET_COUNT;
      if (this._bucketSlotIndex[idx] === slot) {
        netWindowBytes += this._netBuckets[idx]!;
      }
    }
    const bps = netWindowBytes / ((WINDOW_BUCKETS * BUCKET_MS) / 1000);
    if (bps > this._peakNetBytesPerSec) {
      this._peakNetBytesPerSec = bps;
    }
  }

  private _distributeToBuckets(startMs: number, endMs: number, bytes: number, fromCache: boolean): void {
    const endSlot = Math.floor(endMs / BUCKET_MS);
    const minSlot = endSlot - BUCKET_COUNT + 1;
    const startSlot = Math.max(minSlot, Math.floor(startMs / BUCKET_MS));
    const span = Math.max(1, endSlot - startSlot + 1);
    const perSlot = bytes / span;
    const target = fromCache ? this._cacheBuckets : this._netBuckets;

    for (let s = startSlot; s <= endSlot; s++) {
      const idx = ((s % BUCKET_COUNT) + BUCKET_COUNT) % BUCKET_COUNT;
      if (this._bucketSlotIndex[idx] !== s) {
        this._bucketSlotIndex[idx] = s;
        this._netBuckets[idx] = 0;
        this._cacheBuckets[idx] = 0;
      }
      target[idx] = target[idx]! + perSlot;
    }
  }
}
