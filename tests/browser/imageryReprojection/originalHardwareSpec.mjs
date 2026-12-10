import {Rectangle} from "@cesium/core";
import {getWebGPUBufferUsage,getWebGPUMapMode} from "./constants.mjs";
import {createNativeHardwareOwners,HardwareReprojection as WebGPUImageryReprojection,HardwareTexture as WebGPUImageryTexture} from "./hardwareAdapter.js";
const TextureMinificationFilter={LINEAR:9729},TextureMagnificationFilter={LINEAR:9729};

const HARDWARE_GATE_MARKER = "__CESIUM_WEBGPU_SHADER_HARDWARE_GATE__";

let adapterLogged = false;

// Reuse only the original independent readback/reference calculations in supplemental profile/lifecycle tests.
export {readMip,findMismatch,maximumDelta,createReferenceOutput,createBoxAverage,createPatternImage,createHardwareOwners,finishHardwareAudit};

/**
 * Aligns a row's byte length to the WebGPU copy-buffer requirement.
 * @param {number} value Unaligned byte length.
 * @param {number} alignment Required byte alignment.
 * @returns {number} Aligned byte length.
 * @private
 */
function alignTo(value, alignment) {
  return Math.ceil(value / alignment) * alignment;
}

/**
 * Computes the dimensions of each legal mip level.
 * @param {number} width Level-zero width.
 * @param {number} height Level-zero height.
 * @param {number} mipLevelCount Number of levels.
 * @returns {Array<{width:number,height:number}>} Ordered mip dimensions.
 * @private
 */
function getMipDimensions(width, height, mipLevelCount) {
  const dimensions = [];
  let mipWidth = width;
  let mipHeight = height;
  for (let level = 0; level < mipLevelCount; ++level) {
    dimensions.push({ width: mipWidth, height: mipHeight });
    mipWidth = Math.max(1, Math.floor(mipWidth / 2));
    mipHeight = Math.max(1, Math.floor(mipHeight / 2));
  }
  return dimensions;
}

/**
 * Reads one texture mip level through a GPU copy and maps the result.
 * @param {GPUDevice} device Device that owns the texture.
 * @param {GPUTexture} texture Texture containing the mip level.
 * @param {number} level Mip level to read.
 * @param {number} width Mip width in texels.
 * @param {number} height Mip height in texels.
 * @returns {Promise<Uint8Array>} Tightly packed RGBA texel bytes.
 * @throws {Error} If the device copy or map operation fails.
 * @private
 */
async function readMip(device, texture, level, width, height) {
  const bufferUsage = getWebGPUBufferUsage();
  const bytesPerRow = alignTo(width * 4, 256);
  const readback = device.createBuffer({
    label: `Imagery reprojection readback ${level}`,
    size: bytesPerRow * height,
    usage: bufferUsage.COPY_DST | bufferUsage.MAP_READ,
  });
  try {
    const encoder = device.createCommandEncoder({
      label: `Imagery reprojection readback ${level}`,
    });
    encoder.copyTextureToBuffer(
      { texture, mipLevel: level },
      { buffer: readback, bytesPerRow, rowsPerImage: height },
      { width, height, depthOrArrayLayers: 1 },
    );
    device.queue.submit([encoder.finish()]);
    await device.queue.onSubmittedWorkDone();
    await readback.mapAsync(getWebGPUMapMode().READ);
    const mapped = new Uint8Array(readback.getMappedRange());
    const result = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; ++y) {
      result.set(
        mapped.subarray(y * bytesPerRow, y * bytesPerRow + width * 4),
        y * width * 4,
      );
    }
    readback.unmap();
    return result;
  } finally {
    readback.destroy();
  }
}

/**
 * Reports the first channel that differs from an expected pixel buffer.
 * @param {Uint8Array} pixels Tightly packed RGBA texels.
 * @param {Float64Array} expected Expected channel values in the same layout.
 * @param {number} tolerance Per-channel absolute tolerance.
 * @returns {(object|undefined)} First mismatch description, or undefined when all channels match.
 * @private
 */
function findMismatch(pixels, expected, tolerance) {
  let maximumDelta = 0;
  for (let index = 0; index < pixels.length; ++index) {
    const delta = Math.abs(pixels[index] - expected[index]);
    if (delta > maximumDelta) {
      maximumDelta = delta;
    }
    if (delta > tolerance) {
      return {
        index,
        channel: index % 4,
        actual: pixels[index],
        expected: expected[index],
        maximumDelta,
      };
    }
  }
  return undefined;
}

