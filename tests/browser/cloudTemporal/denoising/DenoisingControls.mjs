import statistics from '../../../../src/render/features/denoising/shaders/temporalStatistics.wgsl';
import { PostProcessColorPass } from '../../../../src/render/features/postProcess/PostProcessColorPass.ts';
import { CloudTemporalResolve } from '../../../../src/render/features/temporalReconstruction/clouds/CloudTemporalResolve.ts';
import { TemporalSurface } from '../temporal/TemporalSurface.mjs';
import { Camera } from '../../../../src/render/scene/Camera.ts';
import { Cartesian3 } from '@cesium/core';
import { TemporalJitter } from '../../../../src/render/features/temporalReconstruction/TemporalJitter.ts';
import { cloudBayerOffsets } from '../../../../src/render/features/volume/clouds/CloudBayerSampling.ts';

const vertex = `@vertex fn displayVertexMain(@builtin(vertex_index) i:u32)->@builtin(position) vec4f {
 let p=array<vec2f,3>(vec2f(-1,-1),vec2f(3,-1),vec2f(-1,3));return vec4f(p[i],0,1);
}`;

/** Execute the shared production numerical helpers; independent expectations are fixed constants. */
export async function runStatisticsControls(b, capture) {
  const values = { prior: new Float64Array(4), observation: new Float64Array(4) };
  const code =
    statistics +
    vertex +
    `
struct Values {prior:vec4f,observation:vec4f}
@group(1) @binding(0) var<uniform> values:Values;
@fragment fn displayFragmentMain()->@location(0) vec4f {
 let h=denoisingHistoryWeight(values.prior.z,values.observation.y,values.observation.x-values.prior.x,max(values.prior.y,values.observation.z),2.0,8.0);
 let m=denoisingAccumulateMoments(DenoisingMoments(values.prior.x,values.prior.y),values.observation.x,h);
 return vec4f(m.mean,m.variance,denoisingQuantizedCount(h,8.0),h);
}`;
  const cases = [
    {
      name: 'three-old-one-new',
      prior: [1, 1, 3, 0],
      observation: [2, 1, 1, 0],
      expected: [1.25, 0.9375, 4, 3],
    },
    {
      name: 'cap-eight-is-seven-old',
      prior: [1, 1, 8, 0],
      observation: [2, 1, 1, 0],
      expected: [1.125, 0.984375, 8, 7],
    },
    {
      name: 'partial-support-grows-count',
      prior: [1, 1, 1, 0],
      observation: [2, 0.75, 1, 0],
      expected: [11 / 7, 33 / 49, 2, 0.75],
    },
    {
      name: 'zero-variance-no-innovation',
      prior: [1, 0, 3, 0],
      observation: [1, 1, 0, 0],
      expected: [1, 0, 4, 3],
    },
    {
      name: 'zero-variance-real-change',
      prior: [1, 0, 3, 0],
      observation: [2, 1, 0, 0],
      expected: [2, 0, 1, 0],
    },
    {
      name: 'variance-changes-confidence',
      prior: [1, 0.01, 3, 0],
      observation: [2, 1, 0.01, 0],
      expected: [1.8928571428571428, 0.09673469387755103, 1, 0.12],
    },
    {
      name: 'small-linear-variance-stays-fp32',
      prior: [1e-5, 1e-10, 3, 0],
      observation: [2e-5, 1, 1e-10, 0],
      expected: [1.25e-5, 0.9375e-10, 4, 3],
    },
  ];
  const pass = new PostProcessColorPass(b, {
    shaderId: 'cloud-denoising/shared-statistics',
    label: 'Actual shared denoising statistics controls',
    code,
    colorFormat: 'rgba32float',
    uniforms: {
      members: [
        { name: 'prior', type: 'vec4<f32>' },
        { name: 'observation', type: 'vec4<f32>' },
      ],
    },
    values,
    sourceViews: [],
  });
  const output = b.createTextureResource({
    label: 'Statistics control output',
    size: [1, 1],
    format: 'rgba32float',
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
  });
  const view = b.createTextureView(output);
  const reader = b.device.createBuffer({
    label: 'Seven bounded statistics controls',
    size: 256,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });
  const rows = [];
  try {
    await pass.prepare();
    for (const item of cases) {
      values.prior.set(item.prior);
      values.observation.set(item.observation);
      await capture({
        encode(encoder) {
          pass.encodePrepared(encoder, view, true);
          encoder.copyTextureToBuffer({ texture: output }, { buffer: reader, bytesPerRow: 256 }, [1, 1]);
        },
      });
      await reader.mapAsync(GPUMapMode.READ);
      let actual;
      try {
        actual = Array.from(new Float32Array(reader.getMappedRange(), 0, 4));
      } finally {
        reader.unmap();
      }
      const errors = actual.map((value, index) => Math.abs(value - item.expected[index]));
      if (
        actual.some(
          (value, index) =>
            !Number.isFinite(value) || errors[index] > Math.max(1e-18, Math.abs(item.expected[index]) * 2e-5)
        )
      )
        throw new Error(
          item.name +
            ': actual shared statistics mismatch ' +
            JSON.stringify({ actual, expected: item.expected })
        );
      rows.push({ ...item, actual });
    }
    return { status: 'passed', rows };
  } finally {
    pass.destroy();
    reader.destroy();
    if (!b.destroyed) b.releaseTextureResource(output);
  }
}

