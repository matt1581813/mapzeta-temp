declare const __MAPZETA_RETIRE_PRESENTATION_TEXTURE__: boolean;
declare const __MAPZETA_REPEAT_PRESENTATION_BORROW__: boolean;

const retirePrevious = __MAPZETA_RETIRE_PRESENTATION_TEXTURE__;
const textures = new WeakMap<GPUCanvasContext, GPUTexture>();
const nativeGet = GPUCanvasContext.prototype.getCurrentTexture;
const nativeConfigure = GPUCanvasContext.prototype.configure;
const nativeUnconfigure = GPUCanvasContext.prototype.unconfigure;
let borrows = 0;
let distinctBorrows = 0;
let sameBorrows = 0;
let destroyedPrevious = 0;
let trackedContexts = 0;
let repeatProbe = __MAPZETA_REPEAT_PRESENTATION_BORROW__;
let repeatedIdentity = false;

/**
 * @private Only a completed native configure/unconfigure retires this context's last borrowed presentation identity.
 */
function _retireContext(context: GPUCanvasContext): void {
  const previous = textures.get(context);
  if (previous === undefined) {
    return;
  }
  textures.delete(context);
  trackedContexts--;
  if (retirePrevious) {
    previous.destroy();
    destroyedPrevious++;
  }
}

/** Test-only lifecycle ablation;acquire the new native identity before retiring an actually replaced texture. */
GPUCanvasContext.prototype.getCurrentTexture = function (this: GPUCanvasContext): GPUTexture {
  const texture = nativeGet.call(this);
  const previous = textures.get(this);
  borrows++;
  // Functional calibration only;the benchmark compiles this probe out completely.
  if (repeatProbe) {
    repeatProbe = false;
    repeatedIdentity = nativeGet.call(this) === texture;
    if (!repeatedIdentity) {
      throw new Error('Native repeated current texture identity changed inside the same call turn.');
    }
  }
  if (previous === texture) {
    sameBorrows++;
    return texture;
  }
  distinctBorrows++;
  if (previous === undefined) {
    trackedContexts++;
  } else if (retirePrevious) {
    previous.destroy();
    destroyedPrevious++;
  }
  textures.set(this, texture);
  return texture;
};
/** Preserve native configuration/validation before dropping the now-obsolete borrowed identity. */
GPUCanvasContext.prototype.configure = function (
  this: GPUCanvasContext,
  configuration: GPUCanvasConfiguration
): undefined {
  nativeConfigure.call(this, configuration);
  _retireContext(this);
  return undefined;
};
/** Preserve native canvas detachment before explicitly releasing its final previous texture. */
GPUCanvasContext.prototype.unconfigure = function (this: GPUCanvasContext): undefined {
  nativeUnconfigure.call(this);
  _retireContext(this);
  return undefined;
};

/** Export cumulative diagnostic counters only after a finite measurement stops.
 * @returns Actual get/identity/destroy counts and tracked context entries;these are not Dawn unregister counts or live GC object counts.
 */
export function inspectPresentationTextureLifetime() {
  return {
    retirePrevious,
    borrows,
    distinctBorrows,
    sameBorrows,
    destroyedPrevious,
    trackedContexts,
    repeatedIdentity,
  };
}
