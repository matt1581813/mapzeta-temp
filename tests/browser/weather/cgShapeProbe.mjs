// Test-only Worker append: suppress one encode branch without changing the public rig or cloud history.
self.cgTrackCapture = async ({ name, scene, seed }) => {
  const pass = runtime._environment._current.hdr._lightning;
  const director = runtime._environment.weather.lightning;
  const key = name === 'channel' ? 'activeNodes' : name === 'volume' ? 'activeChannels' : null;
  const orig = pass.encode;
  if (key)
    pass.encode = function (...args) {
      Object.defineProperty(director, key, { get: () => 0, configurable: true });
      try {
        return orig.apply(this, args);
      } finally {
        delete director[key];
      }
    };
  try {
    return await lightningSequence({
      withStrike: name !== 'off',
      secondsOfDay: scene.t + 0.4,
      request: { ...scene.request, seed },
    });
  } finally {
    if (key) pass.encode = orig;
  }
};
self.cgTrackFilm = async ({ t, request }) => {
  const env = runtime._environment,
    scene = runtime._scene,
    original = scene.prepareFrame;
  const shots = Array.from({ length: 48 }, () => shotBuffer());
  let frame = 0;
  scene.prepareFrame = function (stamp) {
    original.call(this, stamp);
    this.clock.currentTime.secondsOfDay = t + 1 + frame / 60;
    if (frame === 12)
      env.weather.triggerLightning({ ...request, strokes: 4 }, this.camera.frameView.positionWC);
    if (frame < shots.length) shot = shots[frame];
    frame++;
  };
  try {
    await captureWindow(shots.length);
    return await Promise.all(shots.map(shotPng));
  } finally {
    scene.prepareFrame = original;
  }
};
