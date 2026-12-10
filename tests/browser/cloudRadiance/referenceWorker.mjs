import {Data3DTexture,Texture,RGBAFormat,RedFormat,FloatType,NoColorSpace,RepeatWrapping,LinearFilter,LinearMipmapLinearFilter,NearestFilter,Vector2,Vector3,Matrix4} from 'three';
import {WebGPURenderer,StorageBufferAttribute} from 'three/webgpu';
import {Fn,storage,instanceIndex,vec2,vec3,vec4,mat4,int,float,texture,texture3D,uniform} from 'three/tsl';
import {CloudLayers} from '../../../artifacts/migration/cloudForkReference/reference/packages/clouds/src/CloudLayers.ts';
import {createCloudParameterUniforms,createCloudLayerUniforms,updateCloudLayerUniforms,createCloudShadowUniforms} from '../../../artifacts/migration/cloudForkReference/reference/packages/clouds/src/webgpu/uniforms.ts';
import {originalOperations,originalShadow,phaseFunction,readShadowOpticalDepth,sampleShadowOpticalDepthPCF,getFadedCascadeIndex} from './referenceKernel.mjs';
import {preparePhysicalSignals} from './physicalSignals.mjs';
import {loadPayload} from '../cloudWgslFoundation/loadPayload.mjs';
import {batches,rays,observer,phaseCases,bsmDiagnostics} from '../../fixtures/cloudRadiance/scenarios.mjs';
import {atlas,atlasInputs,packBSM,packRays,pcfInputs,packPCF,packPhases} from '../../fixtures/cloudRadiance/inputs.mjs';

