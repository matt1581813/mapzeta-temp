import { SceneWorkerRuntime } from '../../../src/render/runtime/SceneWorkerRuntime.js';
import { FramePipeline } from '../../../src/render/pipeline/FramePipeline.js';
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { NaturalCelestialState } from '../../../src/render/features/environment/celestial/NaturalCelestialState.js';
import NaturalLightingState from '../../../src/render/features/environment/lighting/NaturalLightingState.js';
import { CelestialEnvironment } from '../../../src/render/features/environment/celestial/CelestialEnvironment.js';
import { Simon1994PlanetaryPositions as PlanetaryPositions } from '@cesium/core';
import type { Cartesian3, JulianDate, Ellipsoid } from '@cesium/core';
import type { Scene } from '../../../src/render/scene/Scene.js';
import type { ResourceClient } from '../../../src/render/resources/ResourceClient.js';
import type { GlobeSurface } from '../../../src/render/features/globe/GlobeSurface.js';
import type { FrameView } from '../../../src/render/pipeline/contracts/FrameView.js';

interface Access {
  _scene: Scene;
  _resources: ResourceClient;
  _globe: GlobeSurface;
  _environment: {
    _lightingRequested: boolean;
    _current:
      | {
          source: { format: string };
          lighting: unknown;
          hdr: unknown;
          view: unknown;
          bodies: { layout: number };
        }
      | undefined;
    _celestial: NaturalCelestialState;
  };
}
const scope = self as unknown as DedicatedWorkerGlobalScope;
const runtime = new SceneWorkerRuntime(scope);
const access = runtime as unknown as Access;
const create = WebGPUBackend.create;
const render = FramePipeline.prototype.render;
const celestial = NaturalCelestialState.prototype.update;
const sun = PlanetaryPositions.computeSunPositionInEarthInertialFrame;
const moon = PlanetaryPositions.computeMoonPositionInEarthInertialFrame;
const light = NaturalLightingState.prototype.update;
const bodies = CelestialEnvironment.prototype.updateFrame;
const counters = new Float64Array(5);
const rows = new Float64Array(32 * 5);
const errors: string[] = [];
let active = false;
let backend: WebGPUBackend;
let frames = 0;
let limit = 32;
let startSerial = 0;
let startRevision = 0;
let waiter: { resolve: () => void; reject: (error: unknown) => void } | undefined;
let held = false;
let holdArmed = false;
let enterHold: (() => void) | undefined;
let releaseHold: (() => void) | undefined;
let holdEntered: Promise<void> | undefined;
let createGroup: WebGPUBackend['createBindGroup'] | undefined;

/** Count only explicitly observed actual evaluations;call the unchanged production method. */
NaturalCelestialState.prototype.update = function (time: JulianDate) {
  if (active) {
    counters[0] = counters[0]! + 1;
  }
  return celestial.call(this, time);
};
/** Preserve caller-owned result storage and execute the actual core Sun ephemeris. */
PlanetaryPositions.computeSunPositionInEarthInertialFrame = function (
  time?: JulianDate,
  result?: Cartesian3
) {
  if (active) {
    counters[1] = counters[1]! + 1;
  }
  return sun.call(this, time, result);
};
/** Preserve caller-owned result storage and execute the actual core Moon ephemeris. */
PlanetaryPositions.computeMoonPositionInEarthInertialFrame = function (
  time?: JulianDate,
  result?: Cartesian3
) {
  if (active) {
    counters[2] = counters[2]! + 1;
  }
  return moon.call(this, time, result);
};
/** Count real natural-light state updates without substituting a light result. */
NaturalLightingState.prototype.update = function (options: Parameters<NaturalLightingState['update']>[0]) {
  if (active) {
    counters[3] = counters[3]! + 1;
  }
  return light.call(this, options);
};
/** Count actual body-frame dispatch;the original visibility and geometry logic remains unchanged. */
CelestialEnvironment.prototype.updateFrame = function (
  view: FrameView,
  state: NaturalCelestialState,
  earth: Ellipsoid | undefined
) {
  if (active) {
    counters[4] = counters[4]! + 1;
  }
  return bodies.call(this, view, state, earth);
};
/** Observe the existing Backend and its normal final ownership;no second device or renderer. */
WebGPUBackend.create = async function (...args: Parameters<typeof create>) {
  backend = await create.apply(this, args);
  backend.device.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
  const destroy = backend.destroy.bind(backend);
  /** Publish actual ownership only after normal feature disposal. */ backend.destroy = () => {
    destroy();
    scope.postMessage({
      __performanceFinal: true,
      state: {
        textures: backend.textureCount,
        buffers: backend.bufferCount,
        registry: backend.resources.resourceCount,
        requests: access._resources.diagnostics.pending,
        errors: [...errors],
      },
    });
  };
  return backend;
};
/** Observe a fixed32actualaccepted-frame functional window;the native Scheduler remains the only frame driver. */
FramePipeline.prototype.render = function (timestamp: number) {
  if (waiter === undefined) {
    render.call(this, timestamp);
    return;
  }
  active = true;
  try {
    render.call(this, timestamp);
    const time = access._scene.clock.currentTime;
    const offset = frames * 5;
    rows[offset] = timestamp;
    rows[offset + 1] = time.dayNumber;
    rows[offset + 2] = time.secondsOfDay;
    rows[offset + 3] = backend.frameSubmissionSerial;
    rows[offset + 4] = access._scene.frameNumber;
    frames++;
    if (frames === limit) {
      const done = waiter;
      waiter = undefined;
      done.resolve();
    }
  } catch (error) {
    const done = waiter;
    waiter = undefined;
    done?.reject(error);
    throw error;
  } finally {
    active = false;
  }
};

