import { Camera } from '../../../../src/render/scene/Camera.ts';
import { TemporalHistory } from '../../../../src/render/features/temporalReconstruction/TemporalHistory.ts';
import { TemporalResolveParameters } from '../../../../src/render/features/temporalReconstruction/TemporalResolveParameters.ts';
import { createTemporalDisplayOptions } from '../../../../src/render/features/temporalReconstruction/TemporalDisplayResolve.ts';
import { HdrDisplayConsumer, hdrDisplayUniforms } from '../../../../src/render/features/postProcess/hdr/HdrDisplayConsumer.ts';
import { PostProcessColorPass } from '../../../../src/render/features/postProcess/PostProcessColorPass.ts';
import { AntiAliasingConfiguration } from '../../../../src/shared/postProcess/AntiAliasingConfiguration.ts';
import { CesiumHdrSettings } from '../../../../src/render/features/postProcess/hdr/CesiumHdrSettings.ts';
import { HdrConfiguration } from '../../../../src/shared/postProcess/HdrConfiguration.ts';
import displayCode from '../../../../src/render/features/postProcess/hdr/shaders/hdrDisplay.wgsl';

const cases = [
  { name: 'occluded-two-tap', scene: [[0, 0, 0, 1], [1, 1, 1, 1]], cloud: [[0, 0, 0, 0], [0, 0, 0, 1]], expected: [0, 0, 0, 1] },
  { name: 'red-foreground-blue-background-aa', scene: [[1, 0, 0, 1], [0, 0, 1, 1]], cloud: [[0, 0, 0, 0], [.2, .2, .2, .8]], expected: [.6, .1, .2, 1] },
  { name: 'empty-cloud-preserves-scene', scene: [[.1, .2, .3, 1], [.3, .4, .5, 1]], cloud: [[0, 0, 0, 0], [0, 0, 0, 0]], expected: [.2, .3, .4, 1] },
  { name: 'opaque-cloud-preserves-integrated-radiance', scene: [[1, 1, 1, 1], [0, 0, 0, 1]], cloud: [[.1, .2, .3, 1], [.3, .4, .5, 1]], expected: [.2, .3, .4, 1] },
  { name: 'exposure-two-once', scene: [[0, 0, 0, 1], [0, 0, 0, 1]], cloud: [[.1, .2, .3, .5], [.1, .2, .3, .5]], exposure: 2, expected: [.2, .4, .6, 1] },
  { name: 'exposure-seven-once', scene: [[0, 0, 0, 1], [0, 0, 0, 1]], cloud: [[.1, .2, .3, .5], [.1, .2, .3, .5]], exposure: 7, expected: [.7, 1.4, 2.1, 1] },
  { name: 'independent-cloud-role-zero', scene: [[0, 0, 0, 1], [0, 0, 0, 1]], cloud: [[.3, .2, .1, .5], [.3, .2, .1, .5]], role: 0, expected: [.3, .2, .1, 1] },
  { name: 'negative-history-residual-retained', scene: [[0, 0, 0, 1], [1, 1, 1, 1]], cloud: [[0, 0, 0, 0], [0, 0, 0, 1]], history: [0, 0, 0, 1], expected: [-.24, -.24, -.24, 1] },
  { name: 'transparent-background-over', scene: [[.02, .04, .06, .2], [.06, .12, .18, .6]], cloud: [[.02, .03, .04, .4], [.02, .03, .04, .4]], expected: [.044, .078, .112, .64] },
  { name: 'alpha-history-residual-above-one-retained', scene: [[0, 0, 0, 0], [0, 0, 0, 1]], cloud: [[0, 0, 0, 1], [0, 0, 0, 0]], history: [0, 0, 0, 1], expected: [0, 0, 0, 1.24] },
  { name: 'stable-diagonal-positive-xy', jitter: [.25, .25], scene: [[0, 0, 0, 1], [0, 0, 0, 1]], cloud: [[.8, .2, .1, 1], [0, 0, 0, 1], [0, 0, 0, 1], [.8, .2, .1, 1]], complete: [1,1,1,1], expected: [.8, .2, .1, 1] },
  { name: 'stable-diagonal-negative-xy', pixel: 3, jitter: [-.25, -.25], scene: [[0, 0, 0, 1], [0, 0, 0, 1]], cloud: [[.8, .2, .1, 1], [0, 0, 0, 1], [0, 0, 0, 1], [.8, .2, .1, 1]], complete: [1,1,1,1], role: 0, expected: [.8, .2, .1, 1] },
  { name: 'mixed-diagonal-complete-center', jitter: [.25, .25], scene: [[0,0,0,1],[0,0,0,1]], cloud: [[.8,0,0,1],[.4,0,0,1],[0,0,0,0],[0,0,0,1]], complete: [1,1,0,1], expected: [.6,0,0,1] },
  { name: 'mixed-edge-partial-center-negative', pixel: 1, jitter: [-.25, 0], scene: [[0,0,1,1],[1,0,0,1]], cloud: [[.2,.2,.2,.8],[0,0,0,0]], complete: [1,0,1,0], expected: [.6,.1,.2,1] },
];

