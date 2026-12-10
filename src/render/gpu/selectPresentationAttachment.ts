// Adapted from the accepted Cesium fork (Apache-2.0);formal source SHA is retained in the migration reference manifest.

/** Create an explicit current-frame view on browsers whose native WebIDL predates texture attachment shorthand.
 * @param texture Current canvas texture borrowed by the Backend's existing presentation lifetime owner.
 * @returns A fresh explicit view;the caller never caches an expired presentation image.
 */
export function createPresentationTextureView(texture: GPUTexture): GPUTextureView {
  return texture.createView();
}

/**
 * @private
 * @param texture Current native canvas lease.
 * @returns The same live texture as a standard color attachment,without a Blink GPUTextureView wrapper.
 */
function _getPresentationTexture(texture: GPUTexture): GPUTexture {
  return texture;
}

/** Select the native presentation attachment conversion once at device initialization.
 * The fixed valid1x1 descriptor probes only the WebIDL texture/view boundary.
 * A synchronous TypeError selects explicit views on older browsers;other failures
 * propagate. The probe is never submitted and its texture always retires here.
 * Selected frame functions own no resources and perform no feature/parameter checks.
 * @param device Initialized Scene Worker device;GPU ownership stays in the existing Backend.
 * @param format Already selected native canvas format.
 * @returns The retained frame conversion into WebGPU's color-attachment view type.
 * @throws Native allocation/encoder/pass errors other than the specific WebIDL rejection.
 */
export function selectPresentationAttachment(
  device: GPUDevice,
  format: GPUTextureFormat
): (texture: GPUTexture) => GPURenderPassColorAttachment['view'] {
  const texture = device.createTexture({
    label: 'MapZeta presentation attachment capability',
    size: { width: 1, height: 1 },
    format,
    usage: GPUTextureUsage.RENDER_ATTACHMENT,
  });
  try {
    const encoder = device.createCommandEncoder();
    let pass: GPURenderPassEncoder;
    try {
      pass = encoder.beginRenderPass({
        colorAttachments: [
          { view: texture, loadOp: 'clear', storeOp: 'discard', clearValue: { r: 0, g: 0, b: 0, a: 0 } },
        ],
      });
    } catch (error) {
      if (error instanceof TypeError) {
        return createPresentationTextureView;
      }
      throw error;
    }
    pass.end();
    return _getPresentationTexture;
  } finally {
    texture.destroy();
  }
}