/**
 * Reports the largest per-channel difference between two buffers.
 * @param {ArrayLike<number>} left First channel buffer.
 * @param {ArrayLike<number>} right Second channel buffer.
 * @returns {number} Largest absolute difference.
 * @throws {Error} If the buffers have different lengths.
 * @private
 */
function maximumDelta(left, right) {
  if (left.length !== right.length) {
    throw new Error("Reprojection comparison requires equal buffer lengths.");
  }
  let maximum = 0;
  for (let index = 0; index < left.length; ++index) {
    const delta = Math.abs(left[index] - right[index]);
    if (delta > maximum) {
      maximum = delta;
    }
  }
  return maximum;
}

/**
 * Builds an asymmetric numbered-grid source image.
 *
 * The pattern differs on both axes (16-texel vertical and horizontal bands
 * with distinct offsets, alternating 32-texel blocks, and a varying alpha
 * channel) so any vertical flip, horizontal shift, or Mercator-versus-linear
 * mistake changes the measured pixels.
 *
 * @param {number} width Source width.
 * @param {number} height Source height.
 * @param {boolean} [inverted=false] Whether to invert the vertical band numbering.
 * @returns {ImageData} Source image without orientation metadata.
 * @throws {TypeError} If the size is not a positive integer pair.
 * @private
 */
function createPatternImage(width, height, inverted = false) {
  if (width < 1 || height < 1) {
    throw new TypeError("A reprojection pattern needs positive dimensions.");
  }
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; ++y) {
    for (let x = 0; x < width; ++x) {
      const offset = (y * width + x) * 4;
      const verticalBand = Math.floor(x / 16);
      const horizontalBand = Math.floor(y / 16);
      const numberedBand = inverted
        ? Math.floor((height - 1 - y) / 16)
        : horizontalBand;
      data[offset] = (verticalBand * 24 + 8) % 256;
      data[offset + 1] = (numberedBand * 24 + 40) % 256;
      data[offset + 2] =
        ((Math.floor(x / 32) + Math.floor(y / 32)) % 2) * 200 + 20;
      data[offset + 3] = 96 + (Math.floor(x / 8) % 4) * 40;
    }
  }
  return new ImageData(data, width, height);
}

/**
 * Returns the original Cesium Mercator Y for one latitude.
 * @param {number} latitude Latitude in radians.
 * @returns {number} Web Mercator Y value.
 * @private
 */
function mercatorY(latitude) {
  const sinLatitude = Math.sin(latitude);
  return 0.5 * Math.log((1.0 + sinLatitude) / (1.0 - sinLatitude));
}

/**
 * Reproduces the original Cesium 2-by-64 mesh row T values independently.
 *
 * Rows interpolate latitude linearly and carry a separately computed Mercator
 * fraction, exactly like `ImageryLayer.reprojectToGeographic`. This reference
 * intentionally does not call the production mesh helper.
 *
 * @param {Rectangle} rectangle Geographic source rectangle in radians.
 * @param {boolean} [mercator=true] Whether to apply the Mercator fraction; false yields the linear-in-latitude alternative used to prove the test discriminates.
 * @returns {Float64Array} Sixty-four row T values from south to north.
 * @private
 */
function createReferenceRowT(rectangle, mercator = true) {
  const south = rectangle.south;
  const north = rectangle.north;
  const southY = mercatorY(south);
  const northY = mercatorY(north);
  const oneOverMercatorHeight = 1.0 / (northY - southY);
  const rows = new Float64Array(64);
  for (let index = 0; index < 64; ++index) {
    const fraction = index / 63.0;
    const latitude = south + (north - south) * fraction;
    rows[index] = mercator
      ? (mercatorY(latitude) - southY) * oneOverMercatorHeight
      : fraction;
  }
  return rows;
}

/**
 * Samples one RGBA buffer with texel-center bilinear filtering and clamp-to-edge.
 * @param {ArrayLike<number>} pixels Source channel buffer.
 * @param {number} width Source width in texels.
 * @param {number} height Source height in texels.
 * @param {number} u Horizontal texture coordinate.
 * @param {number} v Vertical texture coordinate.
 * @returns {Float64Array} Four filtered channel values.
 * @throws {Error} If the buffer length does not match the size.
 * @private
 */
