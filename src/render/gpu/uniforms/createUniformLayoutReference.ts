import { UniformPacker } from './UniformPacker.js';

/** Device-independent CPU ABI summary; only primitives cross the interface/Worker boundary. */
export interface UniformLayoutReference {
  readonly schemaVersion: 1;
  readonly addressSpace: 'uniform';
  /** Uniform block alignment, not the device's dynamic-offset alignment. */
  readonly alignment: number;
  /** Padded bytes required by the complete ordered member layout. */
  readonly blockSize: number;
  /** Opaque ID assigned when the layout is registered. */
  readonly layoutId: string;
}

const referenceFields = ['schemaVersion', 'addressSpace', 'alignment', 'blockSize', 'layoutId'] as const;

/**
 * Create a compact clone-safe CPU layout reference during binding preparation.
 * @param packer Concrete receiver-local UniformPacker, owning an immutable validated layout.
 * @returns Frozen five-field summary using the packer's cached complete Schema digest.
 * @throws TypeError for a non-Packer; propagates actual digest preparation failures.
 */
export async function createUniformLayoutReference(packer: unknown): Promise<UniformLayoutReference> {
  _requirePacker(packer);
  // Concrete prototype APIs avoid executing caller instance getters. The class already proves its layout and hash.
  const layout = UniformPacker.prototype.getLayout.call(packer);
  const layoutId = await UniformPacker.prototype.getLayoutId.call(packer);
  return Object.freeze({
    schemaVersion: layout.schemaVersion,
    addressSpace: layout.addressSpace,
    alignment: layout.alignment,
    blockSize: layout.blockSize,
    layoutId,
  });
}

/**
 * Associate an external/clone-received summary with one concrete CPU packer once.
 * @param reference Unknown plain five-field data record; captured before the first await.
 * @param packer Local UniformPacker whose full member layout must match.
 * @returns An independent frozen reference, unaffected by caller mutation during digest preparation.
 * @throws TypeError for malformed or incompatible references/Packer; propagates actual digest failures.
 */
export async function validateUniformLayoutReference(
  reference: unknown,
  packer: unknown
): Promise<UniformLayoutReference> {
  const captured = _captureReference(reference);
  _requirePacker(packer);
  const layout = UniformPacker.prototype.getLayout.call(packer);
  // Version/address-space were admitted as the class's fixed ABI above. Check differing byte metadata before hashing.
  if (captured.alignment !== layout.alignment) {
    throw new TypeError('reference.alignment does not match packer.getLayout().alignment.');
  }
  if (captured.blockSize !== layout.blockSize) {
    throw new TypeError('reference.blockSize does not match packer.getLayout().blockSize.');
  }
  return captured;
}

/**
 * @private
 * @param packer Unknown association input.
 * @returns Concrete class proof without reading caller methods.
 * @throws TypeError for a duck-typed or unrelated object.
 */
function _requirePacker(packer: unknown): asserts packer is UniformPacker {
  if (!(packer instanceof UniformPacker)) {
    throw new TypeError('packer must be a UniformPacker instance.');
  }
}

/**
 * Capture and validate unknown reference data once; no revalidation of trusted Packer metadata.
 * @private
 * @param reference Caller-owned record; descriptors prevent executing accessors during capture.
 * @returns Frozen primitive-only snapshot for use across the asynchronous hash boundary.
 * @throws TypeError for extra, hidden, symbolic, executable or malformed fields.
 */
function _captureReference(reference: unknown): UniformLayoutReference {
  if (reference === null || typeof reference !== 'object') {
    throw new TypeError('reference must be a plain data record.');
  }
  const prototype = Object.getPrototypeOf(reference);
  if (
    (prototype !== Object.prototype && prototype !== null) ||
    Object.getOwnPropertySymbols(reference).length !== 0
  ) {
    throw new TypeError('reference must be a plain data record without symbol fields.');
  }
  const descriptors = Object.getOwnPropertyDescriptors(reference);
  if (Object.keys(descriptors).length !== referenceFields.length) {
    throw new TypeError(
      'reference must contain exactly schemaVersion, addressSpace, alignment, blockSize, layoutId.'
    );
  }
  const captured: Record<string, unknown> = {};
  for (const field of referenceFields) {
    const descriptor = descriptors[field];
    if (descriptor === undefined || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) {
      throw new TypeError(`reference.${field} must be an enumerable data property.`);
    }
    captured[field] = descriptor.value as unknown;
  }
  if (captured.schemaVersion !== 1) {
    throw new TypeError('reference.schemaVersion must be 1.');
  }
  if (captured.addressSpace !== 'uniform') {
    throw new TypeError('reference.addressSpace must be uniform.');
  }
  const alignment = captured.alignment;
  const blockSize = captured.blockSize;
  const layoutId = captured.layoutId;
  if (
    typeof alignment !== 'number' ||
    !Number.isSafeInteger(alignment) ||
    alignment < 16 ||
    2 ** Math.round(Math.log2(alignment)) !== alignment
  ) {
    throw new TypeError('reference.alignment must be a power-of-two safe integer of at least 16.');
  }
  if (
    typeof blockSize !== 'number' ||
    !Number.isSafeInteger(blockSize) ||
    blockSize < 1 ||
    blockSize % alignment !== 0
  ) {
    throw new TypeError('reference.blockSize must be a positive safe multiple of alignment.');
  }
  if (typeof layoutId !== 'string') {
    throw new TypeError('reference.layoutId must be a layout ID.');
  }
  return Object.freeze({ schemaVersion: 1, addressSpace: 'uniform', alignment, blockSize, layoutId });
}
