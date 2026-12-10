import { cloudTemporalNoiseSlice } from '../../../../src/render/features/volume/clouds/CloudBayerSampling.ts';
import { cloudSceneRadianceCode, cloudSceneCycloneRadianceCode, cloudSceneRegionalSeaRadianceCode, cloudSceneRegionalSeaCycloneRadianceCode } from '../../../../src/render/features/volume/clouds/CloudShaderSource.ts';
import intersections from '../../../../src/render/features/volume/clouds/shaders/cloudRayIntersections.wgsl';
import geometry from '../../../../src/render/features/volume/clouds/shaders/cloudSceneGeometry.wgsl';
import depth from '../../../../src/render/gpu/shaderLibrary/sceneDepthReconstruction.wgsl';
import viewCode from '../../../../src/render/features/volume/clouds/shaders/cloudView.wgsl';
import bayer from '../../../../src/render/features/volume/clouds/shaders/cloudBayerView.wgsl';
import repair from '../../../../src/render/features/volume/clouds/shaders/cloudTemporalRepair.wgsl';

const entry = `struct ViewerFullReference { @location(0) color:vec4f, @location(1) front:f32, @location(2) limit:f32 }
@fragment fn viewerFullReference(@builtin(position) p:vec4f)->ViewerFullReference {
 let ray=cloudSceneRay(p.xy);let c=cloudEvaluateLayerForRay(ray,p.xy,i32(cloudBayer.offsetSlice.z));
 return ViewerFullReference(c.color,c.front,ray.truncatedLimit);
}`;