const seedCode = `
struct Seed {current:vec4f,history:vec4f,moments:vec4f,options:vec4f,raster:vec4f}
@group(0) @binding(0) var<uniform> seed:Seed;
@vertex fn vertex(@builtin(vertex_index) i:u32)->@builtin(position) vec4f {let p=array<vec2f,3>(vec2f(-1,-1),vec2f(3,-1),vec2f(-1,3));return vec4f(p[i],0,1);}
struct Current {@location(0) color:vec4f,@location(1) front:f32,@location(2) limit:f32}
@fragment fn current(@builtin(position) p:vec4f)->Current {
 let checker=select(1.0,3.0,((u32(p.x)+u32(p.y))&1u)==1u);
 let value=select(seed.current.x,checker,seed.options.x==1.0);
 let miss=seed.options.x==2.0&&((u32(p.x)+u32(p.y))&1u)==0u;
 let front=select(seed.current.y,-1.0,miss);
 var color=vec4f(vec3f(select(value,0.0,miss)),select(.5,0.0,front<0.0));
 let pixel=min(floor(p.xy)*4.0+seed.raster.xy,seed.options.zw-1.0)+.5;
 if(seed.options.x==3.0){color=vec4f((pixel-seed.raster.zw)/seed.options.zw,.25,.5);}
 if(seed.options.x==4.0){color=vec4f(vec3f(select(0.0,1.0,all(vec2i(p.xy)==vec2i(1)))),.5);}
 return Current(color,front,seed.current.z);
}
struct History {@location(0) color:vec4f,@location(1) front:f32,@location(2) metadata:vec2f,@location(3) moments:vec2f}
@fragment fn history(@builtin(position) p:vec4f)->History {
 let odd=(u32(p.x)&1u)==1u;
 let zeroDepth=seed.options.y>=7.0&&seed.options.y<=9.0;
 let singleTapMissing=seed.options.y==6.0&&any(vec2i(p.xy)!=vec2i(6,4));
 let count=select(seed.history.w,0.0,(odd&&(seed.options.y==1.0||zeroDepth))||singleTapMissing);
 let complete=select(seed.history.z,0.0,odd&&(seed.options.y==2.0||seed.options.y==8.0));
 let front=select(seed.history.y,2000.0,odd&&seed.options.y==3.0);
 let signedFront=select(front,-1.0,(odd&&(seed.options.y==4.0||zeroDepth))||seed.options.y==9.0);
 let color=select(vec4f(vec3f(seed.history.x),seed.moments.z),vec4f(0),zeroDepth&&(odd||seed.options.y==9.0));
 return History(color,signedFront,vec2f(complete,count*(31.0/255.0)),seed.moments.xy);
}`;

