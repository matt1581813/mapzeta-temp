// Adapted from the accepted Cesium fork (Apache-2.0,CesiumJS Contributors).
// Frozen initialization source and tests:artifacts/migration/externalImageWarmup/reference/sourceIdentity.json.

/** Cold-only diagnostic result;real later uploads retain their original error path. */
export interface ExternalImageCopyWarmup {
  readonly status: 'complete' | 'failed' | 'unsupported';
  /** The accepted canonical imagery upload format;this does not claim to prewarm sRGB lunar uploads. */
  readonly formats: readonly GPUTextureFormat[];
  readonly message?: string;
}

const formats: readonly GPUTextureFormat[] = Object.freeze(['rgba8unorm']);

/** Compile the browser's lazy external-image copy pipeline once,before this device's first Scene frame.
 * @param device Newly acquired Scene device;no frame/renderer has been published yet.
 * @returns Frozen outcome after releasing the sole1x1 texture and bitmap,including optional-prewarm failure.
 * @throws Device loss during startup or native cleanup failure;ordinary copy/bitmap/validation/completion failures remain optional-prewarm outcomes.
 */
export async function prewarmExternalImageCopy(device: GPUDevice): Promise<ExternalImageCopyWarmup> {
  // This optional optimization is negotiated once at the native initialization boundary.
  // Missing bitmap/copy/completion APIs must not prevent a renderer that does not upload external images from starting.
  if (
    typeof createImageBitmap !== 'function' ||
    typeof ImageData !== 'function' ||
    typeof device.queue.copyExternalImageToTexture !== 'function' ||
    typeof device.queue.onSubmittedWorkDone !== 'function'
  ) {
    return Object.freeze({ status: 'unsupported', formats });
  }
  let bitmap: ImageBitmap | undefined;
  let texture: GPUTexture | undefined;
  let message: string | undefined;
  let copied = false;
  let lost: GPUDeviceLostInfo | undefined;
  // Native ownership can end during either await below.Unlike an optional copy failure,a lost device cannot be published as an initialized Backend.
  void device.lost.then((info) => {
    lost = info;
  });
  try {
    bitmap = await createImageBitmap(new ImageData(new Uint8ClampedArray(4), 1, 1));
    if (lost === undefined) {
      device.pushErrorScope('validation');
      try {
        texture = device.createTexture({
          label: 'MapZeta external image copy warmup',
          size: { width: 1, height: 1 },
          format: 'rgba8unorm',
          usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
        });
        device.queue.copyExternalImageToTexture(
          { source: bitmap, flipY: false },
          { texture, premultipliedAlpha: false },
          { width: 1, height: 1 }
        );
        copied = true;
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      } finally {
        // Pop at the native ownership boundary,before waiting for GPU progress;another caller cannot inherit this scope.
        try {
          const validation = await device.popErrorScope();
          if (validation !== null) {
            message ??= validation.message;
          }
        } catch (error) {
          message ??= error instanceof Error ? error.message : String(error);
        }
      }
      // The old measured first-copy compile is intentionally outside rendering.This is one initialization wait,never a frame gate.
      if (copied) {
        await device.queue.onSubmittedWorkDone();
      }
    }
  } catch (error) {
    message ??= error instanceof Error ? error.message : String(error);
  } finally {
    texture?.destroy();
    bitmap?.close();
  }
  if (lost !== undefined) {
    throw new Error(`WebGPU device lost during image-copy warmup: ${lost.message}`);
  }
  return Object.freeze(
    message === undefined ? { status: 'complete', formats } : { status: 'failed', formats, message }
  );
}
