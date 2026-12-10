import { Cartesian3 } from '@cesium/core';
import { PostProcessColorPass } from '../../../../src/render/features/postProcess/PostProcessColorPass.ts';
import { cloudRadianceCode } from '../../../../src/render/features/volume/clouds/CloudShaderSource.ts';
import intersections from '../../../../src/render/features/volume/clouds/shaders/cloudRayIntersections.wgsl';
import geometry from '../../../../src/render/features/volume/clouds/shaders/cloudSceneGeometry.wgsl';
import depth from '../../../../src/render/gpu/shaderLibrary/sceneDepthReconstruction.wgsl';
import viewCode from '../../../../src/render/features/volume/clouds/shaders/cloudView.wgsl';
import bayer from '../../../../src/render/features/volume/clouds/shaders/cloudBayerView.wgsl';
import repair from '../../../../src/render/features/volume/clouds/shaders/cloudTemporalRepair.wgsl';

const referenceEntry = `struct SequenceFullReference {@location(0) color:vec4f,@location(1) front:f32,@location(2) limit:f32}
@fragment fn sequenceFullReference(@builtin(position) p:vec4f)->SequenceFullReference {
 let ray=cloudSceneRay(p.xy);let signal=cloudEvaluateLayerForRay(ray,p.xy,i32(cloudBayer.offsetSlice.z));
 return SequenceFullReference(signal.color,signal.front,ray.truncatedLimit);
}`;