function sampleBilinear(pixels, width, height, u, v) {
  if (pixels.length !== width * height * 4) {
    throw new Error("Reprojection reference requires packed RGBA pixels.");
  }
  const x = u * width - 0.5;
  const y = v * height - 0.5;
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const fractionX = x - x0;
  const fractionY = y - y0;
  const clampX0 = Math.min(Math.max(x0, 0), width - 1);
  const clampX1 = Math.min(Math.max(x0 + 1, 0), width - 1);
  const clampY0 = Math.min(Math.max(y0, 0), height - 1);
  const clampY1 = Math.min(Math.max(y0 + 1, 0), height - 1);
  const result = new Float64Array(4);
  for (let channel = 0; channel < 4; ++channel) {
    const topLeft = pixels[(clampY0 * width + clampX0) * 4 + channel];
    const topRight = pixels[(clampY0 * width + clampX1) * 4 + channel];
    const bottomLeft = pixels[(clampY1 * width + clampX0) * 4 + channel];
    const bottomRight = pixels[(clampY1 * width + clampX1) * 4 + channel];
    const top = topLeft * (1.0 - fractionX) + topRight * fractionX;
    const bottom = bottomLeft * (1.0 - fractionX) + bottomRight * fractionX;
    result[channel] = top * (1.0 - fractionY) + bottom * fractionY;
  }
  return result;
}

/**
 * Computes the expected reprojection output for one source texture state.
 *
 * Output rows follow Cesium's south-to-north texture row order. Each row maps
 * to the piecewise-linear 2-by-64 mesh row T, and the fragment stage samples
 * the source texture bilinearly with clamp-to-edge.
 *
 * @param {ArrayLike<number>} sourcePixels Source content in texture space.
 * @param {number} width Output width in texels.
 * @param {number} height Output height in texels.
 * @param {Rectangle} rectangle Geographic source rectangle in radians.
 * @param {boolean} [mercator=true] Whether to use the Mercator row T or the linear alternative.
 * @returns {Float64Array} Expected channel values in packed RGBA order.
 * @throws {Error} If the source buffer length does not match the output size.
 * @private
 */
function createReferenceOutput(
  sourcePixels,
  width,
  height,
  rectangle,
  mercator = true,
) {
  const rowT = createReferenceRowT(rectangle, mercator);
  const expected = new Float64Array(width * height * 4);
  for (let y = 0; y < height; ++y) {
    // The mesh has 64 rows; a fragment at row y interpolates between the two
    // neighbouring mesh rows exactly as the GPU interpolates the varying.
    const meshCoordinate = ((y + 0.5) / height) * 63.0;
    const lower = Math.min(63, Math.floor(meshCoordinate));
    const upper = Math.min(63, lower + 1);
    const fraction = meshCoordinate - lower;
    const textureV = rowT[lower] * (1.0 - fraction) + rowT[upper] * fraction;
    for (let x = 0; x < width; ++x) {
      const textureU = (x + 0.5) / width;
      const pixel = sampleBilinear(
        sourcePixels,
        width,
        height,
        textureU,
        textureV,
      );
      expected.set(pixel, (y * width + x) * 4);
    }
  }
  return expected;
}

/**
 * Computes the 2-by-2 box average of one mip level readback.
 * @param {Uint8Array} pixels Source level readback.
 * @param {number} width Source level width.
 * @param {number} height Source level height.
 * @returns {Float64Array} Expected next-level channel values.
 * @private
 */
function createBoxAverage(pixels, width, height) {
  const targetWidth = Math.max(1, Math.floor(width / 2));
  const targetHeight = Math.max(1, Math.floor(height / 2));
  const expected = new Float64Array(targetWidth * targetHeight * 4);
  for (let y = 0; y < targetHeight; ++y) {
    for (let x = 0; x < targetWidth; ++x) {
      for (let channel = 0; channel < 4; ++channel) {
        let sum = 0;
        let samples = 0;
        for (let offsetY = 0; offsetY < 2; ++offsetY) {
          for (let offsetX = 0; offsetX < 2; ++offsetX) {
            const sampleX = Math.min(width - 1, x * 2 + offsetX);
            const sampleY = Math.min(height - 1, y * 2 + offsetY);
            sum += pixels[(sampleY * width + sampleX) * 4 + channel];
            samples += 1;
          }
        }
        expected[(y * targetWidth + x) * 4 + channel] = sum / samples;
      }
    }
  }
  return expected;
}

/**
 * Installs a temporary prototype audit that rejects every legacy WebGL context.
 * @returns {{requests:Array<string>,restore:function():void}} Context requests and restorer.
 * @throws {Error} If a canvas prototype cannot be instrumented.
 * @private
 */