/** Fixed external texels feed the real fused consumer and the same production raw composition helper. */
export async function runCompositionControls(backend, capture) {
  const d = backend.device, objects = [], parents = [], owners = [], rows = [];
  const texture = (format, label) => {
    const t = backend.createTextureResource({ label, size: [2, 2], format, usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT });
    parents.push(t);
    return { texture: t, view: backend.createTextureView(t), width: 2, height: 2, format };
  };
  const write = (target, pair) => {
    const data = new Float32Array((pair.length === 4 ? pair : [...pair, ...pair]).flat());
    d.queue.writeTexture({ texture: target.texture }, data, { bytesPerRow: 32, rowsPerImage: 2 }, [2, 2]);
  };
  let history;
  try {
    history = new TemporalHistory(backend, { width: 2, height: 2 });
    const camera = new Camera(2, 2), configuration = new AntiAliasingConfiguration({ mode: 'taa', historyClampGamma: 2 }).getSnapshot();
    const parameters = new TemporalResolveParameters(history, configuration);
    history.beginFrame(camera.frameView, new Float64Array([.25, 0]), 0, 15, 1, undefined);
    parameters.update(camera.frameView, 1, 1, 1, 0);
    history.settleFrame(false);
    const source = texture('rgba32float', 'Control scene raster'), colors = [texture('rgba32float', 'Control cloud0'), texture('rgba32float', 'Control cloud1')];
    const complete = [texture('rg8unorm', 'Control complete0'), texture('rg8unorm', 'Control complete1')];
    const motion = texture('rg16float', 'External current motion');
    const surface = texture('rg32float', 'External current surface');
    const read = { color: texture('rgba32float', 'External prior scene color'), depth: texture('r32float', 'External prior scene depth') };
    const composition = new Float64Array([1, 1, 0, 0]);
    const temporal = { signal: { currentColor: source, motion, surface, history }, read, output: history.frames[1], values: parameters.values, cloud: { colors: colors.map(color => color.view), complete: complete.map(target => target.view), composition } };
    const display = new HdrDisplayConsumer(backend, source, undefined, temporal);
    owners.push(display);
    await display.prepare();
    const original = createTemporalDisplayOptions({ shaderId: 'viewer-control/display', label: 'Production cloud raw diagnostic', code: displayCode, colorFormat: 'rgba8unorm', uniforms: hdrDisplayUniforms, values: { colorBalance: [1, 1, 1, 1], options: [1, 0, 0, 0], exposureGamma: [1, 1 / 2.2, 0, 0], white: [1, 1, 1, 0] }, sourceViews: [source.view] }, temporal, 'cesium');
    const entry = '@fragment fn displayFragmentMain(@builtin(position) pixel:vec4f)->TemporalDisplayOutput {';
    if (original.code.split(entry).length !== 2) throw new Error('Production display diagnostic entry drift');
    const probe = new PostProcessColorPass(backend, {
      ...original, shaderId: 'viewer-control/production-raw',
      code: original.code.replace(entry, 'fn unusedDisplay(pixel:vec4f)->TemporalDisplayOutput {') + `
struct CloudRawDiagnostic { @location(0) raw:vec4f, @location(1) scene:vec4f }
@fragment fn displayFragmentMain(@builtin(position) pixel:vec4f)->CloudRawDiagnostic {
 let r=resolveTemporal(pixel);return CloudRawDiagnostic(composeTemporalCloudRaw(r.color,pixel),r.color);
}`,
      colorFormat: 'rgba32float', secondaryColorFormat: 'rgba32float', tertiaryColorFormat: undefined,
    });
    owners.push(probe);
    await probe.prepare();
    const bounded = new PostProcessColorPass(backend, {
      ...original, shaderId: 'viewer-control/production-bounded',
      code: original.code.replace(entry, 'fn unusedDisplay(pixel:vec4f)->TemporalDisplayOutput {') + `
@fragment fn displayFragmentMain(@builtin(position) pixel:vec4f)->@location(0) vec4f {
 return composeTemporalCloud(resolveTemporal(pixel).color,pixel);
}`,
      colorFormat: 'rgba32float', secondaryColorFormat: undefined, tertiaryColorFormat: undefined,
    });
    owners.push(bounded);
    await bounded.prepare();
    const outputs = [texture('rgba32float', 'Raw composition'), texture('rgba32float', 'Scene only'), texture('rgba32float', 'Bounded composition'), texture(backend.format, 'Actual encoded display')];
    const bgra = backend.format === 'bgra8unorm';
    const reader = d.createBuffer({ label: 'Bounded10 production composition controls', size: 256 * 2 * 5, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    objects.push(reader);
    const settings = new CesiumHdrSettings();
    settings.update(HdrConfiguration.normalize({ enabled: true, pipeline: 'cesium', cesium: { tonemapper: 'REINHARD', gamma: 2.2, exposure: 1 } }));
    d.queue.writeTexture({ texture: motion.texture }, new Uint8Array(16), { bytesPerRow: 8 }, [2, 2]);
    d.queue.writeTexture({ texture: surface.texture }, new Float32Array([0, -2, 0, -2, 0, -2, 0, -2]), { bytesPerRow: 16 }, [2, 2]);
    d.queue.writeTexture({ texture: read.depth.texture }, new Float32Array([-1, -1, -1, -1]), { bytesPerRow: 8 }, [2, 2]);
    for (const control of cases) {
      const role = control.role ?? 1;
      parameters.values.jitter.set(control.jitter ?? [.25, 0]);
      for (let i=0;i<2;i++) {
        const flags = control.complete ?? [0,0,0,0];
        const data = Uint8Array.from(flags.flatMap(bit => [(i === role ? bit : 1-bit)*255, 0]));
        d.queue.writeTexture({texture:complete[i].texture},data,{bytesPerRow:4},[2,2]);
      }
      write(source, control.scene);
      write(colors[role], control.cloud);
      write(colors[1 - role], [[7, 5, 3, 1], [7, 5, 3, 1]]);
      write(read.color, [control.history ?? [0, 0, 0, 1], control.history ?? [0, 0, 0, 1]]);
      composition[0] = control.exposure ?? 1;
      composition[1] = role;
      parameters.values.viewportWeight[2] = control.history ? .04 : 1;
      parameters.values.viewportWeight[3] = control.history ? 1 : 0;
      await capture({ encode(encoder) {
        display.encode(encoder, outputs[3].view, undefined, settings.getSnapshot());
        probe.encodePrepared(encoder, outputs[0].view, true, outputs[1].view);
        bounded.encodePrepared(encoder, outputs[2].view, true);
        const targets = [...outputs.slice(0, 2), history.frames[1].color, outputs[2], outputs[3]];
        targets.forEach((target, index) => encoder.copyTextureToBuffer({ texture: target.texture }, { buffer: reader, offset: index * 512, bytesPerRow: 256 }, [2, 2]));
      } });
      await reader.mapAsync(GPUMapMode.READ);
      let row;
      try {
        const data = reader.getMappedRange();
        const x = (control.pixel ?? 0) % 2, y = Math.floor((control.pixel ?? 0) / 2);
        const offset = y * 256 + x * 16;
        const bytes = Array.from(new Uint8Array(data, 2048 + y * 256 + x * 4, 4));
        row = { ...control, role, raw: Array.from(new Float32Array(data, offset + 0, 4)), scene: Array.from(new Float32Array(data, offset + 512, 4)), actualHistory: Array.from(new Float32Array(data, offset + 1024, 4)), bounded: Array.from(new Float32Array(data, offset + 1536, 4)), encodedFormat: backend.format, encodedBytes: bytes, encoded: bgra ? [bytes[2], bytes[1], bytes[0], bytes[3]] : bytes };
      } finally { reader.unmap(); }
      row.rangeLimitedComponents = row.raw.filter((value, index) => index === 3 ? value < 0 || value > 1 : value < 0).length;
      rows.push(row);
      for (let channel = 0; channel < 4; channel++) {
        const tolerance = 1e-5 + 1e-4 * Math.abs(control.expected[channel]);
        if (Math.abs(row.raw[channel] - control.expected[channel]) > tolerance) throw new Error('Production raw composition control failed: ' + control.name + ': ' + row.raw);
        const expectedBounded = channel === 3 ? Math.min(1, Math.max(0, control.expected[channel])) : Math.max(0, control.expected[channel]);
        if (Math.abs(row.bounded[channel] - expectedBounded) > tolerance) throw new Error('Production bounded composition control failed: ' + control.name);
        if (Math.abs(row.actualHistory[channel] - row.scene[channel]) > 1e-5) throw new Error('Cloud contaminated actual scene color history');
        const alpha = Math.min(1, Math.max(0, row.raw[3]));
        const linear = Math.max(0, row.raw[channel]) / Math.max(alpha, 1e-20);
        const expectedByte = channel === 3 ? Math.round(alpha * 255) : Math.round(Math.pow(linear / (1 + linear), 1 / 2.2) * alpha * 255);
        if (Math.abs(row.encoded[channel] - expectedByte) > 1) throw new Error('Actual encoded display/range treatment differs: ' + control.name);
      }
    }
    return { status: 'passed', rows, diagnostic: 'Actual production helpers with an additional raw-output entry; actual HdrDisplayConsumer and its scene history also executed', scope: '2x2 fixed external inputs, not ordinary Viewer image quality' };
  } finally {
    for (const owner of owners.reverse()) owner.destroy();
    history?.destroy();
    for (const texture of parents) backend.releaseTextureResource(texture);
    for (const object of objects) object.destroy();
  }
}
