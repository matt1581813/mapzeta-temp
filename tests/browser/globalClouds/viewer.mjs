import { Cartesian3, Ellipsoid, JulianDate, Viewer } from '/dist/mapzeta.js';

let viewer;
let requestId = 0;
let probe;
let finalResources;
const errors = [];
const environment = {
  atmosphere: { enabled: true, quality: 'standard' },
  light: { kind: 'sun', illuminanceLux: 100_000 },
  naturalLighting: { exposureEV100: 14, moonEnabled: false },
  sky: true,
  sunBloom: false,
  clouds: { enabled: true, coverage: 0.44, globalMap: { enabled: false } },
};

function plain(vector) {
  return { x: vector.x, y: vector.y, z: vector.z };
}

function view(lon, lat, height, pitch, azimuth) {
  const radians = Math.PI / 180;
  const destination = Cartesian3.fromDegrees(lon, lat, height);
  const up = Ellipsoid.WGS84.geodeticSurfaceNormal(Cartesian3.fromDegrees(lon, lat));
  const east = new Cartesian3(-Math.sin(lon * radians), Math.cos(lon * radians), 0);
  const north = Cartesian3.cross(up, east, new Cartesian3());
  const bearing = Cartesian3.add(
    Cartesian3.multiplyByScalar(north, Math.cos(azimuth * radians), new Cartesian3()),
    Cartesian3.multiplyByScalar(east, Math.sin(azimuth * radians), new Cartesian3()),
    new Cartesian3()
  );
  const direction = Cartesian3.add(
    Cartesian3.multiplyByScalar(up, Math.sin(pitch * radians), new Cartesian3()),
    Cartesian3.multiplyByScalar(bearing, Math.cos(pitch * radians), new Cartesian3()),
    new Cartesian3()
  );
  const right = Cartesian3.cross(direction, Math.abs(pitch) > 89 ? north : up, new Cartesian3());
  const cameraUp = Cartesian3.normalize(
    Cartesian3.cross(right, direction, new Cartesian3()),
    new Cartesian3()
  );
  return {
    destination: plain(destination),
    orientation: { direction: plain(direction), up: plain(cameraUp) },
  };
}

function time(iso) {
  const date = JulianDate.fromIso8601(iso);
  return { dayNumber: date.dayNumber, secondsOfDay: date.secondsOfDay };
}

async function settle() {
  for (;;) {
    const state = await probe('state');
    if (state.environment?.status === 'failed') {
      throw new Error(state.environment.error);
    }
    if (state.environment?.status === 'ready' && !state.preparing && state.cloud !== undefined) {
      return state;
    }
    await new Promise(requestAnimationFrame);
  }
}

async function settleSurface() {
  for (;;) {
    const state = await viewer.inspect();
    if (state.globe.tilesLoaded && state.globe.renderedTiles > 0 && state.imagery.tilesLoaded) {
      return state.camera;
    }
    await new Promise(requestAnimationFrame);
  }
}

async function initialize({ width, height, initial, aa, clouds }) {
  Object.assign(environment.clouds, clouds);
  viewer = await Viewer.create('viewer', {
    width,
    height,
    pixelRatio: 1,
    globe: { enableLighting: true, baseColor: [0.18, 0.34, 0.56, 1], maximumScreenSpaceError: 12 },
    camera: {
      view: view(...initial.pose),
      projection: { kind: 'perspective', fov: (initial.fov * Math.PI) / 180, near: 1, far: 5e8 },
    },
    clock: { currentTime: time(initial.date), shouldAnimate: false },
    environment,
    hdrConfiguration: {
      enabled: true,
      pipeline: 'cesium',
      cesium: { exposure: 1, gamma: 2.2, tonemapper: 'ACES' },
    },
    antiAliasingConfiguration: { mode: aa },
  });
  for (const name of ['environmenterror', 'hdrerror', 'antiAliasingerror', 'error']) {
    viewer.addEventListener(name, (event) => errors.push(event.message ?? String(event.detail ?? name)));
  }
  const channel = new MessageChannel();
  const pending = new Map();
  finalResources = new Promise((resolve) => {
    channel.port1.onmessage = ({ data }) => {
      if (data.id === 'final') {
        resolve(data.result);
        return;
      }
      const operation = pending.get(data.id);
      pending.delete(data.id);
      if (data.error !== undefined) {
        operation.reject(new Error(data.error));
      } else {
        operation.resolve(data.result);
      }
    };
  });
  channel.port1.start();
  viewer._bridge._worker.postMessage({ type: 'connectGlobalCloudProbe', port: channel.port2 }, [
    channel.port2,
  ]);
  probe = (action, values = {}) =>
    new Promise((resolve, reject) => {
      pending.set(++requestId, { resolve, reject });
      channel.port1.postMessage({ id: requestId, action, ...values });
    });
  const layer = await viewer.scene.imageryLayers.add({
    source: {
      type: 'url-template',
      url: new URL('/testAssets/globalClouds/earth-{x}.jpg', location.href).href,
      tilingScheme: 'geographic',
      tileWidth: 1024,
      tileHeight: 1024,
      maximumLevel: 0,
      hasAlphaChannel: false,
    },
  });
  await layer.readyPromise;
  await settle();
  await settleSurface();
  return { canvas: [viewer.canvas.width, viewer.canvas.height], state: await probe('state') };
}

async function setPose(pose) {
  await viewer.camera.setProjection({
    kind: 'perspective',
    fov: (pose.fov * Math.PI) / 180,
    near: 1,
    far: 5e8,
  });
  await viewer.clock.configure({ currentTime: time(pose.date), shouldAnimate: false });
  await viewer.camera.setView(view(...pose.pose));
}

async function setClouds(patch) {
  Object.assign(environment.clouds, patch);
  await viewer.scene.configureEnvironment(environment);
  return settle();
}

async function setMap(globalMap) {
  return setClouds({ globalMap });
}

window.globalCloudAcceptance = {
  initialize,
  setPose,
  settleSurface,
  setMap,
  setClouds,
  motionWindow: (count, captureEndpoints = false) => probe('motionWindow', { count, captureEndpoints }),
  async setAA(mode) {
    await viewer.scene.updateAntiAliasingConfiguration({ mode });
    for (;;) {
      const state = await settle();
      if ((state.cloud.history !== undefined) === (mode === 'taa')) {
        return state;
      }
      await new Promise(requestAnimationFrame);
    }
  },
  move: (pose) => viewer.camera.setView(view(...pose)),
  state: () => probe('state'),
  frames: (count) => probe('frames', { count }),
  timing: (count) => probe('timing', { count }),
  projection: () => probe('projection'),
  async close() {
    await viewer?.destroy();
    return { final: await finalResources, errors };
  },
};