/** Read actual pending work at an existing functional readiness boundary. */
export function inspectPreparation() {
  return { pending: access._resources.diagnostics.pending, fillingTiles: access._globe.fillingTileCount };
}
/** Export only scalar current/retained consumer state at explicit test boundaries. */
export function inspect() {
  const owner = access._environment;
  const record = owner._current;
  return {
    source: record?.source.format,
    desiredLighting: owner._lightingRequested,
    currentLighting: record?.lighting !== undefined,
    currentHdr: record?.hdr !== undefined,
    currentView: record?.view !== undefined,
    currentBodies: record?.bodies.layout ?? 0,
    celestialRevision: owner._celestial.revision,
    serial: backend.frameSubmissionSerial,
    held,
    holdArmed,
    errors: [...errors],
  };
}
/** Capture real call counts and changing native Clock values without any FPS or CPU-duration claim.
 * @param options Exactly32actualframes per the frozen functional plan.
 * @returns Actual call totals,accepted serials and Clock samples after native execution completes.
 * @throws Overlap/input/native failure;never supplies a frame or GPU completion wait.
 */
export async function capture(options: { frames: number }) {
  if (waiter !== undefined || options.frames !== 32) {
    throw new Error('Fixed clock window requires32frames and no overlap');
  }
  limit = options.frames;
  frames = 0;
  counters.fill(0);
  rows.fill(0);
  startSerial = backend.frameSubmissionSerial;
  startRevision = access._environment._celestial.revision;
  await new Promise<void>((resolve, reject) => {
    waiter = { resolve, reject };
  });
  return {
    frames,
    startSerial,
    endSerial: backend.frameSubmissionSerial,
    startRevision,
    endRevision: access._environment._celestial.revision,
    names: ['celestialUpdate', 'sunEphemeris', 'moonEphemeris', 'lightUpdate', 'bodyFrameUpdate'],
    counts: Array.from(counters),
    columns: ['rafTimestamp', 'dayNumber', 'secondsOfDay', 'acceptedSerial', 'sceneFrame'],
    rows: Array.from(rows.subarray(0, frames * 5)),
    state: inspect(),
  };
}
/** Hold the next real native raw material bind group after its creation,leaving the retained lighting frame live.
 * @returns No value;waitForRawHold separately acknowledges actual entry,not only installation.
 * @throws A second outstanding hold;resource creation errors retain their original boundary.
 */
export function installRawHold(): void {
  if (holdArmed || held) {
    throw new Error('Raw hold already installed');
  }
  holdArmed = true;
  held = false;
  holdEntered = new Promise<void>((resolve) => {
    enterHold = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    releaseHold = resolve;
  });
  createGroup = backend.createBindGroup;
  const original = createGroup;
  /** Preserve native object/descriptor identity;only the explicitly armed cold preparation may wait. */
  backend.createBindGroup = async function (descriptor: GPUBindGroupDescriptor) {
    const result = await original.call(this, descriptor);
    if (
      holdArmed &&
      Array.from(descriptor.entries).some((entry) => (entry.resource as GPUBufferBinding).size === 12320)
    ) {
      holdArmed = false;
      held = true;
      enterHold!();
      await gate;
    }
    return result;
  };
}
/**
 * @returns Resolves only after the actual raw native preparation is held.
 */
export async function waitForRawHold() {
  await holdEntered;
  return inspect();
}
/**
 * @returns No value;restore the actual creation API before releasing this explicit held preparation.
 */
export function releaseRawHold(): void {
  if (createGroup !== undefined) {
    backend.createBindGroup = createGroup;
    createGroup = undefined;
  }
  holdArmed = false;
  held = false;
  releaseHold?.();
  releaseHold = undefined;
  enterHold = undefined;
  holdEntered = undefined;
}
/** Restore every diagnostic method before ordinary Viewer disposal;borrowed sources/device remain product-owned. */
export function finishDiagnostics() {
  releaseRawHold();
  waiter?.reject(new Error('Clock observation closed'));
  waiter = undefined;
  active = false;
  FramePipeline.prototype.render = render;
  WebGPUBackend.create = create;
  NaturalCelestialState.prototype.update = celestial;
  PlanetaryPositions.computeSunPositionInEarthInertialFrame = sun;
  PlanetaryPositions.computeMoonPositionInEarthInertialFrame = moon;
  NaturalLightingState.prototype.update = light;
  CelestialEnvironment.prototype.updateFrame = bodies;
  return inspect();
}
/** Preserve the entire actual product protocol and the original two-Worker lifecycle. */
scope.onmessage = (event) => {
  void runtime.handleMessage(event.data);
};
