import {createHardwareOwners as createMapZetaHardwareOwners} from "./hardwareAdapter.js";
import {
  getWebGPUBufferUsage,
  getWebGPUMapMode,
  getWebGPUTextureUsage,
} from "./constants.mjs";

const HARDWARE_GATE_MARKER = "__CESIUM_WEBGPU_SHADER_HARDWARE_GATE__";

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
 * Reads one texture mip level through a GPU copy and maps the result.
 * @param {GPUDevice} device Device that owns the texture.
 * @param {GPUTexture} texture Texture containing the mip level.
 * @param {number} level Mip level to read.
 * @param {number} width Mip width in texels.
 * @param {number} height Mip height in texels.
 * @returns {Promise<Uint8Array>} Tightly packed RGBA/BGRA texel bytes.
 * @throws {Error} If the device copy or map operation fails.
 * @private
 */
async function readMip(device, texture, level, width, height) {
  const bufferUsage = getWebGPUBufferUsage();
  const bytesPerRow = alignTo(width * 4, 256);
  const readback = device.createBuffer({
    label: `Texture mipmap hardware readback ${level}`,
    size: bytesPerRow * height,
    usage: bufferUsage.COPY_DST | bufferUsage.MAP_READ,
  });
  try {
    const encoder = device.createCommandEncoder({
      label: `Texture mipmap hardware readback ${level}`,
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
 * Creates a registry-owned single-layer color texture for hardware coverage.
 * @param {WebGPUShaderSystem} system ShaderSystem owning the texture.
 * @param {string} id Stable registry identity.
 * @param {number} width Level-zero width.
 * @param {number} height Level-zero height.
 * @param {string} format WebGPU color format.
 * @param {number} mipLevelCount Number of allocated mip levels.
 * @returns {object} ShaderSystem texture resource result.
 * @throws {Error} If native texture allocation fails.
 * @private
 */
function createTexture(system, id, width, height, format, mipLevelCount) {
  const usage = getWebGPUTextureUsage();
  return system.createTextureResource({
    resourceId: id,
    generation: 1,
    descriptor: {
      label: `Texture mipmap hardware ${id}`,
      size: { width, height, depthOrArrayLayers: 1 },
      dimension: "2d",
      format,
      mipLevelCount,
      sampleCount: 1,
      usage:
        usage.COPY_DST |
        usage.COPY_SRC |
        usage.TEXTURE_BINDING |
        usage.RENDER_ATTACHMENT,
    },
  });
}

/**
 * Writes a tightly packed level-zero byte pattern without using ImageBitmap.
 * @param {GPUDevice} device Device that owns the texture.
 * @param {GPUTexture} texture Texture receiving the bytes.
 * @param {Uint8Array} pixels Source texels.
 * @param {number} width Level-zero width.
 * @param {number} height Level-zero height.
 * @returns {void} The write is queued on the device queue.
 * @private
 */
function writeMip0(device, texture, pixels, width, height) {
  device.queue.writeTexture(
    { texture, mipLevel: 0 },
    pixels,
    { bytesPerRow: width * 4, rowsPerImage: height },
    { width, height, depthOrArrayLayers: 1 },
  );
}

/**
 * Returns a constant RGBA byte pattern for a level-zero texture.
 * @param {number} width Level-zero width.
 * @param {number} height Level-zero height.
 * @param {number[]} color Four byte channel values.
 * @returns {Uint8Array} Tightly packed constant texels.
 * @throws {TypeError} If the color does not contain four byte values.
 * @private
 */
function createConstantPixels(width, height, color) {
  if (
    !Array.isArray(color) ||
    color.length !== 4 ||
    color.some((value) => !Number.isInteger(value) || value < 0 || value > 255)
  ) {
    throw new TypeError("Hardware mipmap color must contain four byte values.");
  }
  const pixels = new Uint8Array(width * height * 4);
  for (let index = 0; index < pixels.length; index += 4) {
    pixels.set(color, index);
  }
  return pixels;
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
 * Fills level zero through a native render pass, exercising the non-image path.
 * @param {GPUDevice} device Device that owns the texture.
 * @param {GPUTexture} texture Texture receiving the clear.
 * @param {string} format Texture format used by the view.
 * @returns {Promise<void>} Resolves after the clear submission completes.
 * @throws {Error} If the render pass or queue submission fails.
 * @private
 */
async function fillMip0WithRenderPass(device, texture, format) {
  const encoder = device.createCommandEncoder({
    label: "Texture mipmap hardware level-zero fill",
  });
  const view = texture.createView({
    format,
    dimension: "2d",
    baseMipLevel: 0,
    mipLevelCount: 1,
    baseArrayLayer: 0,
    arrayLayerCount: 1,
  });
  const pass = encoder.beginRenderPass({
    colorAttachments: [
      {
        view,
        clearValue: { r: 0, g: 1, b: 0, a: 1 },
        loadOp: "clear",
        storeOp: "store",
      },
    ],
  });
  pass.end();
  device.queue.submit([encoder.finish()]);
  await device.queue.onSubmittedWorkDone();
}

/**
 * Compares every generated mip against one constant color.
 * @param {GPUDevice} device Device that owns the texture.
 * @param {GPUTexture} texture Texture containing generated levels.
 * @param {number} width Level-zero width.
 * @param {number} height Level-zero height.
 * @param {number} mipLevelCount Number of levels.
 * @param {number[]} expected Four expected byte channels.
 * @param {number} [tolerance=0] Per-channel absolute tolerance.
 * @returns {Promise<void>} Resolves when all levels match.
 * @throws {Error} If a GPU readback differs from the expected texels.
 * @private
 */
async function expectConstantMipChain(
  device,
  texture,
  width,
  height,
  mipLevelCount,
  expected,
  tolerance = 0,
) {
  const dimensions = getMipDimensions(width, height, mipLevelCount);
  for (let level = 0; level < dimensions.length; ++level) {
    const { width: mipWidth, height: mipHeight } = dimensions[level];
    const actual = await readMip(device, texture, level, mipWidth, mipHeight);
    for (let index = 0; index < actual.length; index += 4) {
      for (let channel = 0; channel < 4; ++channel) {
        const difference = Math.abs(
          actual[index + channel] - expected[channel],
        );
        if (tolerance === 0) {
          expect(difference).toBe(0);
        } else {
          expect(difference).toBeLessThanOrEqual(tolerance);
        }
      }
    }
  }
}

/**
 * Creates a WebGPU backend and its shared ShaderSystem for one hardware spec.
 * @returns {Promise<{backend:WebGPURenderBackend,system:WebGPUShaderSystem}>} Shared owners.
 * @throws {Error} If the hardware adapter/device cannot be created.
 * @private
 */
async function createHardwareOwners() {
  const contextAudit = installContextAudit();
  let backend;
  let system;
  try {
    ({backend,system}=await createMapZetaHardwareOwners());
    const adapterDescription = await getAdapterDescription({info:backend.adapterInfo});
    if (
      /swiftshader|software|warp/u.test(adapterDescription)
    ) {
      throw new Error(
        `The texture mipmap hardware gate rejected a software adapter: ${adapterDescription}.`,
      );
    }
    return {
      backend,
      system,
      audit: createHardwareAudit(backend, contextAudit),
    };
  } catch (error) {
    system?.destroy();
    backend?.destroy();
    contextAudit.restore();
    throw error;
  }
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
 * @returns {{contextTypes:Array<string>,uncapturedErrors:Array<object>,removeListener:Function,contextAudit:{requests:Array<string>,restore:function():void},validationScopeOpen:boolean}} Hardware diagnostics state.
 * @throws {Error} If the backend cannot expose the required validation hooks.
 * @private
 */
function createHardwareAudit(backend, contextAudit) {
  if (
    backend.uncapturedError === undefined ||
    typeof backend.uncapturedError.addEventListener !== "function" ||
    typeof backend.device?.pushErrorScope !== "function" ||
    typeof backend.device?.popErrorScope !== "function"
  ) {
    throw new Error(
      "The texture mipmap hardware gate requires uncaptured-error and validation-scope hooks.",
    );
  }
  const uncapturedErrors = [];
  // Capture validation and out-of-memory errors that escape the explicit scope.
  const removeListener = backend.uncapturedError.addEventListener(
    function (error) {
      uncapturedErrors.push(error);
    },
  );
  if (typeof removeListener !== "function") {
    throw new Error(
      "The texture mipmap hardware gate could not detach its error listener.",
    );
  }
  backend.device.pushErrorScope("validation");
  return {
    contextTypes: contextAudit.requests,
    uncapturedErrors,
    removeListener,
    contextAudit,
    validationScopeOpen: true,
  };
}

/**
 * Pops the validation scope and asserts a zero-error WebGPU context audit.
 * @param {{contextTypes:Array<string>,uncapturedErrors:Array<object>,removeListener:Function,contextAudit:{requests:Array<string>,restore:function():void},validationScopeOpen:boolean}|undefined} audit Hardware diagnostics state.
 * @param {WebGPURenderBackend|undefined} backend Backend owning the validation scope.
 * @returns {Promise<void>} Resolves after all diagnostic assertions complete.
 * @throws {Error} If validation, uncaptured-error, or WebGL context checks fail.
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
    throw new Error("The texture mipmap hardware gate requires WebGPU.");
  }
  return true;
}

describe("Renderer/webgpuTexture/WebGPUTextureMipmapHardware", function () {
  it("generates native RGBA mip levels and reads them back", async function () {
    if (!requireHardwareGate()) {
      return;
    }

    let backend;
    let system;
    let audit;
    let texture;
    try {
      ({ backend, system, audit } = await createHardwareOwners());
      texture = createTexture(system, "hardware-rgba", 4, 4, "rgba8unorm", 3);
      const pixels = new Uint8Array(4 * 4 * 4);
      const colors = [
        [255, 0, 0, 255],
        [0, 255, 0, 255],
        [0, 0, 255, 255],
        [255, 255, 255, 255],
      ];
      for (let y = 0; y < 4; ++y) {
        for (let x = 0; x < 4; ++x) {
          const color = colors[(y < 2 ? 0 : 2) + (x < 2 ? 0 : 1)];
          pixels.set(color, (y * 4 + x) * 4);
        }
      }
      writeMip0(backend.device, texture.record.resource, pixels, 4, 4);
      const result = await system.textureMipmapGenerator.generate({
        reference: texture.reference,
      });
      expect(result).toEqual(
        jasmine.objectContaining({
          mipLevelCount: 3,
          passCount: 2,
          submitted: true,
        }),
      );
      await backend.device.queue.onSubmittedWorkDone();
      const mip1 = await readMip(
        backend.device,
        texture.record.resource,
        1,
        2,
        2,
      );
      const mip2 = await readMip(
        backend.device,
        texture.record.resource,
        2,
        1,
        1,
      );
      expect(Array.from(mip1)).toEqual([
        255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 255,
      ]);
      expect(mip2[0]).toBeGreaterThanOrEqual(126);
      expect(mip2[0]).toBeLessThanOrEqual(130);
      expect(mip2[1]).toBeGreaterThanOrEqual(126);
      expect(mip2[1]).toBeLessThanOrEqual(130);
      expect(mip2[2]).toBeGreaterThanOrEqual(126);
      expect(mip2[2]).toBeLessThanOrEqual(130);
      expect(mip2[3]).toBe(255);
    } finally {
      try {
        await finishHardwareAudit(audit, backend);
      } finally {
        system?.destroy();
        backend?.destroy();
      }
    }
  });

  it("supports RGBA/BGRA UNORM and sRGB formats without channel swaps", async function () {
    if (!requireHardwareGate()) {
      return;
    }
    let backend;
    let system;
    let audit;
    const textures = [];
    try {
      ({ backend, system, audit } = await createHardwareOwners());
      const cases = [
        "rgba8unorm",
        "bgra8unorm",
        "rgba8unorm-srgb",
        "bgra8unorm-srgb",
      ];
      for (const [index, format] of cases.entries()) {
        const texture = createTexture(
          system,
          `hardware-format-${index}`,
          2,
          2,
          format,
          2,
        );
        textures.push(texture);
        const input = createConstantPixels(2, 2, [17, 83, 211, 255]);
        writeMip0(backend.device, texture.record.resource, input, 2, 2);
        const result = await system.textureMipmapGenerator.generate({
          reference: texture.reference,
        });
        expect(result.passCount).toBe(1);
        await backend.device.queue.onSubmittedWorkDone();
        const output = await readMip(
          backend.device,
          texture.record.resource,
          1,
          1,
          1,
        );
        for (let channel = 0; channel < 4; ++channel) {
          expect(
            Math.abs(output[channel] - [17, 83, 211, 255][channel]),
          ).toBeLessThanOrEqual(2);
        }
      }
    } finally {
      try {
        await finishHardwareAudit(audit, backend);
      } finally {
        for (const texture of textures) {
          system?.releaseResource(texture.reference);
        }
        system?.destroy();
        backend?.destroy();
      }
    }
  });

  it("handles NPOT and one-dimensional mip dimensions", async function () {
    if (!requireHardwareGate()) {
      return;
    }
    let backend;
    let system;
    let audit;
    const textures = [];
    try {
      ({ backend, system, audit } = await createHardwareOwners());
      const cases = [
        { width: 7, height: 5, mipLevelCount: 3 },
        { width: 1, height: 8, mipLevelCount: 4 },
        { width: 8, height: 1, mipLevelCount: 4 },
        { width: 1, height: 1, mipLevelCount: 1 },
      ];
      for (const [index, mipCase] of cases.entries()) {
        const texture = createTexture(
          system,
          `hardware-dimension-${index}`,
          mipCase.width,
          mipCase.height,
          "rgba8unorm",
          mipCase.mipLevelCount,
        );
        textures.push(texture);
        writeMip0(
          backend.device,
          texture.record.resource,
          createConstantPixels(
            mipCase.width,
            mipCase.height,
            [64, 128, 192, 255],
          ),
          mipCase.width,
          mipCase.height,
        );
        const result = await system.textureMipmapGenerator.generate({
          reference: texture.reference,
        });
        expect(result.passCount).toBe(mipCase.mipLevelCount - 1);
        expect(result.submitted).toBe(mipCase.mipLevelCount > 1);
        if (result.submitted) {
          await backend.device.queue.onSubmittedWorkDone();
        }
        await expectConstantMipChain(
          backend.device,
          texture.record.resource,
          mipCase.width,
          mipCase.height,
          mipCase.mipLevelCount,
          [64, 128, 192, 255],
        );
      }
    } finally {
      try {
        await finishHardwareAudit(audit, backend);
      } finally {
        for (const texture of textures) {
          system?.releaseResource(texture.reference);
        }
        system?.destroy();
        backend?.destroy();
      }
    }
  });

  it("uses native sRGB decode/encode and linear alpha averaging", async function () {
    if (!requireHardwareGate()) {
      return;
    }
    let backend;
    let system;
    let audit;
    let texture;
    try {
      ({ backend, system, audit } = await createHardwareOwners());
      texture = createTexture(
        system,
        "hardware-srgb-average",
        2,
        2,
        "rgba8unorm-srgb",
        2,
      );
      const pixels = new Uint8Array([
        0, 0, 0, 0, 255, 255, 255, 255, 255, 255, 255, 255, 0, 0, 0, 0,
      ]);
      writeMip0(backend.device, texture.record.resource, pixels, 2, 2);
      const result = await system.textureMipmapGenerator.generate({
        reference: texture.reference,
      });
      expect(result.passCount).toBe(1);
      await backend.device.queue.onSubmittedWorkDone();
      const output = await readMip(
        backend.device,
        texture.record.resource,
        1,
        1,
        1,
      );
      expect(output[0]).toBeGreaterThanOrEqual(186);
      expect(output[0]).toBeLessThanOrEqual(190);
      expect(output[1]).toBeGreaterThanOrEqual(186);
      expect(output[1]).toBeLessThanOrEqual(190);
      expect(output[2]).toBeGreaterThanOrEqual(186);
      expect(output[2]).toBeLessThanOrEqual(190);
      expect(output[3]).toBeGreaterThanOrEqual(126);
      expect(output[3]).toBeLessThanOrEqual(130);
    } finally {
      try {
        await finishHardwareAudit(audit, backend);
      } finally {
        if (texture !== undefined) {
          system?.releaseResource(texture.reference);
        }
        system?.destroy();
        backend?.destroy();
      }
    }
  });

  it("generates from a level-zero GPU render pass without an image source", async function () {
    if (!requireHardwareGate()) {
      return;
    }
    let backend;
    let system;
    let audit;
    let texture;
    try {
      ({ backend, system, audit } = await createHardwareOwners());
      texture = createTexture(
        system,
        "hardware-gpu-fill",
        4,
        4,
        "rgba8unorm",
        3,
      );
      await fillMip0WithRenderPass(
        backend.device,
        texture.record.resource,
        "rgba8unorm",
      );
      const result = await system.textureMipmapGenerator.generate({
        reference: texture.reference,
      });
      expect(result.passCount).toBe(2);
      await backend.device.queue.onSubmittedWorkDone();
      await expectConstantMipChain(
        backend.device,
        texture.record.resource,
        4,
        4,
        3,
        [0, 255, 0, 255],
      );
    } finally {
      try {
        await finishHardwareAudit(audit, backend);
      } finally {
        if (texture !== undefined) {
          system?.releaseResource(texture.reference);
        }
        system?.destroy();
        backend?.destroy();
      }
    }
  });

  it("isolates parallel textures and keeps shared-owner resources stable across 100 generations", async function () {
    if (!requireHardwareGate()) {
      return;
    }
    let backend;
    let system;
    let audit;
    const textures = [];
    try {
      ({ backend, system, audit } = await createHardwareOwners());
      const first = createTexture(
        system,
        "hardware-parallel-first",
        2,
        2,
        "rgba8unorm",
        2,
      );
      const second = createTexture(
        system,
        "hardware-parallel-second",
        2,
        2,
        "rgba8unorm",
        2,
      );
      textures.push(first, second);
      const firstColor = [17, 83, 211, 255];
      const secondColor = [211, 83, 17, 255];
      writeMip0(
        backend.device,
        first.record.resource,
        createConstantPixels(2, 2, firstColor),
        2,
        2,
      );
      writeMip0(
        backend.device,
        second.record.resource,
        createConstantPixels(2, 2, secondColor),
        2,
        2,
      );

      const resourceCountAfterTextures = system.resourceRegistry.resourceCount;
      const cacheStatsBefore = system.bindGroupCache.getStats();
      const parallelResults = await Promise.all([
        system.textureMipmapGenerator.generate({ reference: first.reference }),
        system.textureMipmapGenerator.generate({
          reference: second.reference,
        }),
      ]);
      expect(parallelResults.map((result) => result.passCount)).toEqual([1, 1]);
      expect(parallelResults.every((result) => result.submitted)).toBeTrue();
      await backend.device.queue.onSubmittedWorkDone();

      const firstMip = await readMip(
        backend.device,
        first.record.resource,
        1,
        1,
        1,
      );
      const secondMip = await readMip(
        backend.device,
        second.record.resource,
        1,
        1,
        1,
      );
      expect(Array.from(firstMip)).toEqual(firstColor);
      expect(Array.from(secondMip)).toEqual(secondColor);
      const resourceCountAfterParallel = system.resourceRegistry.resourceCount;
      expect(resourceCountAfterParallel).toBeGreaterThan(
        resourceCountAfterTextures,
      );
      expect(system.bindGroupCache.getStats()).toEqual(
        jasmine.objectContaining({
          size: cacheStatsBefore.size,
          pendingSize: 0,
          negativeSize: 0,
        }),
      );
      expect(system.textureMipmapGenerator._views.size).toBe(4);

      const resourceCountBeforeStress = resourceCountAfterParallel;
      const cacheStatsBeforeStress = system.bindGroupCache.getStats();
      for (let index = 0; index < 100; ++index) {
        const stressTexture = createTexture(
          system,
          `hardware-parallel-stress-${index}`,
          2,
          2,
          "rgba8unorm",
          2,
        );
        try {
          const stressColor = index % 2 === 0 ? firstColor : secondColor;
          writeMip0(
            backend.device,
            stressTexture.record.resource,
            createConstantPixels(2, 2, stressColor),
            2,
            2,
          );
          const result = await system.textureMipmapGenerator.generate({
            reference: stressTexture.reference,
          });
          expect(result).toEqual(
            jasmine.objectContaining({ passCount: 1, submitted: true }),
          );
          await backend.device.queue.onSubmittedWorkDone();
          const stressMip = await readMip(
            backend.device,
            stressTexture.record.resource,
            1,
            1,
            1,
          );
          expect(Array.from(stressMip)).toEqual(stressColor);
        } finally {
          system.releaseResource(stressTexture.reference);
        }
        // The just-retired texture may remain indexed until the next prepare;
        // the two live textures plus that final pair must stay bounded.
        expect(system.resourceRegistry.resourceCount).toBe(
          resourceCountBeforeStress,
        );
        expect(system.bindGroupCache.getStats()).toEqual(
          jasmine.objectContaining({
            size: cacheStatsBeforeStress.size,
            pendingSize: 0,
            negativeSize: 0,
          }),
        );
        expect(system.textureMipmapGenerator._views.size).toBeLessThanOrEqual(
          6,
        );
      }
      expect(system.resourceRegistry.resourceCount).toBe(
        resourceCountBeforeStress,
      );
      expect(system.bindGroupCache.getStats()).toEqual(
        jasmine.objectContaining({
          size: cacheStatsBeforeStress.size,
          pendingSize: 0,
          negativeSize: 0,
        }),
      );
      expect(system.textureMipmapGenerator._views.size).toBeLessThanOrEqual(6);
    } finally {
      try {
        await finishHardwareAudit(audit, backend);
      } finally {
        for (const texture of textures) {
          system?.releaseResource(texture.reference);
        }
        system?.destroy();
        backend?.destroy();
      }
    }
  });
});
