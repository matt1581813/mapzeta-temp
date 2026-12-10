import type { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { NativeGpuLodBatch } from '../../../src/render/features/virtualGeometry/NativeGpuLodBatch.js';
import type { NativeGpuLodBatchEntry } from '../../../src/render/features/virtualGeometry/prepareNativeGpuLodBatch.js';

interface AdmissionFacts {
  readonly nativeMaxBufferSize: number;
  readonly nativeMaxStorageBufferBindingSize: number;
  readonly admissionBytes: number;
  readonly buffers: { label: string | undefined; size: number; usage: number }[];
  banks: number;
  limitsRestored: boolean;
  createBufferRestored: boolean;
}

let facts: AdmissionFacts | undefined;

/** Test-only cold admission of a smaller storage window; the native device and every GPU allocation remain real. */
export async function createNativeGpuLodAcceptanceBatch(
  backend: WebGPUBackend,
  entries: readonly NativeGpuLodBatchEntry[]
): Promise<NativeGpuLodBatch> {
  const device = backend.device;
  const limits = device.limits;
  const originalCreate = device.createBuffer;
  const limitsProperty = Object.getOwnPropertyDescriptor(device, 'limits');
  const createProperty = Object.getOwnPropertyDescriptor(device, 'createBuffer');
  const current: AdmissionFacts = {
    nativeMaxBufferSize: limits.maxBufferSize,
    nativeMaxStorageBufferBindingSize: limits.maxStorageBufferBindingSize,
    admissionBytes: 8192,
    buffers: [],
    banks: 0,
    limitsRestored: false,
    createBufferRestored: false,
  };
  facts = current;
  const admission = new Proxy(limits, {
    get(target, key) {
      if (key === 'maxBufferSize' || key === 'maxStorageBufferBindingSize') {
        return Math.min(current.admissionBytes, Reflect.get(target, key, target) as number);
      }
      // WebIDL capability getters retain their native receiver; this proxy exists only before Scene frames start.
      return Reflect.get(target, key, target) as unknown;
    },
  });
  Object.defineProperty(device, 'limits', { configurable: true, value: admission });
  device.createBuffer = (descriptor) => {
    current.buffers.push({ label: descriptor.label, size: descriptor.size, usage: descriptor.usage });
    return originalCreate.call(device, descriptor);
  };
  try {
    const batch = await NativeGpuLodBatch.create(backend, entries);
    current.banks = batch.inspect().banks;
    return batch;
  } finally {
    if (limitsProperty === undefined) {
      Reflect.deleteProperty(device, 'limits');
    } else {
      Object.defineProperty(device, 'limits', limitsProperty);
    }
    if (createProperty === undefined) {
      Reflect.deleteProperty(device, 'createBuffer');
    } else {
      Object.defineProperty(device, 'createBuffer', createProperty);
    }
    current.limitsRestored = device.limits === limits;
    current.createBufferRestored = device.createBuffer === originalCreate;
  }
}

/** One cold snapshot for the acceptance result; no capability proxy or counter remains in the frame loop. */
export function readNativeGpuLodAdmissionFacts(): AdmissionFacts | undefined {
  return facts;
}
