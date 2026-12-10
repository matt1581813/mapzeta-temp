import {Data3DTexture,Texture,RedFormat,NoColorSpace,RepeatWrapping,LinearFilter,LinearMipmapLinearFilter,NearestFilter,Vector2,Vector3} from 'three';
import {WebGPURenderer,StorageBufferAttribute} from 'three/webgpu';
import {Fn,storage,instanceIndex,vec2,vec3,vec4,int,uint,float,texture,texture3D} from 'three/tsl';
import {sampleWeather,sampleMedia,getGlobeUv,getSTBN} from '../../../artifacts/migration/cloudForkReference/reference/packages/clouds/src/webgpu/common.ts';
import {rayIntersectsGround,raySpheresIntersections,getRayNearFar,getShadowRayNearFar,getHazeRayNearFar} from '../../../artifacts/migration/cloudForkReference/reference/packages/clouds/src/webgpu/rayIntersections.ts';
import {createMarchOpticalDepth} from '../../../artifacts/migration/cloudForkReference/reference/packages/clouds/src/webgpu/marchClouds.ts';
import {CloudLayers} from '../../../artifacts/migration/cloudForkReference/reference/packages/clouds/src/CloudLayers.ts';
import {createCloudLayerUniforms,updateCloudLayerUniforms,createCloudParameterUniforms} from '../../../artifacts/migration/cloudForkReference/reference/packages/clouds/src/webgpu/uniforms.ts';
import {createScenarios,createBatches} from '../../fixtures/cloudWgslFoundation/scenarios.mjs';
import {loadPayload} from './loadPayload.mjs';

/** Run actual fixed TSL functions;only compute frag-coordinate adaptation is test supplied.
 * @returns {Promise<object>} Actual reference outputs and generated WGSL sources.
 * @throws {Error} Real native/decode failure.
 */