async function run(){
 const payload=await loadPayload(),response=await fetch('/dist/assets/physicalLuts.json');if(!response.ok)throw new Error('Missing accepted physical LUT pixels.');const lut=await response.json();
 const renderer=new WebGPURenderer({canvas:new OffscreenCanvas(8,8)}),shaders=[],errors=[],owned=[];await renderer.init();const device=renderer.backend.device,create=device.createShaderModule.bind(device);device.createShaderModule=descriptor=>{shaders.push(descriptor.code);return create(descriptor);};device.addEventListener('uncapturederror',e=>errors.push(e.error.message));
 const oldBuilder=renderer.backend.createNodeBuilder;renderer.backend.createNodeBuilder=function(...args){const builder=oldBuilder.apply(this,args),frag=builder.getFragCoord;builder.getFragCoord=function(){return this.shaderStage==='compute'?'vec2<f32>('+this.getBuiltin('global_invocation_id','globalId','vec3<u32>','attribute')+'.xy)':frag.call(this);};return builder;};
 const physical=preparePhysicalSignals(lut);
 function volume(bytes,w,h,d){const value=new Data3DTexture(bytes,w,h,d);value.format=RedFormat;value.colorSpace=NoColorSpace;value.wrapS=value.wrapT=value.wrapR=RepeatWrapping;value.minFilter=value.magFilter=LinearFilter;value.needsUpdate=true;owned.push(value);return texture3D(value);}
 function image(bitmap){const value=new Texture(bitmap);value.flipY=false;value.colorSpace=NoColorSpace;value.wrapS=value.wrapT=RepeatWrapping;value.minFilter=LinearMipmapLinearFilter;value.magFilter=LinearFilter;value.generateMipmaps=true;value.needsUpdate=true;owned.push(value);return texture(value);}
 const textures={localWeatherTexture:image(payload.weather),turbulenceTexture:image(payload.turbulence),shapeTexture:volume(payload.shape,128,128,128),shapeDetailTexture:volume(payload.detail,32,32,32)},layers=CloudLayers.DEFAULT.clone(),lu=createCloudLayerUniforms(),p=createCloudParameterUniforms({localWeatherRepeat:new Vector2(100,100),localWeatherOffset:new Vector2(),shapeRepeat:new Vector3(.0003,.0003,.0003),shapeOffset:new Vector3(),shapeDetailRepeat:new Vector3(.006,.006,.006),shapeDetailOffset:new Vector3(),turbulenceRepeat:new Vector2(20,20)}),direction=uniform(new Vector3(1,0,0)),su=createCloudShadowUniforms();
 su.shadowTexelSize.value.set(1/atlas.width,1/atlas.height);su.shadowFar.value=atlas.far;for(let i=0;i<4;i++)su.shadowIntervals.array[i].set(...[[0,.2],[.2,.5],[.5,1],[0,0]][i]);
 const ecefToWorld=uniform(new Matrix4().makeTranslation(...atlas.anchor.map(v=>-v))),viewMatrix=uniform(new Matrix4().set(0,1,0,0,0,0,1,0,-1,0,0,-(atlas.anchor[0]-observer[0]),0,0,0,1)),dependencies={bottomRadius:float(6360000),sunDirectionECEF:direction,shadowTopHeight:lu.shadowTopHeight,matrixECEFToWorld:ecefToWorld,altitudeCorrectionECEF:vec3(0),viewMatrix,cameraNear:float(atlas.near),temporalJitter:vec2(0),resolution:vec2(8,8)};
 async function compute(values,rows,body){const count=values.length/16,qa=new StorageBufferAttribute(values,4),query=storage(qa,'vec4',count*4).toReadOnly(),oa=new StorageBufferAttribute(count*rows,4),out=storage(oa,'vec4',count*rows),kernel=Fn(()=>{const i=instanceIndex,b=i.mul(4);body(i,[query.element(b),query.element(b.add(1)),query.element(b.add(2)),query.element(b.add(3))],out);})().compute(count);try{await renderer.computeAsync(kernel);return Array.from(new Float32Array(await renderer.getArrayBufferAsync(oa)));}finally{kernel.dispose();}}
 const results=[];
 try{
  if(!renderer.backend.hasFeature('float32-filterable'))throw new Error('Original RGBA32 linear atlas comparison blocked: float32-filterable was not enabled.');
  for(const batch of batches){
   p.coverage.value=batch.coverage;layers[0].densityScale=layers[1].densityScale=batch.density;layers[2].densityScale=batch.density*.015;updateCloudLayerUniforms(lu,layers);const lights=[batch.sun,batch.moon],out={name:batch.name,lights:[],maps:[]};
   for(let lightIndex=0;lightIndex<2;lightIndex++){
    const light=lights[lightIndex];direction.value.set(...light.direction);physical.setLight(light);let shadow=null,atlasNode;
    const geometry=atlasInputs(light.direction);for(let i=0;i<3;i++)su.shadowMatrices.array[i].fromArray(geometry.matrices[i]);
    const unshadowed=originalOperations({parameters:p,layers:lu,textures,direction,options:batch.radiance,shadow:null});
    if(light.lux>0){
     const map=await compute(packBSM(geometry.values),1,(i,q,out)=>out.element(i).assign(unshadowed.bsm(q[0].xyz,q[2].xyz,q[2].w,q[0].w,q[1].w)));out.maps.push({lightIndex,values:map});
     const value=new Data3DTexture(new Float32Array(map),atlas.width,atlas.height,atlas.cascades);value.format=RGBAFormat;value.type=FloatType;value.colorSpace=NoColorSpace;value.minFilter=value.magFilter=LinearFilter;value.generateMipmaps=false;value.needsUpdate=true;owned.push(value);atlasNode=texture3D(value);shadow=originalShadow(atlasNode,su,dependencies);
    }
    const op=originalOperations({parameters:p,layers:lu,textures,direction,options:batch.radiance,shadow});
    const primary=await compute(packRays(),2,(i,q,out)=>{const r=op.primary(vec3(...observer),q[0].xyz,q[2].xyz,vec2(q[2].w,q[3].x),q[0].w,q[1].w).toConst(),base=i.mul(2);out.element(base).assign(r.get('color'));out.element(base.add(1)).assign(vec4(r.get('frontDepth'),0,0,0));});
    out.lights.push({lightIndex,values:primary});
    if(lightIndex===0){out.phase=await compute(packPhases(phaseCases),2,(i,q,out)=>out.element(i.mul(2)).assign(vec4(phaseFunction(q[0].x,q[0].y,op.phaseOptions),0,0,0)));}
    if(light.lux>0&&out.pcf===undefined){
     for(let i=0;i<4;i++)su.shadowMatrices.array[i].identity();const options={cascadeCount:3,shadowSampleCount:8},read=readShadowOpticalDepth(atlasNode,{...options,includeTail:true}),readNo=readShadowOpticalDepth(atlasNode,{...options,includeTail:false}),pcf=sampleShadowOpticalDepthPCF(atlasNode,su,dependencies,{...options,includeTail:true}),pcfNo=sampleShadowOpticalDepthPCF(atlasNode,su,dependencies,{...options,includeTail:false}),faded=getFadedCascadeIndex(su,options),queries=pcfInputs();
     out.pcf={lightIndex,values:await compute(packPCF(queries),2,(i,q,out)=>{const world=vec3(q[0].xy.mul(2).sub(1),0),layer=int(q[1].z),base=i.mul(2);out.element(base).assign(vec4(pcf(world,q[0].z,q[1].x,q[1].y,layer),pcfNo(world,q[0].z,q[1].x,q[1].y,layer),read(q[0].xy,q[0].z,q[1].x,layer),readNo(q[0].xy,q[0].z,q[1].x,layer)));out.element(base.add(1)).assign(vec4(float(faded(mat4(1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1),vec3(0,0,float(atlas.near).add(q[2].x.mul(atlas.far-atlas.near)).negate()),float(atlas.near),q[2].y)),0,0,0));})};
    }
    if(batch.name==='default'&&lightIndex===0)out.bsmDiagnostic=await compute(packBSM(bsmDiagnostics),1,(i,q,out)=>out.element(i).assign(op.bsm(q[0].xyz,q[2].xyz,q[2].w,q[0].w,q[1].w)));
   }
   results.push(out);
  }
  return {results,shaders,errors,float32Filterable:renderer.backend.hasFeature('float32-filterable'),adapter:{vendor:device.adapterInfo.vendor,architecture:device.adapterInfo.architecture},source:'Fixed original createMarchClouds/createMarchBSM/phaseFunction/structuredSampling/shadowSampling;physical signal import adapter only.'};
 }catch(error){const failure=new Error(error.stack??String(error),{cause:error});failure.evidence={results,shaders,errors,float32Filterable:renderer.backend.hasFeature('float32-filterable'),sourceError:{name:error.name,message:error.message,compilationReport:error.compilationReport}};throw failure;}finally{renderer.backend.createNodeBuilder=oldBuilder;physical.destroy();for(const item of owned)item.dispose();payload.weather.close();payload.turbulence.close();renderer.dispose();}
}
self.onmessage=async()=>{try{self.postMessage({result:await run()});}catch(error){self.postMessage({error:error.stack??String(error),evidence:error.evidence});}finally{self.close();}};