function installContextAudit() {
  const requests = [];
  const restorers = [];
  let restored = false;
  const prototypes = [
    globalThis.HTMLCanvasElement?.prototype,
    globalThis.OffscreenCanvas?.prototype,
  ];
  for (const prototype of prototypes) {
    if (prototype === undefined) {
      continue;
    }
    const descriptor = Object.getOwnPropertyDescriptor(prototype, "getContext");
    if (descriptor === undefined || typeof descriptor.value !== "function") {
      continue;
    }
    const original = descriptor.value;
    Object.defineProperty(prototype, "getContext", {
      ...descriptor,
      value: function (type, ...options) {
        requests.push(type);
        if (type === "webgl" || type === "webgl2") {
          throw new Error(`WebGL context request is forbidden: ${type}.`);
        }
        return original.call(this, type, ...options);
      },
    });
    restorers.push(function () {
      Object.defineProperty(prototype, "getContext", descriptor);
    });
  }
  return {
    requests,
    restore() {
      if (restored) {
        return;
      }
      restored = true;
      for (let index = restorers.length - 1; index >= 0; --index) {
        restorers[index]();
      }
    },
  };
}

/**
 * Starts device validation capture for one real backend owner.
 * @param {WebGPURenderBackend} backend Backend whose uncaptured errors are observed.
 * @param {{requests:Array<string>,restore:function():void}} contextAudit Global canvas context audit.
 * @param {string} adapterDescription Lowercase adapter description from the selected adapter.
 * @returns {object} Hardware diagnostics state for one spec.
 * @throws {Error} If the backend cannot expose the required validation hooks.
 * @private
 */
function createHardwareAudit(backend, contextAudit, adapterDescription) {
  if (
    backend.uncapturedError === undefined ||
    typeof backend.uncapturedError.addEventListener !== "function" ||
    typeof backend.device?.pushErrorScope !== "function" ||
    typeof backend.device?.popErrorScope !== "function"
  ) {
    throw new Error(
      "The reprojection hardware gate requires uncaptured-error and validation-scope hooks.",
    );
  }
  const uncapturedErrors = [];
  const removeListener = backend.uncapturedError.addEventListener(
    function (error) {
      uncapturedErrors.push(error);
    },
  );
  if (typeof removeListener !== "function") {
    throw new Error(
      "The reprojection hardware gate could not detach its error listener.",
    );
  }
  backend.device.pushErrorScope("validation");
  return {
    contextTypes: contextAudit.requests,
    uncapturedErrors,
    removeListener,
    contextAudit,
    adapterDescription,
    validationScopeOpen: true,
  };
}

/**
 * Pops the validation scope and asserts a zero-error WebGPU context audit.
 * @param {object|undefined} audit Hardware diagnostics state from one spec.
 * @param {WebGPURenderBackend|undefined} backend Backend owning the validation scope.
 * @returns {Promise<void>} Resolves after all diagnostic assertions complete.
 * @throws {Error} If validation, uncaptured-error, adapter, or WebGL checks fail.
 * @private
 */
async function finishHardwareAudit(audit, backend) {
  if (audit === undefined || backend === undefined) {
    return;
  }
  try {
    let validationError;
    if (audit.validationScopeOpen) {
      audit.validationScopeOpen = false;
      validationError = await backend.device.popErrorScope();
    }
    audit.removeListener();
    expect(validationError)
      .withContext(validationError?.message ?? "validation scope")
      .toBeNull();
    expect(audit.uncapturedErrors)
      .withContext(
        audit.uncapturedErrors
          .map((error) => error?.message ?? String(error))
          .join("; ") || "uncaptured WebGPU errors",
      )
      .toEqual([]);
    expect(audit.adapterDescription).not.toMatch(/swiftshader|software|warp/u);
    expect(audit.contextTypes).toContain("webgpu");
    expect(audit.contextTypes).not.toContain("webgl");
    expect(audit.contextTypes).not.toContain("webgl2");
  } finally {
    audit.contextAudit.restore();
  }
}

/**
 * Returns adapter-info fields used to reject software WebGPU adapters.
 * @param {GPUAdapter} adapter Adapter selected by the backend.
 * @returns {Promise<string>} Lowercase adapter description.
 * @private
 */
async function getAdapterDescription(adapter) {
  let info = adapter?.info;
  if (info === undefined && typeof adapter?.requestAdapterInfo === "function") {
    info = await adapter.requestAdapterInfo();
  }
  if (info === undefined || info === null) {
    return "";
  }
  return [
    info.vendor,
    info.architecture,
    info.device,
    info.description,
    info.backend,
    info.driver,
  ]
    .filter((value) => typeof value === "string" && value.length > 0)
    .join(" ")
    .toLowerCase();
}