async function run(){
 const payload=await loadPayload(),renderer=new WebGPURenderer({canvas:new OffscreenCanvas(8,8)}),shaders=[],errors=[];
 await renderer.init();const device=renderer.backend.device,create=device.createShaderModule.bind(device);
 device.createShaderModule=descriptor=>{shaders.push(descriptor.code);return create(descriptor);};device.addEventListener('uncapturederror',event=>errors.push(event.error.message));
 const originalBuilder=renderer.backend.createNodeBuilder;
 // getSTBN's only stage-specific input is screenCoordinate. Map that builtin to
 // compute query index/row0;the original modulo/load function remains unchanged.
 renderer.backend.createNodeBuilder=function(...args){const builder=originalBuilder.apply(this,args),originalFrag=builder.getFragCoord;builder.getFragCoord=function(){if(this.shaderStage==='compute')return 'vec2<f32>('+this.getBuiltin('global_invocation_id','globalId','vec3<u32>','attribute')+'.xy)';return originalFrag.call(this);};return builder;};
 const owned=[];
 /** Preserve the exact default 3D Red/unsigned-byte/repeat sampler state. */
 function volume(bytes,w,h,d,nearest=false){const value=new Data3DTexture(bytes,w,h,d);value.format=RedFormat;value.colorSpace=NoColorSpace;value.minFilter=value.magFilter=nearest?NearestFilter:LinearFilter;value.wrapS=value.wrapT=value.wrapR=RepeatWrapping;value.needsUpdate=true;owned.push(value);return texture3D(value);}
 /** Prepared ImageBitmap already has the TextureLoader-equivalent flipY;no second flip. */
 function image(bitmap){const value=new Texture(bitmap);value.flipY=false;value.colorSpace=NoColorSpace;value.minFilter=LinearMipmapLinearFilter;value.magFilter=LinearFilter;value.wrapS=value.wrapT=RepeatWrapping;value.generateMipmaps=true;value.needsUpdate=true;owned.push(value);return texture(value);}
 const textures={localWeatherTexture:image(payload.weather),shapeTexture:volume(payload.shape,128,128,128),shapeDetailTexture:volume(payload.detail,32,32,32),turbulenceTexture:image(payload.turbulence)},stbn=volume(payload.stbn,128,128,64,true);
 const layers=CloudLayers.DEFAULT.clone(),lu=createCloudLayerUniforms();updateCloudLayerUniforms(lu,layers);
 const p=createCloudParameterUniforms({localWeatherRepeat:new Vector2(100,100),localWeatherOffset:new Vector2(),shapeRepeat:new Vector3(.0003,.0003,.0003),shapeOffset:new Vector3(),shapeDetailRepeat:new Vector3(.006,.006,.006),shapeDetailOffset:new Vector3(),turbulenceRepeat:new Vector2(20,20)});
 const input=createScenarios(),attribute=new StorageBufferAttribute(new Float32Array(input.values),4),query=storage(attribute,'vec4',input.count*10).toReadOnly(),results=[];
 try{
  for(const options of createBatches()){
   p.coverage.value=options.coverage;const weather=sampleWeather(p,lu,textures,options),media=sampleMedia(p,lu,textures,options),optical=createMarchOpticalDepth({bottomRadius:float(6360000),minSecondaryStepSize:float(100),secondaryStepScale:float(2),sampleWeather:weather,sampleMedia:media});
   const outAttribute=new StorageBufferAttribute(input.count*13,4),output=storage(outAttribute,'vec4',input.count*13);
   const kernel=Fn(()=>{
    const i=instanceIndex,base=i.mul(10),a=query.element(base),b=query.element(base.add(1)),c=query.element(base.add(2)),r=query.element(base.add(3)),e=query.element(base.add(4)),f=query.element(base.add(5));
    const uv=getGlobeUv(a.xyz).toConst(),sampleUv=i.lessThan(uint(160)).select(c.xy,uv).toConst(),height=a.xyz.length().sub(6360000),w=weather(sampleUv,height,a.w).toConst(),m=media(w,a.xyz,sampleUv,a.w,b.w).toConst(),ground=rayIntersectsGround(a.xyz,b.xyz,r.x),hits=raySpheresIntersections(a.xyz,b.xyz,r),near=getRayNearFar(ground,hits.first,hits.second,e.x,e.y,e.z,e.w,float(200000)),od=optical(a.xyz,b.xyz,int(c.w),a.w,b.w).toConst(),s=i.mul(13);
    output.element(s).assign(vec4(textures.shapeTexture.sample(f.xyz).r,textures.shapeDetailTexture.sample(f.xyz).r,getSTBN(stbn,int(c.z)),0));
    output.element(s.add(1)).assign(textures.turbulenceTexture.sample(c.xy).level(f.w));
    output.element(s.add(2)).assign(w.get('heightFraction'));output.element(s.add(3)).assign(w.get('density'));output.element(s.add(4)).assign(m.get('weight'));output.element(s.add(5)).assign(vec4(m.get('scattering'),m.get('extinction'),0,0));
    output.element(s.add(6)).assign(vec4(uv,near));output.element(s.add(7)).assign(hits.first);output.element(s.add(8)).assign(hits.second);output.element(s.add(9)).assign(vec4(od.get('opticalDepth'),od.get('rayDistance'),0,0));
    output.element(s.add(10)).assign(vec4(query.element(base.add(6)).xyz.sub(query.element(base.add(8)).xyz).add(query.element(base.add(7)).xyz.sub(query.element(base.add(9)).xyz)),0));
    output.element(s.add(11)).assign(textures.localWeatherTexture.sample(c.xy).level(f.w));
    output.element(s.add(12)).assign(vec4(getShadowRayNearFar(ground,hits.first,hits.second,e.x,e.y,float(2200),float(200000)),getHazeRayNearFar(ground,hits.first,hits.second,e.x,e.y,e.w)));
   })().compute(input.count);
   await renderer.computeAsync(kernel);const bytes=await renderer.getArrayBufferAsync(outAttribute);results.push({options,values:Array.from(new Float32Array(bytes))});kernel.dispose();
  }
  return {results,shaders,errors,adapter:{vendor:device.adapterInfo.vendor,architecture:device.adapterInfo.architecture,description:device.adapterInfo.description},source:'fixed actual common.ts/rayIntersections.ts/createMarchOpticalDepth TSL',adaptation:'getFragCoord compute builtin→query index.xy only;no algorithm copy'};
 }finally{renderer.backend.createNodeBuilder=originalBuilder;for(const item of owned)item.dispose();payload.weather.close();payload.turbulence.close();renderer.dispose();}
}
self.onmessage=async()=>{try{self.postMessage({result:await run()});}catch(error){self.postMessage({error:error.stack??String(error)});}finally{self.close();}};