/** Capture actual production/full-kernel ROI sequences, using the original FramePipeline driver supplied by the test probe. */
export async function captureCloudSequence(b, runtime, capture, options) {
  const record = runtime._environment._current;
  const cloud = record.hdr._cloudTemporal;
  const width = record.source.width,
    height = record.source.height;
  const roi = options.roi;
  const count = options.frames;
  const fullExtent = width === 2560 && height === 1440;
  if (
    (!fullExtent && (width > 192 || height > 128)) ||
    (fullExtent && (count !== 96 || roi.width !== 64 || roi.height !== 32)) ||
    !Number.isInteger(count) ||
    count < 1 ||
    count > 128 ||
    ![roi.x, roi.y, roi.width, roi.height].every(Number.isInteger) ||
    roi.x < 0 ||
    roi.y < 0 ||
    roi.width < 1 ||
    roi.height < 1 ||
    roi.x + roi.width > width ||
    roi.y + roi.height > height
  )
    throw new Error('Bounded sequence extent/ROI/frame contract violated');
  const drawingBuffer = [b._canvas.width, b._canvas.height];
  if (drawingBuffer[0] !== width || drawingBuffer[1] !== height) {
    throw new Error('Actual native drawing buffer differs from admitted sequence extent');
  }
  const d = b.device,
    objects = [],
    targets = [],
    diagnostics = [];
  const hasStatistics = cloud.output.moments !== undefined;
  try {
    for (const format of ['rgba32float', 'r32float', 'r32float']) {
      const texture = d.createTexture({
        label: 'Actual full-kernel sequence',
        size: [width, height],
        format,
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
      });
      objects.push(texture);
      targets.push({ texture, view: texture.createView() });
    }
    const token = cloud._repair;
    const module = d.createShaderModule({
      label: 'Actual full kernel for bounded sequence',
      code: [cloudRadianceCode, intersections, geometry, depth, viewCode, bayer, repair, referenceEntry].join(
        '\n'
      ),
    });
    const layout = d.createPipelineLayout({
      bindGroupLayouts: [0, 1, 2, 3].map((index) => token._pipeline.pipeline.getBindGroupLayout(index)),
    });
    const pipeline = await d.createRenderPipelineAsync({
      layout,
      vertex: { module, entryPoint: 'cloudVertexMain' },
      fragment: {
        module,
        entryPoint: 'sequenceFullReference',
        targets: [{ format: 'rgba32float' }, { format: 'r32float' }, { format: 'r32float' }],
      },
      primitive: { topology: 'triangle-list' },
    });
    let diagnosticTarget;
    if (hasStatistics) {
      const texture = d.createTexture({
        label: 'Actual resolve route/support/confidence',
        size: [width, height],
        format: 'rgba32float',
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
      });
      objects.push(texture);
      diagnosticTarget = { texture, view: texture.createView() };
      for (const role of cloud._roles) {
        const original = '@fragment fn displayFragmentMain(@builtin(position) p:vec4f)->CloudResolveOutput {';
        if (role._options.code.split(original).length !== 2)
          throw new Error('Sequence diagnostic production entry drift');
        const pass = new PostProcessColorPass(b, {
          ...role._options,
          shaderId: 'cloud-denoising/sequence-diagnostic',
          code:
            sequenceRejectionDiagnostic(role._options.code).replace(
              original,
              'fn unusedProductionResolve(p:vec4f)->CloudResolveOutput {'
            ) +
            '\n@fragment fn displayFragmentMain(@builtin(position) p:vec4f)->@location(0) vec4f {let r=resolveCloudSignal(p);return vec4f(f32(r.route),r.support,r.historyCount,r.oldWeight);}',
          secondaryColorFormat: undefined,
          tertiaryColorFormat: undefined,
          fourthColorFormat: undefined,
        });
        diagnostics.push(pass);
        await pass.prepare();
      }
    }
    let frameStride = 0;
    const formats = [
      ['fullColor', 4, 4, 'f32'],
      ['fullFront', 1, 4, 'f32'],
      ['limit', 1, 4, 'f32'],
      ['cloudColor', 4, 4, 'f32'],
      ['cloudFront', 1, 4, 'f32'],
      ['cloudComplete', hasStatistics ? 2 : 1, 1, 'u8'],
      ['surface', 2, 4, 'f32'],
    ];
    if (hasStatistics) formats.push(['cloudMoments', 2, 4, 'f32'], ['diagnostic', 4, 4, 'f32']);
    const planes = formats.map(([name, channels, bytes, type]) => {
      const stride = Math.ceil((roi.width * channels * bytes) / 256) * 256;
      const plane = { name, channels, bytes, type, stride, offset: frameStride };
      frameStride += stride * roi.height;
      return plane;
    });
    const readbackBytes = count * frameStride;
    if (readbackBytes > (fullExtent ? 16 : 64) * 1024 * 1024) {
      throw new Error('Sequence ROI readback exceeds its admitted byte budget');
    }
    const reader = d.createBuffer({
      label: 'Finite cloud sequence ROI binary',
      size: readbackBytes,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    objects.push(reader);
    const frames = [];
    const camera = runtime._scene.camera;
    const origin = Cartesian3.clone(camera.positionWC);
    const destination = Cartesian3.clone(origin);
    const pose = {
      destination,
      orientation: {
        direction: Cartesian3.clone(camera.directionWC),
        up: Cartesian3.clone(camera.upWC),
      },
    };
    const initialDirection = Cartesian3.clone(pose.orientation.direction);
    const initialRight = Cartesian3.normalize(Cartesian3.cross(initialDirection, pose.orientation.up,
      new Cartesian3()), new Cartesian3());
    const translation = options.motion?.translationMetersPerFrame ?? [0, 0, options.motion?.speedMetersPerFrame ?? 0];
    runtime._environment.resetAntiAliasingHistory();
    // Only the diagnostic's initial sequence state is fixed; production phase/offset algorithms are unchanged.
    cloud.history._phase = 0;
    for (let index = 0; index < count; index++) {
      if (options.motion) {
        const steps = Math.max(
          0,
          Math.min(index - options.motion.startFrame, options.motion.stopFrame - options.motion.startFrame)
        );
        destination.x = origin.x + steps * translation[0];
        destination.y = origin.y + steps * translation[1];
        destination.z = origin.z + steps * translation[2];
        const yaw = steps * (options.motion.yawRadiansPerFrame ?? 0);
        const direction = pose.orientation.direction;
        const cosine = Math.cos(yaw), sine = Math.sin(yaw);
        direction.x = initialDirection.x * cosine + initialRight.x * sine;
        direction.y = initialDirection.y * cosine + initialRight.y * sine;
        direction.z = initialDirection.z * cosine + initialRight.z * sine;
        camera.setView(pose);
      }
      let frame;
      await capture({
        encode(encoder) {
          const pass = encoder.beginRenderPass({
            label: 'Bounded same-raster full kernel',
            colorAttachments: targets.map((target) => ({
              view: target.view,
              loadOp: 'clear',
              storeOp: 'store',
            })),
          });
          try {
            // Keep the full viewport so builtin position stays on the exact
            // production raster; scissor limits only this test reference draw.
            pass.setScissorRect(roi.x, roi.y, roi.width, roi.height);
            pass.setPipeline(pipeline);
            pass.setBindGroup(0, token._empty);
            pass.setBindGroup(1, record.clouds.pass._resources.normalNumbers.bindGroup);
            pass.setBindGroup(2, token._groups[0].bindGroup);
            pass.setBindGroup(3, token._groups[1].bindGroup);
            pass.draw(3);
          } finally {
            pass.end();
          }
          if (hasStatistics) {
            // Only this independent diagnostic pass receives the scoped native
            // encoder adapter. Production has already used the original encoder.
            const diagnosticEncoder = {
              beginRenderPass(descriptor) {
                const pass = encoder.beginRenderPass(descriptor);
                pass.setScissorRect(roi.x, roi.y, roi.width, roi.height);
                return pass;
              },
            };
            diagnostics[cloud.history.readIndex].encodePrepared(diagnosticEncoder, diagnosticTarget.view, true);
          }
          const output = cloud.output;
          const sources = [
            targets[0],
            targets[1],
            targets[2],
            output.color,
            output.front,
            output.complete,
            record.temporal.geometry.history.surface,
          ];
          if (hasStatistics) sources.push(output.moments, diagnosticTarget);
          const nativeDrawingBuffer = [b._canvas.width, b._canvas.height];
          const nativePresentation = [b._presentationTexture.width, b._presentationTexture.height];
          const signalExtents = sources.map(target => [target.texture.width, target.texture.height]);
          if (index === 0 && [nativeDrawingBuffer, nativePresentation, ...signalExtents].some(
            extent => extent[0] !== width || extent[1] !== height)) {
            throw new Error('Native sequence attachments do not share the admitted full raster');
          }
          for (let plane = 0; plane < planes.length; plane++)
            encoder.copyTextureToBuffer(
              { texture: sources[plane].texture, origin: { x: roi.x, y: roi.y } },
              {
                buffer: reader,
                offset: index * frameStride + planes[plane].offset,
                bytesPerRow: planes[plane].stride,
              },
              [roi.width, roi.height]
            );
          const inverse = b._frameInputs.view.inverseProjection;
          const projectionMaximum = Math.max(
            ...Array.from(cloud._view._data.slice(0, 16), (value, lane) =>
              Math.abs(value - Math.fround(inverse[lane]))
            )
          );
          if (
            projectionMaximum !== 0 ||
            token._samplingData[2] !== cloud._view._samplingData[2]
          )
            throw new Error('Actual sequence raster/noise phase mismatch');
          frame = {
            index,
            nativeDrawingBuffer, nativePresentation, signalExtents,
            phase: cloud.history.phase,
            phaseMeaning:
              'Accepted cloud sequence cursor before settlement; actual Bayer XY and noise slice are recorded in sampling',
            jitter: Array.from(record.temporal.geometry.jitter.uv),
            jitterIndex: record.temporal.geometry.jitter.index,
            camera: [camera.positionWC.x, camera.positionWC.y, camera.positionWC.z],
            direction: [camera.directionWC.x, camera.directionWC.y, camera.directionWC.z],
            up: [camera.upWC.x, camera.upWC.y, camera.upWC.z],
            cloudRead: cloud.history.readIndex,
            projectionMaximum,
            sampling: Array.from(token._samplingData),
          };
        },
      });
      frame.acceptedSerial = b.frameSubmissionSerial;
      frames.push(frame);
    }
    await reader.mapAsync(GPUMapMode.READ);
    try {
      return {
        metadata: {
          width,
          height,
          roi,
          frameStride,
          frameStrideUnit: 'bytes',
          readbackBytes,
          nativeDrawingBuffer: drawingBuffer,
          testDrawScissor: roi,
          productionScissor: 'Unchanged; only the independent reference and diagnostic use ROI scissor',
          planes,
          frames,
          hasStatistics,
          motion: options.motion,
          driver:
            'Controlled accepted original FramePipeline/Backend submissions, not an FPS/rAF measurement',
          reference:
            'Actual full cloud kernel, matching current raster and noise phase. Mean reference must group identical poses/jitter phases; samples are not claimed independent.',
        },
        data: reader.getMappedRange().slice(0),
      };
    } finally {
      reader.unmap();
    }
  } finally {
    for (const pass of diagnostics) pass.destroy();
    for (const object of objects) object.destroy();
  }
}

const rejectionDiagnosticEdits = [
  [
    "return CloudResolveHistorySample(vec4f(0),vec2f(0),0,0,false,6u,-1.0);",
    "return CloudResolveHistorySample(vec4f(0),vec2f(0),w,f32(10*(y*2+x))+select(1.0,2.0,tapColor.a!=0.0),false,6u,metadata.g*(255.0/31.0));"
  ],
  [
    "return CloudResolveHistorySample(vec4f(0),vec2f(0),0,0,false,6u,-1.0);",
    "return CloudResolveHistorySample(vec4f(0),vec2f(0),w,f32(10*(y*2+x))+select(select(5.0,4.0,!expected.valid),3.0,!projected.valid),false,6u,metadata.g*(255.0/31.0));"
  ],
  [
    "if(!history.valid){return resolveEvaluation(resolveOutput(current.color,current.front,true,currentCount,0),history.reason,0,0,0);}",
    "if(!history.valid){return resolveEvaluation(resolveOutput(current.color,current.front,true,currentCount,0),history.reason,history.support,history.count,max(history.front,0.0));}"
  ]
];

// Apply only while preparing the separate diagnostic pass; production roles
// retain the selected source, attachments, and output calculations.
function sequenceRejectionDiagnostic(code) {
  for (const [before, after] of rejectionDiagnosticEdits) {
    if (!code.includes(before)) throw new Error('R3 first-failing-tap diagnostic anchor drift');
    code = code.replace(before, after);
  }
  return code;
}