/** Full physical rays on the exact current raster and STBN bindings; no spatial resolve serves as truth. */
export async function captureFullRaster(backend, runtime, capture) {
  const record = runtime._environment._current,
    hdr = record.hdr,
    candidate = hdr._cloudTemporal;
  const width = record.source.width,
    height = record.source.height;
  if (width > 192 || height > 128)
    throw new Error('Full-reference diagnostic is restricted to the small Viewer extent');
  const d = backend.device,
    objects = [],
    targets = [];
  try {
    for (const format of ['rgba32float', 'r32float', 'r32float']) {
      const texture = d.createTexture({
        label: 'Actual full-ray Viewer reference',
        size: [width, height],
        format,
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
      });
      objects.push(texture);
      targets.push({ texture, view: texture.createView() });
    }
    const token = candidate._repair;
    const resources = token._resources;
    const regional = resources.textures.hasRegionalSea && resources.isRegionalSeaViewActive();
    const legacy = token._legacyPipeline !== undefined && !regional;
    const cyclone = resources.textures.hasCycloneVolume;
    const radiance = regional
      ? (cyclone ? cloudSceneRegionalSeaCycloneRadianceCode : cloudSceneRegionalSeaRadianceCode)
      : (cyclone ? cloudSceneCycloneRadianceCode : cloudSceneRadianceCode);
    const module = d.createShaderModule({
      label: 'Actual current-ray full kernel with candidate STBN phase',
      code: [radiance, intersections, geometry, depth, viewCode, bayer, repair, entry].join('\n'),
    });
    const native = (legacy ? token._legacyPipeline : token._pipeline).pipeline;
    const layout = d.createPipelineLayout({
      bindGroupLayouts: [0, 1, 2, 3].map((index) => native.getBindGroupLayout(index)),
    });
    const pipeline = await d.createRenderPipelineAsync({
      layout,
      vertex: { module, entryPoint: 'cloudVertexMain' },
      fragment: {
        module,
        entryPoint: 'viewerFullReference',
        targets: [{ format: 'rgba32float' }, { format: 'r32float' }, { format: 'r32float' }],
      },
      primitive: { topology: 'triangle-list' },
    });
    let bytes = 0;
    const planes = [
      ['fullColor', 4, 4],
      ['fullFront', 1, 4],
      ['limit', 1, 4],
      ['cloudColor', 4, 4],
      ['cloudFront', 1, 4],
      ['cloudComplete', candidate.output.complete.format === 'rg8unorm' ? 2 : 1, 1],
      ['commonHdr', 4, 4],
      ['resolvedScene', 4, 4],
      ['surface', 2, 4],
      ['bayerColor', 4, 4, candidate.history.lowWidth, candidate.history.lowHeight],
      ['bayerFront', 1, 4, candidate.history.lowWidth, candidate.history.lowHeight],
    ].map(([name, channels, size, w = width, h = height]) => {
      const stride = Math.ceil((w * channels * size) / 256) * 256;
      const row = { name, channels, bytes: size, width: w, height: h, stride, offset: bytes };
      bytes += stride * h;
      return row;
    });
    const reader = d.createBuffer({
      label: 'Small real Viewer full-reference binary',
      size: bytes,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    objects.push(reader);
    let metadata;
    await capture({
      encode(encoder) {
        const pass = encoder.beginRenderPass({
          label: 'Test-only same-raster full cloud reference',
          colorAttachments: targets.map((target) => ({
            view: target.view,
            loadOp: 'clear',
            storeOp: 'store',
          })),
        });
        try {
          pass.setPipeline(pipeline);
          pass.setBindGroup(0, token._empty);
          pass.setBindGroup(1, record.clouds.pass._resources.normalNumbers.bindGroup);
          pass.setBindGroup(2, (legacy ? token._legacyImagesGroup : token._groups[0]).bindGroup);
          pass.setBindGroup(3, token._groups[1].bindGroup);
          pass.draw(3);
        } finally {
          pass.end();
        }
        const sceneHistory = record.temporal.geometry.history;
        const cloud = candidate.output;
        const sources = [
          targets[0],
          targets[1],
          targets[2],
          cloud.color,
          cloud.front,
          cloud.complete,
          hdr._target,
          hdr._reconstruction.outputs[sceneHistory.readIndex].color,
          sceneHistory.surface,
          candidate.history.current.color,
          candidate.history.current.front,
        ];
        planes.forEach((plane, index) =>
          encoder.copyTextureToBuffer(
            { texture: sources[index].texture },
            { buffer: reader, offset: plane.offset, bytesPerRow: plane.stride },
            [plane.width, plane.height]
          )
        );
        const raster = backend._frameInputs.view;
        const inverse = Array.from(raster.inverseProjection);
        const cloudInverse = Array.from(candidate._view._data.slice(0, 16));
        const projectionMaximum = Math.max(
          ...inverse.map((value, index) => Math.abs(Math.fround(value) - cloudInverse[index]))
        );
        metadata = {
          record: record.id,
          width,
          height,
          phase: candidate.history.phase,
          noiseSlice: cloudTemporalNoiseSlice(candidate.history.phase),
          samplingUniform: Array.from(token._samplingData),
          bayerSamplingUniform: Array.from(candidate._view._samplingData),
          jitter: Array.from(hdr._reconstruction.parameters.values.jitter),
          composition: Array.from(hdr._cloudComposition),
          inverseProjection: inverse,
          cloudInverseProjection: cloudInverse,
          projectionMaximum,
          surfaceLighting: record.lighting !== undefined,
          sceneFlags: record.temporal.state.flags,
          cloudConfiguration: record.cloudConfiguration,
          layout: { width, height, byteLength: bytes, planes },
          reference:
            'Actual cloudEvaluateLayerForRay with current repair groups and cloudBayer.offsetSlice.z; diagnostic after ordinary Viewer effects before its original submit',
        };
        if (projectionMaximum !== 0)
          throw new Error('Cloud projection does not match the real jittered raster');
        if (
          token._samplingData[2] !== metadata.noiseSlice ||
          candidate._view._samplingData[2] !== metadata.noiseSlice
        )
          throw new Error('Full reference STBN phase is not the current candidate phase');
      },
    });
    await reader.mapAsync(GPUMapMode.READ);
    try {
      return { metadata, data: reader.getMappedRange().slice(0) };
    } finally {
      reader.unmap();
    }
  } finally {
    for (const object of objects) object.destroy();
  }
}
