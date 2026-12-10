import {Fn,vec2} from 'three/tsl';
import WGSLNodeBuilder from 'three/src/renderers/webgpu/nodes/WGSLNodeBuilder.js';
import {varianceClippingUv} from '../../../../artifacts/migration/cloudForkReference/reference/packages/clouds/src/webgpu/varianceClipping.ts';

/** Generate reference WGSL by actually invoking the immutable original TSL variance function.
 * Texture sample nodes are supplied as explicit arguments, isolating original moment/AABB math from sampling.
 * @returns {string} Original-generated function and dependency WGSL; no device/renderer is initialized.
 * @throws {Error} Original TSL builder failures.
 */
export function varianceOracle(){
 const fn=Fn(([current,history,n0,n1,n2,n3,gamma])=>{
  const neighbors=[n0,n1,n2,n3];let index=0;
  // External sample boundary only: the original function chooses four axial samples.
  const input={sample(){const sample=neighbors[index++];return {level(){return sample;}};}};
  return varianceClippingUv(input,vec2(0),vec2(1),current,history,gamma);
 }).setLayout({name:'frozenVariance',type:'vec4',inputs:[{name:'current',type:'vec4'},{name:'history',type:'vec4'},{name:'n0',type:'vec4'},{name:'n1',type:'vec4'},{name:'n2',type:'vec4'},{name:'n3',type:'vec4'},{name:'gamma',type:'float'}]});
 const builder=new WGSLNodeBuilder(null,{backend:{isWebGPUBackend:true}});builder.shaderStage='compute';const compiled=builder.buildFunctionNode(fn.shaderNode);return builder.getCodes('compute')+'\n'+compiled.code;
}