/**
 * Creates a WebGPU backend and its shared ShaderSystem for one hardware spec.
 * @returns {Promise<object>} Shared owners plus the hardware diagnostics state.
 * @throws {Error} If the hardware adapter/device cannot be created.
 * @private
 */
async function createHardwareOwners() {
  const contextAudit = installContextAudit();
  let backend;
  let system;
  try {
    const actual = await createNativeHardwareOwners();
    backend = actual.backend;
    system = actual.system;
    const adapterDescription = await getAdapterDescription(backend._adapter);
    return {
      backend,
      system,
      audit: createHardwareAudit(backend, contextAudit, adapterDescription),
    };
  } catch (error) {
    system?.destroy();
    backend?.destroy();
    contextAudit.restore();
    throw error;
  }
}

/**
 * Skips a hardware spec unless its dedicated native-WebGPU marker is enabled.
 * @returns {boolean} Whether the current spec may continue on native WebGPU.
 * @throws {Error} If the dedicated browser lacks WebGPU primitives.
 * @private
 */
function requireHardwareGate() {
  if (globalThis[HARDWARE_GATE_MARKER] !== true) {
    pending("Dedicated ChromeHeadlessWebGPUHardware launcher only.");
    return false;
  }
  if (
    typeof globalThis.OffscreenCanvas !== "function" ||
    navigator.gpu === undefined
  ) {
    throw new Error("The reprojection hardware gate requires WebGPU.");
  }
  return true;
}

/**
 * Returns the imagery layer filter record used by the reprojection specs.
 * @returns {{minificationFilter:number,magnificationFilter:number,_maximumAnisotropy:number}} Linear layer filter record.
 * @private
 */
function createLinearLayer() {
  return {
    minificationFilter: TextureMinificationFilter.LINEAR,
    magnificationFilter: TextureMagnificationFilter.LINEAR,
    _maximumAnisotropy: 16,
  };
}

/**
 * Uploads one pattern as a real Web Mercator source texture.
 * @param {object} owners Shared backend/ShaderSystem owners.
 * @param {number} width Source width in texels.
 * @param {number} height Source height in texels.
 * @param {boolean} [inverted=false] Whether to invert the pattern's vertical band numbering.
 * @returns {Promise<{handle:WebGPUImageryTexture,bitmap:ImageBitmap}>} Uploaded handle and the decoded bitmap it consumed.
 * @throws {Error} If decoding or uploading fails.
 * @private
 */
async function uploadSourceTexture(owners, width, height, inverted = false) {
  const bitmap = await createImageBitmap(
    createPatternImage(width, height, inverted),
    { imageOrientation: "flipY" },
  );
  try {
    const handle = await WebGPUImageryTexture.create(
      {
        webgpuShaderSystem: owners.system,
        renderBackend: owners.backend,
      },
      bitmap,
      createLinearLayer(),
    );
    return { handle, bitmap };
  } catch (error) {
    bitmap.close();
    throw error;
  }
}

/**
 * Encodes one prepared reprojection and submits it exactly once.
 * @param {object} owners Shared backend/ShaderSystem owners.
 * @param {object} reprojection Adapter that owns the handle.
 * @param {object} prepared Prepared handle to encode.
 * @param {object} [encoder] Optional caller encoder to reuse for several tasks.
 * @returns {Promise<object>} The encoder that received the commands.
 * @throws {Error} If encoding or submission fails.
 * @private
 */
async function encodeAndSubmit(owners, reprojection, prepared, encoder) {
  const targetEncoder =
    encoder ??
    owners.backend.device.createCommandEncoder({
      label: "Imagery reprojection hardware",
    });
  reprojection.encode(prepared, targetEncoder);
  return targetEncoder;
}

/**
 * Submits one caller-owned encoder and waits for queue completion.
 * @param {GPUDevice} device Device that owns the queue.
 * @param {GPUCommandEncoder} encoder Encoder holding the recorded commands.
 * @returns {Promise<void>} Resolves after the submitted work completed.
 * @throws {Error} If submission fails.
 * @private
 */
async function submitEncoder(device, encoder) {
  device.queue.submit([encoder.finish()]);
  await device.queue.onSubmittedWorkDone();
}

