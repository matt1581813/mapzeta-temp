import type { Matrix4 } from '@cesium/core';
import type { NativeLodDirectory } from '../../../shared/nanite/NativeLodDirectory.js';
import { NativeLodState } from './NativeLodState.js';
import type { NativeLodGeometryPreparation, NativeLodOptions } from './NativeLodState.js';
import { prepareNativeGpuLod, writeNativeGpuLodReadiness } from './prepareNativeGpuLod.js';
import type { NativeGpuLodData } from './prepareNativeGpuLod.js';

/** The argument buffer contains either five-word indexed commands or a count and three-word cluster entries. */
export type NativeGpuLodOutput = 'indexed' | 'cluster-list';

export interface NativeGpuLodBatchEntry {
  readonly directory: NativeLodDirectory;
  readonly modelMatrix: Matrix4;
  /** Cluster index offsets supplied by the retained geometry-address owner. */
  readonly firstIndices?: Uint32Array;
  readonly options?: NativeLodOptions;
  /** Static placement arrays already prepared by the model set. Residency stays independently owned. */
  readonly geometryPreparation?: NativeLodGeometryPreparation;
  /** Exported GPU routing, in the same resource order as the directory. */
  readonly topology?: Uint32Array;
  /** Accepted root's physical index address and geometry BANK before the first metadata upload. */
  readonly installedRoot?: { readonly bank: number; readonly indexBase: number };
}

export interface NativeGpuLodBatchComponentData {
  readonly source: NativeLodState;
  readonly data: NativeGpuLodData;
  readonly bank: number;
  readonly localIndex: number;
  readonly recordWord: number;
  readonly maskWord: number;
  /** Absolute offset into this BANK's contiguous page request span, in u32 words. */
  readonly requestWord: number;
  readonly argumentWord: number;
  readonly readyWord: number;
  readonly readyView: Uint32Array;
  readonly installedRootBank: number | undefined;
}

export interface NativeGpuLodBatchBankData {
  readonly components: readonly number[];
  readonly metadata: Uint32Array;
  /** Header, active IDs, eight-word records, then original component-local readiness arrays. */
  readonly states: Uint32Array;
  readonly stateFloats: Float32Array;
  readonly prefixWords: number;
  readonly maskWords: number;
  /** Start of the packed page requests after all cluster masks and history words. */
  readonly requestWord: number;
  readonly argumentWords: number;
}

export interface NativeGpuLodBatchPreparation {
  readonly components: readonly NativeGpuLodBatchComponentData[];
  readonly banks: readonly NativeGpuLodBatchBankData[];
}

interface PreparedComponent {
  readonly source: NativeLodState;
  readonly data: NativeGpuLodData;
  readonly argumentWords: number;
  readonly installedRootBank: number | undefined;
}

interface BackgroundScheduler {
  postTask?: (callback: () => void, options?: { readonly priority?: string }) => Promise<void>;
  yield?: () => Promise<void>;
}

const HANDOFF_TOPOLOGY_SLICE_MS = 1.5;

function yieldBackgroundSlice(): Promise<void> {
  const hostScheduler = (globalThis as { readonly scheduler?: BackgroundScheduler }).scheduler;
  if (typeof hostScheduler?.postTask === 'function') {
    return hostScheduler.postTask(() => {}, { priority: 'background' });
  }
  if (typeof hostScheduler?.yield === 'function') {
    return hostScheduler.yield();
  }
  return new Promise<void>((resolve) => setTimeout(resolve, 0));
}

function prepareOneLodComponent(
  entry: NativeGpuLodBatchEntry,
  output: NativeGpuLodOutput
): PreparedComponent {
  const source = new NativeLodState(
    entry.directory,
    entry.modelMatrix,
    entry.options,
    entry.geometryPreparation
  );
  if (entry.firstIndices !== undefined && entry.firstIndices.length !== source.selected.length) {
    throw new RangeError('GPU LOD requires one retained physical firstIndex per cluster.');
  }
  const data = prepareNativeGpuLod(
    entry.directory,
    source.borrowPreparedData(),
    entry.firstIndices,
    entry.topology
  );
  const root = entry.installedRoot;
  if (root !== undefined) {
    source.setPageReady(0, true);
    const base = data.words[6]!;
    const delta = root.indexBase - data.source.indices[0]!;
    for (let cluster = 0; cluster < data.source.pageClusterBase[1]!; cluster++) {
      data.words[base + cluster * 12 + 8] = data.source.indices[cluster]! + delta;
    }
  }
  const argumentWords = output === 'indexed' ? data.clusters * 5 : 1 + data.clusters * 3;
  return { source, data, argumentWords, installedRootBank: root?.bank };
}

/**
 * Prepare GPU LOD handoff topology across bounded background slices so large tile cohorts do not
 * stall Scene Worker rAF frames during GPU handoff.
 */
