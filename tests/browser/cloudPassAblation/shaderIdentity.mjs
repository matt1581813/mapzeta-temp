import {cloudRadianceCode} from '../../../src/render/features/volume/clouds/CloudShaderSource.ts';
import intersections from '../../../src/render/features/volume/clouds/shaders/cloudRayIntersections.wgsl';
import geometry from '../../../src/render/features/volume/clouds/shaders/cloudSceneGeometry.wgsl';
import depth from '../../../src/render/gpu/shaderLibrary/sceneDepthReconstruction.wgsl';
import view from '../../../src/render/features/volume/clouds/shaders/cloudView.wgsl';
import shadow from '../../../src/render/features/volume/clouds/shaders/cloudShadowCompute.wgsl';

// Match the real CloudViewPass/CloudShadowPass composition; native creation hashes must equal these bytes.
export const viewCode=[cloudRadianceCode,intersections,geometry,depth,view].join('\n');
export const shadowCode=[cloudRadianceCode,intersections,geometry,shadow].join('\n');