/** Use actual CloudTemporalResolve roles; only external input texels are seeded by diagnostic passes. */
export class FragmentControls {
  static async create(b, scene, extent) {
    const owner = new FragmentControls(b, scene, extent);
    try {
      await owner.prepare();
      return owner;
    } catch (error) {
      owner.destroy();
      throw error;
    }
  }
  constructor(b, scene, extent) {
    Object.assign(this, { b, scene, extent });
    this.width = typeof extent === 'number' ? extent : extent.width;
    this.height = typeof extent === 'number' ? extent : extent.height;
    this.rowBytes = Math.ceil(this.width * 16 / 256) * 256;
    this.diagnostics = [];
    this.cameras = [new Camera(this.width, this.height), new Camera(this.width, this.height)];
    this.jitters = [new TemporalJitter(this), new TemporalJitter(this)];
  }
  async prepare() {
    const b = this.b;
    this.surface = await TemporalSurface.create(b, this.width, this.height);
    this.temporal = await CloudTemporalResolve.create(b, this.scene, this.surface);
    const module = b.device.createShaderModule({ label: 'Denoising external signal seed', code: seedCode });
    const groupLayout = b.device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform', minBindingSize: 80 } },
      ],
    });
    const layout = b.device.createPipelineLayout({ bindGroupLayouts: [groupLayout] });
    this.seedPipelines = [];
    for (const [entryPoint, formats] of [
      ['current', ['rgba32float', 'r32float', 'r32float']],
      ['history', ['rgba32float', 'r32float', 'rg8unorm', 'rg32float']],
    ]) {
      this.seedPipelines.push(
        await b.device.createRenderPipelineAsync({
          layout,
          vertex: { module, entryPoint: 'vertex' },
          fragment: { module, entryPoint, targets: formats.map((format) => ({ format })) },
          primitive: { topology: 'triangle-list' },
        })
      );
    }
    this.seedBuffer = b.createBufferResource({
      label: 'Denoising seed values',
      size: 80,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this.seedGroup = b.device.createBindGroup({
      layout: groupLayout,
      entries: [{ binding: 0, resource: { buffer: this.seedBuffer } }],
    });
    this.diagnosticTexture = b.createTextureResource({
      label: 'Production resolve diagnostic route',
      size: [this.width, this.height],
      format: 'rgba32float',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
    });
    this.diagnosticView = b.createTextureView(this.diagnosticTexture);
    for (const role of this.temporal._roles) {
      const options = role._options;
      const original = '@fragment fn displayFragmentMain(@builtin(position) p:vec4f)->CloudResolveOutput {';
      if (options.code.split(original).length !== 2) throw new Error('Production denoising entry drift');
      const pass = new PostProcessColorPass(b, {
        ...options,
        shaderId: 'cloud-denoising/production-diagnostic',
        code:
          options.code.replace(original, 'fn unusedProductionResolve(p:vec4f)->CloudResolveOutput {') +
          '\n@fragment fn displayFragmentMain(@builtin(position) p:vec4f)->@location(0) vec4f { let r=resolveCloudSignal(p);return vec4f(f32(r.route),r.support,r.historyCount,r.oldWeight); }',
        secondaryColorFormat: undefined,
        tertiaryColorFormat: undefined,
        fourthColorFormat: undefined,
      });
      this.diagnostics.push(pass);
      await pass.prepare();
    }
    this.reader = b.device.createBuffer({
      label: 'Bounded production denoising outputs',
      size: this.height * this.rowBytes * 7,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
  }
  async frame(capture, item, seedPrior = true) {
    const b = this.b,
      t = this.temporal,
      h = t.history,
      stride = this.rowBytes * this.height;
    if (item.phase !== undefined) h._phase = item.phase;
    const offset = cloudBayerOffsets[h.phase % 16];
    for (const jitter of this.jitters) {
      jitter.reset();
      for (let index = 0; index < (item.jitterIndex ?? 0); index++) jitter.commit();
      if (item.jitterIndex !== undefined) jitter.prepare(this.cameras[0].frameView);
    }
    const jitterPixels = item.jitterIndex === undefined ? [0, 0] : this.jitters[0].pixels;
    const priorColor = item.historyColor ?? 1.5;
    const data = new Float32Array([
      item.currentColor ?? 2,
      item.currentFront ?? 1000,
      item.limit ?? -1,
      0,
      priorColor,
      item.historyFront ?? 1000,
      item.complete ?? 1,
      item.count ?? 3,
      priorColor,
      item.variance ?? 1,
      item.historyOpacity ?? .5,
      0,
      item.currentPattern ?? (item.checker === false ? 0 : 1),
      item.pattern ?? 0,
      this.width,
      this.height,
      ...offset,
      ...jitterPixels,
    ]);
    b.device.queue.writeBuffer(this.seedBuffer, 0, data);
    if (item.projection) {
      for (const [index, camera] of this.cameras.entries()) {
        const yaw = index === 0 ? (item.yaw ?? 0) : 0;
        const shift = index === 0 ? (item.translation ?? [0, 0, 0]) : [0, 0, 0];
        camera.setProjection(
          item.projection === 'orthographic'
            ? { kind: 'orthographic', width: this.width, near: 1, far: 1e8 }
            : { kind: 'perspective', fov: Math.PI / 2, near: 1, far: 1e8 }
        );
        // Earth-sized position exercises the production split-camera path; the expected footprint is camera-relative.
        camera.setView({
          destination: new Cartesian3(42146000.123 + shift[0], 17.456 + shift[1], 29.789 + shift[2]),
          orientation: {
            direction: new Cartesian3(Math.sin(yaw), 0, -Math.cos(yaw)),
            up: new Cartesian3(0, 1, 0),
          },
        });
      }
    }
    let metadata;
    await capture({
      encode: (encoder) => {
        const base = item.projection ? this.cameras[0].frameView : b._frameInputs.view;
        const view = item.jitterIndex === undefined ? base : this.jitters[0].prepare(base);
        t.beginFrame(view, item.jitterIndex === undefined ? undefined : this.jitters[0].uv);
        h.assertCanEncode();
        // Controlled prior camera is an external test input; production Camera/raster and sequence remain unchanged.
        if (item.projection && seedPrior) {
          const previous = item.jitterIndex === undefined ? this.cameras[1].frameView : this.jitters[1].prepare(this.cameras[1].frameView);
          h.previousCamera.capture(previous, item.jitterIndex === undefined ? undefined : this.jitters[1].uv);
        }
        else if (!item.projection) h.previousCamera.copy(h.currentCamera);
        h._valid = !item.invalidate;
        h.previousCamera.projection[8] -= (2 * (item.shiftX ?? 0)) / this.width;
        h.previousCamera.projection[9] += (2 * (item.shiftY ?? 0)) / this.height;
        if (item.outside) h.previousCamera.projection[8] += 4;
        this.surface.configure(view, item.surfaceDistance ?? 500, item.surfaceMode ?? 'none');
        this.surface.encode(encoder);
        const prior = h.frames[h.readIndex];
        const targets = [
          [h.current.color, h.current.front, h.current.truncatedLimit],
          [prior.color, prior.front, prior.complete, prior.moments],
        ];
        for (let index = 0; index < (seedPrior ? 2 : 1); index++) {
          const pass = encoder.beginRenderPass({
            label: 'External denoising input ' + index,
            colorAttachments: targets[index].map((target) => ({
              view: target.view,
              loadOp: 'clear',
              storeOp: 'store',
            })),
          });
          try {
            pass.setPipeline(this.seedPipelines[index]);
            pass.setBindGroup(0, this.seedGroup);
            pass.draw(3);
          } finally {
            pass.end();
          }
        }
        t.parameters.update(this.scene.coordinates, this.scene.currentParameters);
        if (item.mapping) {
          t.parameters.values.mapping.set(item.mapping);
          t.parameters.values.mappingHigh.set(item.mapping);
          t.parameters.values.mappingLow.fill(0, 0, 3);
        }
        const phase = t.parameters.values.extentPhase;
        metadata = {
          name: item.name,
          projection: item.projection,
          translation: item.translation,
          yaw: item.yaw,
          mapping: item.mapping,
          actualMapping: Array.from(t.parameters.values.mapping.slice(0, 3), Math.fround),
          phase: h.phase,
          width: this.width, height: this.height, offset: Array.from(offset), jitterPixels: Array.from(jitterPixels),
          freshPixel: item.freshPixel ?? [Math.min(4 + phase[2], this.width - 1), Math.min(4 + phase[3], this.height - 1)],
          targetPixel: item.targetPixel ?? [
            Math.min(4 + ((phase[2] + 1) % 4), this.width - 1),
            Math.min(4 + phase[3], this.height - 1),
          ],
        };
        t._roles[h.readIndex].encode(encoder, t.output);
        if (item.repair) {
          t._repair.setTemporalPhase(h.phase);
          this.scene.encode(encoder, t._repair, t.output.color.view, t.output.front.view, t.output.complete.view);
        }
        this.diagnostics[h.readIndex].encodePrepared(encoder, this.diagnosticView, true);
        // A phase-zero full production kernel is an independent target-ray
        // oracle for repair; it never reads the history targets it replaces.
        if (item.referencePass) this.scene.encode(encoder, item.referencePass, prior.color.view, prior.front.view);
        h.markEncoded();
        for (const [index, target] of [
          t.output.color,
          t.output.front,
          t.output.complete,
          t.output.moments,
          { texture: this.diagnosticTexture },
          ...(item.referencePass ? [prior.color, prior.front] : []),
        ].entries())
          encoder.copyTextureToBuffer(
            { texture: target.texture },
            { buffer: this.reader, offset: index * stride, bytesPerRow: this.rowBytes },
            [this.width, this.height]
          );
      },
    });
    h.settle();
    await this.reader.mapAsync(GPUMapMode.READ);
    try {
      const mapped = this.reader.getMappedRange();
      for (const [name, pixel] of [
        ['fresh', metadata.freshPixel],
        ['target', metadata.targetPixel],
        ...(item.probes ?? []).map((pixel, index) => ['probe' + index, pixel]),
      ]) {
        const [x, y] = pixel;
        metadata[name] = {
          color: Array.from(new Float32Array(mapped, y * this.rowBytes + x * 16, 4)),
          front: new Float32Array(mapped, stride + y * this.rowBytes + x * 4, 1)[0],
          complete: new Uint8Array(mapped, stride * 2 + y * this.rowBytes + x * 2, 1)[0] / 255,
          count: new Uint8Array(mapped, stride * 2 + y * this.rowBytes + x * 2 + 1, 1)[0] / 31,
          moments: Array.from(new Float32Array(mapped, stride * 3 + y * this.rowBytes + x * 8, 2)),
          diagnostic: Array.from(new Float32Array(mapped, stride * 4 + y * this.rowBytes + x * 16, 4)),
          ...(item.referencePass ? {
            referenceColor: Array.from(new Float32Array(mapped, stride * 5 + y * this.rowBytes + x * 16, 4)),
            referenceFront: new Float32Array(mapped, stride * 6 + y * this.rowBytes + x * 4, 1)[0],
          } : {}),
        };
      }
      return metadata;
    } finally {
      this.reader.unmap();
    }
  }
  destroy() {
    for (const pass of this.diagnostics) pass.destroy();
    this.temporal?.destroy();
    this.surface?.destroy();
    this.reader?.destroy();
    if (!this.b.destroyed) {
      if (this.seedBuffer) this.b.releaseBufferResource(this.seedBuffer);
      if (this.diagnosticTexture) this.b.releaseTextureResource(this.diagnosticTexture);
    }
  }
}

/** Validate full production branches and real feedback; no CPU implementation of the denoising algorithm. */
export async function runDenoisingFragmentControls(b, runtime, capture) {
  const scene = runtime._environment._current.clouds.pass;
  const owner = await FragmentControls.create(b, scene, 16);
  const rows = [];
  try {
    const cases = [
      { name: 'fresh-valid-history-accumulates', expectedCount: 4, expectedColor: 1.375 },
      {
        name: 'first-history-invalid',
        invalidate: true,
        expectedCount: 1,
        expectedColor: 1,
        expectedTargetCount: 0,
      },
      {
        name: 'partial-positive-statistics',
        count: 1,
        historyColor: 2,
        pattern: 1,
        shiftX: 0.25,
        expectedCount: 1.75,
        expectedColor: 10 / 7,
      },
      {
        name: 'complete-discontinuity-still-rejects-footprint',
        pattern: 2,
        shiftX: 0.25,
        expectedCount: 1,
        expectedColor: 1,
        expectedRoute: 7,
      },
      {
        name: 'stationary-perspective-depth-variation-keeps-footprint',
        pattern: 3,
        shiftX: 0.25,
        expectedCount: 4,
        expectedColor: 1.375,
        expectedRoute: 2,
      },
      {
        name: 'negative-front-still-rejects-footprint',
        pattern: 4,
        shiftX: 0.25,
        expectedCount: 1,
        expectedColor: 1,
        expectedRoute: 6,
      },
      { name: 'previous-uv-outside', outside: true, expectedCount: 1, expectedColor: 1, expectedRoute: 5 },
      {
        name: 'spatial-only-history-has-no-statistics',
        count: 0,
        expectedCount: 1,
        expectedColor: 1,
        expectedRoute: 4,
        expectedTargetCount: 0,
      },
      {
        name: 'fresh-partial-exact-no-statistics',
        limit: 100,
        expectedCount: 0,
        expectedColor: 1,
        expectedComplete: 0,
        expectedRoute: 8,
      },
      {
        name: 'fresh-empty-remains-authoritative',
        checker: false,
        currentColor: 0,
        currentFront: -1,
        expectedCount: 1,
        expectedColor: 0,
        expectedRoute: 9,
      },
      {
        name: 'front-zero-remains-valid-current',
        checker: false,
        currentColor: 1,
        currentFront: 0,
        historyFront: 0,
        expectedCount: 1,
        expectedColor: 1,
      },
      {
        name: 'partial-nonfresh-decreases-confidence',
        checker: false,
        currentColor: 2,
        historyColor: 2,
        count: 8,
        pattern: 1,
        shiftX: 0.2,
        // Confidence keeps the actual footprint support instead of integer
        // rounding: fresh = 1 + 8*.2; nonfresh = 8*.8, within half an RG8 step.
        expectedCount: 2.6,
        expectedColor: 2,
        expectedTargetCount: 6.4,
      },
      {
        name: 'clipped-history-synchronizes-mean-and-confidence',
        checker: false,
        currentColor: 2,
        historyColor: 1.5,
        count: 8,
        expectedCount: 8,
        expectedColor: 2,
        expectedRoute: 18,
      },
    ];
    const geometryCases = [
      { name: 'perspective-small-translation-within-one-pixel', translation: [50, 0, 0] },
      { name: 'perspective-translation-over-one-pixel', translation: [400, 0, 0], rejects: true },
      { name: 'perspective-pure-rotation-depth-independent', yaw: 0.1 },
      { name: 'perspective-large-front-stationary', currentFront: 1e7, historyFront: 2e7 },
      {
        name: 'perspective-history-point-behind-current-eye',
        translation: [0, 0, -2000],
        historyFront: 1000,
        rejects: true,
      },
      { name: 'orthographic-parallel-depth-variation', projection: 'orthographic' },
      { name: 'orthographic-front-zero', projection: 'orthographic', currentFront: 0, historyFront: 0 },
      { name: 'orthographic-zero-history-front', projection: 'orthographic', historyFront: 0 },
      {
        name: 'orthographic-zero-current-front',
        projection: 'orthographic',
        currentFront: 0,
      },
      {
        name: 'orthographic-small-rotation-within-one-pixel',
        projection: 'orthographic',
        yaw: 0.0002,
        mapping: [0.5, 2, 1],
      },
      {
        name: 'orthographic-rotation-over-one-pixel',
        projection: 'orthographic',
        yaw: 0.01,
        mapping: [0.5, 2, 1],
        rejects: true,
      },
      {
        name: 'orthographic-history-point-behind-current-eye',
        projection: 'orthographic',
        translation: [0, 0, -100],
        currentFront: 0,
        historyFront: 0,
        rejects: true,
      },
    ];
    for (const item of geometryCases)
      cases.push({
        projection: 'perspective',
        checker: false,
        currentColor: 2,
        historyColor: 2,
        currentFront: 1000,
        historyFront: 2000,
        expectedCount: item.rejects ? 1 : 4,
        expectedColor: 2,
        expectedRoute: item.rejects ? 6 : 2,
        ...item,
      });
    for (const item of cases) {
      const row = await owner.frame(capture, item);
      const fresh = row.fresh;
      if (
        Math.abs(fresh.count - item.expectedCount) > 1 / 62 + 1e-5 ||
        Math.abs(fresh.color[0] - item.expectedColor) > 2e-4 ||
        fresh.complete !== (item.expectedComplete ?? 1) ||
        (item.expectedRoute !== undefined && fresh.diagnostic[0] !== item.expectedRoute)
      )
        throw new Error(item.name + ': production resolve mismatch ' + JSON.stringify(row));
      if (item.name === 'front-zero-remains-valid-current' && fresh.front !== 0)
        throw new Error('Front zero was lost');
      if (item.expectedTargetCount !== undefined && Math.abs(row.target.count - item.expectedTargetCount) > 1 / 62 + 1e-5)
        throw new Error(item.name + ': nonfresh confidence mismatch ' + JSON.stringify(row));
      if (item.name === 'fresh-partial-exact-no-statistics' && fresh.moments.some((value) => value !== 0))
        throw new Error('Incomplete ray leaked statistics');
      if (
        item.name === 'clipped-history-synchronizes-mean-and-confidence' &&
        (Math.abs(fresh.moments[0] - 2) > 1e-5 || Math.abs(fresh.moments[1] - 1.09375) > 1e-4)
      )
        throw new Error('Clip statistics are not synchronized');
      rows.push(row);
    }
    for (let frame = 0; frame < 8; frame++) {
      const row = await owner.frame(
        capture,
        {
          name: 'fractional-full-footprint-feedback-' + frame,
          checker: false,
          currentColor: 2,
          historyColor: 2,
          count: 8,
          shiftX: 0.01,
          shiftY: 0.09,
        },
        frame === 0
      );
      if (row.target.count !== 8 || row.target.diagnostic[1] !== 1)
        throw new Error('R001 full-support feedback decayed ' + JSON.stringify(row));
      rows.push(row);
    }
  } finally {
    owner.destroy();
  }
  const growth = await FragmentControls.create(b, scene, 1);
  try {
    for (let frame = 0; frame < 9; frame++) {
      const row = await growth.frame(
        capture,
        {
          name: 'real-fresh-feedback-growth-' + frame,
          checker: false,
          currentColor: 2,
          historyColor: 2,
          count: 1,
        },
        frame === 0
      );
      if (row.fresh.count !== Math.min(8, frame + 2))
        throw new Error('Actual fresh feedback did not grow/cap ' + JSON.stringify(row));
      rows.push(row);
    }
  } finally {
    growth.destroy();
  }
  return { status: 'passed', rows };
}