export async function prepareHandoffTopology(
  entries: readonly NativeGpuLodBatchEntry[],
  limits: Pick<
    GPUSupportedLimits,
    'maxBufferSize' | 'maxStorageBufferBindingSize' | 'maxComputeWorkgroupsPerDimension'
  >,
  output: NativeGpuLodOutput = 'indexed'
): Promise<NativeGpuLodBatchPreparation> {
  const prepared: PreparedComponent[] = [];
  let sliceStartMs = performance.now();
  for (let i = 0; i < entries.length; i++) {
    prepared.push(prepareOneLodComponent(entries[i]!, output));
    if (i + 1 < entries.length && performance.now() - sliceStartMs >= HANDOFF_TOPOLOGY_SLICE_MS) {
      await yieldBackgroundSlice();
      sliceStartMs = performance.now();
    }
  }
  return prepareNativeGpuLodBatch(entries, limits, output, prepared);
}

/** Prepare bounded physical storage banks from logical components once; no caller-defined driver-size split. */
export function prepareNativeGpuLodBatch(
  entries: readonly NativeGpuLodBatchEntry[],
  limits: Pick<
    GPUSupportedLimits,
    'maxBufferSize' | 'maxStorageBufferBindingSize' | 'maxComputeWorkgroupsPerDimension'
  >,
  output: NativeGpuLodOutput = 'indexed',
  supplied?: readonly PreparedComponent[]
): NativeGpuLodBatchPreparation {
  if (entries.length === 0) {
    throw new RangeError('GPU LOD batch requires at least one component.');
  }
  const maximumWords = Math.floor(Math.min(limits.maxBufferSize, limits.maxStorageBufferBindingSize) / 4);
  const prepared = supplied ?? entries.map((entry) => prepareOneLodComponent(entry, output));
  const groups: number[][] = [];
  let group: number[] = [];
  let metadataWords = 0;
  let readyWords = 0;
  let maskWords = 0;
  let argumentWords = 0;
  for (let index = 0; index < prepared.length; index++) {
    const { data, argumentWords: args } = prepared[index]!;
    const masks = data.clusters * 4 + data.pages + 2;
    if (Math.max(data.words.length, 10 + data.readinessWords, masks, args) > maximumWords) {
      throw new RangeError('An admitted GPU LOD component exceeds the granted storage window.');
    }
    if (
      group.length > 0 &&
      (group.length === limits.maxComputeWorkgroupsPerDimension ||
        Math.max(
          metadataWords + data.words.length,
          1 + (group.length + 1) * 9 + readyWords + data.readinessWords,
          maskWords + masks,
          argumentWords + args
        ) > maximumWords)
    ) {
      groups.push(group);
      group = [];
      metadataWords = readyWords = maskWords = argumentWords = 0;
    }
    group.push(index);
    metadataWords += data.words.length;
    readyWords += data.readinessWords;
    maskWords += masks;
    argumentWords += args;
  }
  groups.push(group);
  const components: NativeGpuLodBatchComponentData[] = new Array(entries.length);
  const banks = groups.map((indices, bank) => {
    const prefixWords = 1 + indices.length * 9;
    const metadata = new Uint32Array(
      indices.reduce((sum, index) => sum + prepared[index]!.data.words.length, 0)
    );
    const states = new Uint32Array(
      prefixWords + indices.reduce((sum, index) => sum + prepared[index]!.data.readinessWords, 0)
    );
    const stateFloats = new Float32Array(states.buffer);
    const requestStart = indices.reduce((sum, index) => sum + prepared[index]!.data.clusters * 4 + 2, 0);
    states[0] = indices.length;
    let metadataWord = 0;
    let readyWord = prefixWords;
    let maskWord = 0;
    let requestWord = requestStart;
    let argumentWord = 0;
    for (let localIndex = 0; localIndex < indices.length; localIndex++) {
      const index = indices[localIndex]!;
      const item = prepared[index]!;
      const recordWord = 1 + indices.length + localIndex * 8;
      const readyView = new Uint32Array(states.buffer, readyWord * 4, item.data.readinessWords);
      states.set([metadataWord, readyWord, maskWord, argumentWord, 0, 1, 0, 0], recordWord);
      metadata.set(item.data.words, metadataWord);
      metadata[metadataWord + 15] = requestWord;
      writeNativeGpuLodReadiness(item.data, readyView);
      components[index] = {
        source: item.source,
        data: item.data,
        installedRootBank: item.installedRootBank,
        bank,
        localIndex,
        recordWord,
        maskWord,
        requestWord,
        argumentWord,
        readyWord,
        readyView,
      };
      metadataWord += item.data.words.length;
      readyWord += item.data.readinessWords;
      maskWord += item.data.clusters * 4 + 2;
      requestWord += item.data.pages;
      argumentWord += item.argumentWords;
    }
    return {
      components: indices,
      metadata,
      states,
      stateFloats,
      prefixWords,
      maskWords: requestWord,
      requestWord: requestStart,
      argumentWords: argumentWord,
    };
  });
  return { components, banks };
}