describe("Scene/WebGPUImageryReprojectionHardware", function () {
  it("reprojects an asymmetric source into every mip level of the render target", async function () {
    if (!requireHardwareGate()) {
      return;
    }
    let owners;
    let reprojection;
    const textures = [];
    let sourceHandle;
    let outputHandle;
    let prepared;
    try {
      owners = await createHardwareOwners();
      const { backend, system } = owners;
      const size = 256;
      const { handle, bitmap } = await uploadSourceTexture(owners, size, size);
      sourceHandle = handle;
      textures.push(bitmap);
      const sourcePixels = await readMip(
        backend.device,
        sourceHandle._texture.record.resource,
        0,
        size,
        size,
      );
      // The upload keeps the decoded bitmap orientation; the reprojection
      // reference below is computed from this measured source content.
      expect(sourcePixels[0]).toBeGreaterThan(0);

      // A wide latitude span makes the Mercator fraction differ strongly from
      // a linear-in-latitude coordinate, so this case can actually fail.
      const rectangle = new Rectangle(-0.5, 0.0, 0.5, 1.45);
      outputHandle = WebGPUImageryTexture.createRenderTarget(
        {
          webgpuShaderSystem: system,
          renderBackend: backend,
        },
        { width: size, height: size, mipLevelCount: 9 },
        createLinearLayer(),
      );
      reprojection = new WebGPUImageryReprojection({
        webgpuShaderSystem: system,
        renderBackend: backend,
      });
      prepared = await reprojection.prepare({
        sourceTexture: sourceHandle,
        outputTexture: outputHandle,
        rectangle,
      });
      // One reprojection pass plus eight shared mip transitions.
      expect(prepared.passCount).toBe(9);
      const encoder = await encodeAndSubmit(owners, reprojection, prepared);
      await submitEncoder(backend.device, encoder);
      expect(reprojection.release(prepared)).toBeTrue();
      prepared = undefined;

      const expected = createReferenceOutput(
        sourcePixels,
        size,
        size,
        rectangle,
      );
      const linearExpected = createReferenceOutput(
        sourcePixels,
        size,
        size,
        rectangle,
        false,
      );
      // The rectangle and pattern must distinguish piecewise Mercator T from
      // a linear-in-latitude coordinate; otherwise this case proves nothing.
      const discrimination = maximumDelta(expected, linearExpected);
      expect(discrimination).toBeGreaterThan(20);

      const dimensions = getMipDimensions(size, size, 9);
      const output = await readMip(
        backend.device,
        outputHandle._texture.record.resource,
        0,
        dimensions[0].width,
        dimensions[0].height,
      );
      const mismatch = findMismatch(output, expected, 2);
      expect(mismatch)
        .withContext(
          `level 0 mismatch ${JSON.stringify(mismatch)} (mercator vs linear delta ${discrimination})`,
        )
        .toBeUndefined();

      let previous = output;
      let maximumMipDelta = 0;
      for (let level = 1; level < dimensions.length; ++level) {
        const { width, height } = dimensions[level];
        const previousDimensions = dimensions[level - 1];
        const levelPixels = await readMip(
          backend.device,
          outputHandle._texture.record.resource,
          level,
          width,
          height,
        );
        const boxAverage = createBoxAverage(
          previous,
          previousDimensions.width,
          previousDimensions.height,
        );
        const delta = maximumDelta(levelPixels, boxAverage);
        if (delta > maximumMipDelta) {
          maximumMipDelta = delta;
        }
        const levelMismatch = findMismatch(levelPixels, boxAverage, 2);
        expect(levelMismatch)
          .withContext(
            `mip level ${level} mismatch ${JSON.stringify(levelMismatch)}`,
          )
          .toBeUndefined();
        previous = levelPixels;
      }
      console.log(
        `Imagery reprojection 256x256: mercator-vs-linear delta ${discrimination}, max mip box-average delta ${maximumMipDelta}`,
      );
      expect(sourceHandle.isDestroyed()).toBeFalse();
    } finally {
      try {
        await finishHardwareAudit(owners?.audit, owners?.backend);
      } finally {
        if (prepared !== undefined) {
          reprojection?.release(prepared);
        }
        reprojection?.destroy();
        outputHandle?.destroy();
        sourceHandle?.destroy();
        for (const entry of textures) {
          entry?.close?.();
        }
        owners?.system?.destroy();
        owners?.backend?.destroy();
      }
    }
  });

  it("matches the independent reference across latitudes and the date line", async function () {
    if (!requireHardwareGate()) {
      return;
    }
    let owners;
    const bitmaps = [];
    const sources = [];
    const outputs = [];
    try {
      owners = await createHardwareOwners();
      const { backend, system } = owners;
      const size = 64;
      const { handle: source, bitmap } = await uploadSourceTexture(
        owners,
        size,
        size,
      );
      sources.push(source);
      bitmaps.push(bitmap);
      const sourcePixels = await readMip(
        backend.device,
        source._texture.record.resource,
        0,
        size,
        size,
      );

      const cases = [
        new Rectangle(-0.35, -0.05, 0.35, 0.05),
        new Rectangle(-0.6, 0.5, 0.6, 0.7),
        new Rectangle(0.9, 1.0, 1.1, 1.2),
        new Rectangle(1.3, 1.35, 1.4, 1.45),
        new Rectangle(-0.5, -1.0, 0.5, 1.0),
        new Rectangle(3.0, -0.05, 3.2, 0.05),
      ];
      for (const rectangle of cases) {
        const output = WebGPUImageryTexture.createRenderTarget(
          {
            webgpuShaderSystem: system,
            renderBackend: backend,
          },
          { width: size, height: size, mipLevelCount: 7 },
          createLinearLayer(),
        );
        outputs.push(output);
        const reprojection = new WebGPUImageryReprojection({
          webgpuShaderSystem: system,
          renderBackend: backend,
        });
        try {
          const prepared = await reprojection.prepare({
            sourceTexture: source,
            outputTexture: output,
            rectangle,
          });
          const encoder = await encodeAndSubmit(owners, reprojection, prepared);
          await submitEncoder(backend.device, encoder);
          expect(reprojection.release(prepared)).toBeTrue();
          const pixels = await readMip(
            backend.device,
            output._texture.record.resource,
            0,
            size,
            size,
          );
          const expected = createReferenceOutput(
            sourcePixels,
            size,
            size,
            rectangle,
          );
          const mismatch = findMismatch(pixels, expected, 2);
          expect(mismatch)
            .withContext(
              `rectangle ${JSON.stringify(rectangle)} mismatch ${JSON.stringify(mismatch)}`,
            )
            .toBeUndefined();
        } finally {
          reprojection.destroy();
        }
      }

      // The same latitudes must give identical pixels for a date-line span;
      // the mesh uses only south/north, so east/west cannot change the output.
      const plain = outputs[0];
      const crossing = WebGPUImageryTexture.createRenderTarget(
        {
          webgpuShaderSystem: system,
          renderBackend: backend,
        },
        { width: size, height: size, mipLevelCount: 7 },
        createLinearLayer(),
      );
      outputs.push(crossing);
      const reprojection = new WebGPUImageryReprojection({
        webgpuShaderSystem: system,
        renderBackend: backend,
      });
      try {
        const prepared = await reprojection.prepare({
          sourceTexture: source,
          outputTexture: crossing,
          // Same latitudes as the first case, with a longitude span that
          // crosses the international date line.
          rectangle: new Rectangle(3.0, -0.05, -3.0, 0.05),
        });
        const encoder = await encodeAndSubmit(owners, reprojection, prepared);
        await submitEncoder(backend.device, encoder);
        reprojection.release(prepared);
      } finally {
        reprojection.destroy();
      }
      const plainPixels = await readMip(
        backend.device,
        plain._texture.record.resource,
        0,
        size,
        size,
      );
      const crossingPixels = await readMip(
        backend.device,
        crossing._texture.record.resource,
        0,
        size,
        size,
      );
      expect(maximumDelta(plainPixels, crossingPixels)).toBe(0);
    } finally {
      try {
        await finishHardwareAudit(owners?.audit, owners?.backend);
      } finally {
        for (const output of outputs) {
          output.destroy();
        }
        for (const source of sources) {
          source.destroy();
        }
        for (const bitmap of bitmaps) {
          bitmap?.close?.();
        }
        owners?.system?.destroy();
        owners?.backend?.destroy();
      }
    }
  });

  it("isolates concurrent tasks and returns to the registry baseline across 100 runs", async function () {
    if (!requireHardwareGate()) {
      return;
    }
    let owners;
    const bitmaps = [];
    const sources = [];
    const outputs = [];
    try {
      owners = await createHardwareOwners();
      const { backend, system } = owners;
      const size = 64;
      const firstUpload = await uploadSourceTexture(owners, size, size, false);
      const secondUpload = await uploadSourceTexture(owners, size, size, true);
      sources.push(firstUpload.handle, secondUpload.handle);
      bitmaps.push(firstUpload.bitmap, secondUpload.bitmap);
      const firstPixels = await readMip(
        backend.device,
        firstUpload.handle._texture.record.resource,
        0,
        size,
        size,
      );
      const secondPixels = await readMip(
        backend.device,
        secondUpload.handle._texture.record.resource,
        0,
        size,
        size,
      );

      const firstRectangle = new Rectangle(-0.4, -0.2, 0.4, 0.2);
      const secondRectangle = new Rectangle(-0.9, 0.7, 0.9, 0.9);
      const firstOutput = WebGPUImageryTexture.createRenderTarget(
        {
          webgpuShaderSystem: system,
          renderBackend: backend,
        },
        { width: size, height: size, mipLevelCount: 7 },
        createLinearLayer(),
      );
      const secondOutput = WebGPUImageryTexture.createRenderTarget(
        {
          webgpuShaderSystem: system,
          renderBackend: backend,
        },
        { width: size, height: size, mipLevelCount: 7 },
        createLinearLayer(),
      );
      outputs.push(firstOutput, secondOutput);
      const reprojection = new WebGPUImageryReprojection({
        webgpuShaderSystem: system,
        renderBackend: backend,
      });
      try {
        const firstPrepared = await reprojection.prepare({
          sourceTexture: firstUpload.handle,
          outputTexture: firstOutput,
          rectangle: firstRectangle,
        });
        const secondPrepared = await reprojection.prepare({
          sourceTexture: secondUpload.handle,
          outputTexture: secondOutput,
          rectangle: secondRectangle,
        });
        // Both tasks share one caller encoder and must not overwrite the other.
        const encoder = await encodeAndSubmit(
          owners,
          reprojection,
          firstPrepared,
        );
        await encodeAndSubmit(owners, reprojection, secondPrepared, encoder);
        await submitEncoder(backend.device, encoder);
        expect(reprojection.release(firstPrepared)).toBeTrue();
        expect(reprojection.release(secondPrepared)).toBeTrue();

        const firstResult = await readMip(
          backend.device,
          firstOutput._texture.record.resource,
          0,
          size,
          size,
        );
        const secondResult = await readMip(
          backend.device,
          secondOutput._texture.record.resource,
          0,
          size,
          size,
        );
        expect(
          findMismatch(
            firstResult,
            createReferenceOutput(firstPixels, size, size, firstRectangle),
            2,
          ),
        ).toBeUndefined();
        expect(
          findMismatch(
            secondResult,
            createReferenceOutput(secondPixels, size, size, secondRectangle),
            2,
          ),
        ).toBeUndefined();
        expect(maximumDelta(firstResult, secondResult)).toBeGreaterThan(10);

        const baselineResources = system.resourceRegistry.resourceCount;
        const baselineCache = system.bindGroupCache.getStats();
        let maximumCacheSize = baselineCache.size;
        for (let index = 0; index < 100; ++index) {
          const usesFirst = index % 2 === 0;
          const output = WebGPUImageryTexture.createRenderTarget(
            {
              webgpuShaderSystem: system,
              renderBackend: backend,
            },
            { width: size, height: size, mipLevelCount: 7 },
            createLinearLayer(),
          );
          const preparedTask = await reprojection.prepare({
            sourceTexture: usesFirst ? firstUpload.handle : secondUpload.handle,
            outputTexture: output,
            rectangle: usesFirst ? firstRectangle : secondRectangle,
          });
          const taskEncoder = await encodeAndSubmit(
            owners,
            reprojection,
            preparedTask,
          );
          await submitEncoder(backend.device, taskEncoder);
          reprojection.release(preparedTask);
          const sample = await readMip(
            backend.device,
            output._texture.record.resource,
            0,
            64,
            1,
          );
          const expectedRow = usesFirst
            ? createReferenceOutput(firstPixels, size, size, firstRectangle)
            : createReferenceOutput(secondPixels, size, size, secondRectangle);
          expect(findMismatch(sample, expectedRow.slice(0, 64 * 4), 2))
            .withContext(`repeated task ${index} level 0 row mismatch`)
            .toBeUndefined();
          output.destroy();
          const cacheStats = system.bindGroupCache.getStats();
          maximumCacheSize = Math.max(maximumCacheSize, cacheStats.size);
          expect(cacheStats.pendingSize).toBe(0);
          expect(cacheStats.negativeSize).toBe(0);
          expect(system.resourceRegistry.resourceCount).toBe(baselineResources);
        }
        expect(maximumCacheSize).toBe(baselineCache.size);
      } finally {
        reprojection.destroy();
      }
    } finally {
      try {
        await finishHardwareAudit(owners?.audit, owners?.backend);
      } finally {
        for (const output of outputs) {
          output.destroy();
        }
        for (const source of sources) {
          source.destroy();
        }
        for (const bitmap of bitmaps) {
          bitmap?.close?.();
        }
        owners?.system?.destroy();
        owners?.backend?.destroy();
      }
    }
  });
});
