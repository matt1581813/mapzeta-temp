import { cloudRadianceCode } from '../../../../src/render/features/volume/clouds/CloudShaderSource.ts';
import intersections from '../../../../src/render/features/volume/clouds/shaders/cloudRayIntersections.wgsl';
import geometry from '../../../../src/render/features/volume/clouds/shaders/cloudSceneGeometry.wgsl';
import depth from '../../../../src/render/gpu/shaderLibrary/sceneDepthReconstruction.wgsl';
import viewCode from '../../../../src/render/features/volume/clouds/shaders/cloudView.wgsl';
import bayer from '../../../../src/render/features/volume/clouds/shaders/cloudBayerView.wgsl';
import repair from '../../../../src/render/features/volume/clouds/shaders/cloudTemporalRepair.wgsl';

const entry = `
@fragment fn noiseControl(@builtin(position) p:vec4f)->@location(0) vec4f {
 let pixel=vec2i(p.xy);let first=cloudViewNoiseCoordinate(pixel,0);
 var valid=true;var lower=0u;var upper=0u;
 for(var phase=0;phase<64;phase++){
  let coordinate=cloudViewNoiseCoordinate(pixel,phase);
  valid=valid&&all(coordinate.xy==first.xy)&&all(coordinate.xy>=vec2i(0))&&all(coordinate.xy<vec2i(128));
  valid=valid&&coordinate.z==((first.z+phase)&63);
  if(coordinate.z<32){lower=lower|(1u<<u32(coordinate.z));}
  else {upper=upper|(1u<<u32(coordinate.z-32));}
 }
 valid=valid&&lower==0xffffffffu&&upper==0xffffffffu&&all(cloudViewNoiseCoordinate(pixel,64)==first);
 return vec4f(cloudGetSTBN(pixel,0),cloudGetViewSTBN(pixel,0),select(0.0,1.0,valid),1.0);
}`;

/** Execute the actual sampler functions and retain their raw paired bytes, outside performance windows. */
export async function runNoiseSamplingControls(backend, runtime, capture) {
  const device = backend.device;
  const scene = runtime._environment._current.clouds.pass;
  const token = runtime._environment._current.hdr._cloudTemporal._repair;
  const objects = [];
  try {
    const texture = device.createTexture({
      label: 'Actual legacy/decorrelated noise and64-phase invariants',
      size: [256, 256],
      format: 'rgba8unorm',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
    });
    objects.push(texture);
    const view = texture.createView();
    const reader = device.createBuffer({
      label: 'Bounded256KiB noise-control readback',
      size: 256 * 256 * 4,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    objects.push(reader);
    const module = device.createShaderModule({
      label: 'Production STBN sampler functions with diagnostic entry',
      code: [cloudRadianceCode, intersections, geometry, depth, viewCode, bayer, repair, entry].join('\n'),
    });
    const layout = device.createPipelineLayout({
      bindGroupLayouts: [0, 1, 2, 3].map((index) => token._pipeline.pipeline.getBindGroupLayout(index)),
    });
    const pipeline = await device.createRenderPipelineAsync({
      layout,
      vertex: { module, entryPoint: 'cloudVertexMain' },
      fragment: { module, entryPoint: 'noiseControl', targets: [{ format: 'rgba8unorm' }] },
      primitive: { topology: 'triangle-list' },
    });
    await capture({
      encode(encoder) {
        const pass = encoder.beginRenderPass({
          label: 'Actual tiled noise properties',
          colorAttachments: [{ view, loadOp: 'clear', storeOp: 'store' }],
        });
        try {
          pass.setPipeline(pipeline);
          pass.setBindGroup(0, token._empty);
          pass.setBindGroup(1, scene._resources.normalNumbers.bindGroup);
          pass.setBindGroup(2, token._groups[0].bindGroup);
          pass.setBindGroup(3, token._groups[1].bindGroup);
          pass.draw(3);
        } finally {
          pass.end();
        }
        encoder.copyTextureToBuffer({ texture }, { buffer: reader, bytesPerRow: 1024 }, [256, 256]);
      },
    });
    await reader.mapAsync(GPUMapMode.READ);
    try {
      const bytes = new Uint8Array(reader.getMappedRange());
      let badCyclePixels = 0;
      let firstTileDifferences = 0;
      for (let y = 0; y < 256; y++) {
        for (let x = 0; x < 256; x++) {
          const index = (y * 256 + x) * 4;
          if (bytes[index + 2] !== 255) badCyclePixels++;
          if (x < 128 && y < 128 && bytes[index] !== bytes[index + 1]) firstTileDifferences++;
        }
      }
      if (badCyclePixels || firstTileDifferences) {
        throw new Error(
          'Actual noise-cycle/first-tile control failed: ' +
            JSON.stringify({ badCyclePixels, firstTileDifferences })
        );
      }
      let binary = '';
      for (let offset = 0; offset < bytes.length; offset += 8192) {
        binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
      }
      return {
        status: 'passed',
        width: 256,
        height: 256,
        format: 'rgba8unorm',
        channels: 'R legacy STBN, G decorrelated view STBN, B actual64-phase/range invariant, A one',
        badCyclePixels,
        firstTileDifferences,
        rgba8Base64: btoa(binary),
      };
    } finally {
      reader.unmap();
    }
  } finally {
    for (const object of objects) object.destroy();
  }
}
