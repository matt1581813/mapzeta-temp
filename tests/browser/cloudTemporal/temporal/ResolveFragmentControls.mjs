import {CloudTemporalResolve} from '../../../../src/render/features/temporalReconstruction/clouds/CloudTemporalResolve.ts';
import {TemporalSurface} from './TemporalSurface.mjs';
import {assertFragmentControl} from './fixtureAssertions.mjs';

export const fragmentControlCases=Object.freeze([
 {name:'invalid-history-rejected',invalidate:true,acceptHistory:false},
 {name:'above-earth-complete-history-accepted',acceptHistory:true},
 {name:'earth-disocclusion-incomplete-history-rejected',complete:0,acceptHistory:false},
 {name:'front-discontinuity-rejected',front:2000,acceptHistory:false},
 {name:'previous-uv-outside-rejected',outside:true,acceptHistory:false},
 {name:'fresh-bypasses-valid-different-history',acceptHistory:true}
]);

const seedCode=`struct Seed {mode:f32,color:f32,front:f32,complete:f32}
@group(0) @binding(0) var<uniform> seed:Seed;
@vertex fn vertex(@builtin(vertex_index) i:u32)->@builtin(position) vec4f {let p=array<vec2f,3>(vec2f(-1,-1),vec2f(3,-1),vec2f(-1,3));return vec4f(p[i],0,1);}
struct Signal {@location(0) color:vec4f,@location(1) front:f32,@location(2) guide:f32}
@fragment fn fragment(@builtin(position) p:vec4f)->Signal {
 if(seed.mode<.5){let pixel=vec2u(p.xy);let value=select(1.0,3.0,((pixel.x+pixel.y)&1u)==1u);return Signal(vec4f(vec3f(value),.5),seed.front,-1.0);}
 return Signal(vec4f(vec3f(seed.color),.5),seed.front,seed.complete);
}`;

/** Seed only external current/history inputs, then draw the actual production resolve role/fragment unchanged. */
export class ResolveFragmentControls {
 /** @param {object} b Actual Backend. @param {object} scene Actual same-Backend CloudScenePass.
  * @returns {Promise<ResolveFragmentControls>} Complete native control owner. @throws {Error} Preparation failure with established ownership retired.
  */
 static async create(b,scene){const owner=new ResolveFragmentControls(b,scene);try{await owner._prepare();return owner;}catch(error){try{owner.destroy();}catch(cleanupError){error.evidence={...error.evidence,partialControlCleanup:cleanupError.stack??String(cleanupError)};}throw error;}}
 /** @param {object} b Native owner. @param {object} scene Production cloud parent. */
 constructor(b,scene){Object.assign(this,{b,scene});this.buffers=[];}
 /** @private Prepare two seed pipelines with a genuine shared explicit layout and matching buffers. */
 async _prepare(){
  const b=this.b;this.surface=await TemporalSurface.create(b,16,16);this.temporal=await CloudTemporalResolve.create(b,this.scene,this.surface);
  const module=b.createShaderModule({label:'Test-only external current/history seed',code:seedCode}),groupLayout=await b.createBindGroupLayout({entries:[{binding:0,visibility:GPUShaderStage.FRAGMENT,buffer:{type:'uniform',minBindingSize:16}}]}),layout=await b.createPipelineLayout({bindGroupLayouts:[groupLayout]});
  this.seedPipelines=[];for(const format of ['r32float','r8unorm'])this.seedPipelines.push(await b.createRenderPipelineAsync({layout,vertex:{module,entryPoint:'vertex'},fragment:{module,entryPoint:'fragment',targets:[{format:'rgba32float'},{format:'r32float'},{format}]},primitive:{topology:'triangle-list'}}));
  this.seedGroups=[];for(let i=0;i<2;i++){const buffer=b.createBufferResource({label:'Resolve control seed '+i,size:16,usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST});this.buffers.push(buffer);this.seedGroups.push(await b.createBindGroup({layout:groupLayout,entries:[{binding:0,resource:{buffer}}]}));}
  b.device.queue.writeBuffer(this.buffers[0],0,new Float32Array([0,1,1000,0]));this.seedData=new Float32Array([1,1.5,1000,1]);
  this.reader=b.device.createBuffer({label:'Full production resolve finite controls',size:20480,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
 }
 /** Encode real rasterized covered geometry, seed exact external signals, then execute production CloudResolveRole.
  * @param {GPUCommandEncoder} encoder Original Backend encoder. @param {object} view Actual raster Camera loan.
  * @param {object} light Actual admitted Scene light. @param {object} control Fixed control record.
  * @returns {void} No submit or replacement resolve algorithm.
  */
 encode(encoder,view,light,control){
  const b=this.b,t=this.temporal,h=t.history;if(control.invalidate)t.invalidate('test-invalid-history');
  this.scene.beginFrame(view,light);t.beginFrame(view);h.assertCanEncode();this.surface.encode(encoder);
  this.seedData[2]=control.front??1000;this.seedData[3]=control.complete??1;b.device.queue.writeBuffer(this.buffers[1],0,this.seedData);
  const current=h.current,prior=h.frames[h.readIndex],pairs=[[current.color.view,current.front.view,current.truncatedLimit.view],[prior.color.view,prior.front.view,prior.complete.view]];
  for(let i=0;i<2;i++){const pass=encoder.beginRenderPass({label:'Seed external cloud signal '+i,colorAttachments:pairs[i].map(view=>({view,loadOp:'clear',storeOp:'store'}))});try{pass.setPipeline(this.seedPipelines[i]);pass.setBindGroup(0,this.seedGroups[i]);pass.draw(3);}finally{pass.end();}}
  // This changes only a test-owned previous-camera input. Current raster/depth/Camera remain authoritative.
  if(control.outside)h.previousCamera.projection[8]+=4;
  t.parameters.update(this.scene.coordinates,this.scene.currentParameters);
  const offset=t.parameters.values.extentPhase;this.pending={name:control.name,acceptHistory:control.acceptHistory,targetPixel:[4+(offset[2]+1)%4,4+offset[3]],freshPixel:[4+offset[2],4+offset[3]],historyValid:h.valid,previousProjection:Array.from(t.parameters.values.previousProjection)};
  // Call the role created by production CloudTemporalResolve; this is its complete native render pipeline.
  t._roles[h.readIndex].encode(encoder,t.output);h.markEncoded();
  for(const [index,target] of [t.output.color,t.output.front,t.output.complete,this.surface.coverage,this.surface.depth].entries())encoder.copyTextureToBuffer({texture:target.texture,aspect:index===4?'depth-only':'all'},{buffer:this.reader,offset:index*4096,bytesPerRow:256},{width:16,height:16});
 }
 /** @returns {void} Settle the original Scene and history serials in the native transaction finally. */
 settle(){this.scene.endFrame();this.temporal.settle();}
 /** @returns {Promise<object>} Full fragment output with acceptance/rejection/fresh assertions. @throws {Error} Readback or numeric failure. */
 async read(){await this.reader.mapAsync(GPUMapMode.READ);try{const mapped=this.reader.getMappedRange(),result={...this.pending};for(const [name,pixel] of [['target',result.targetPixel],['fresh',result.freshPixel]]){const [x,y]=pixel;result[name]=Array.from(new Float32Array(mapped,y*256+x*16,4));result[name+'Front']=new Float32Array(mapped,4096+y*256+x*4,1)[0];result[name+'Complete']=new Uint8Array(mapped,8192+y*256+x,1)[0]/255;result[name+'Coverage']=new Float32Array(mapped,12288+y*256+x*16+12,1)[0];result[name+'Depth']=new Float32Array(mapped,16384+y*256+x*4,1)[0];}result.assertion=assertFragmentControl(result);return result;}finally{this.reader.unmap();}}
 /** @returns {void} Retire production consumer before its input owner and test-native buffers. */
 destroy(){this.temporal?.destroy();this.surface?.destroy();this.reader?.destroy();if(!this.b.destroyed)for(const buffer of this.buffers)this.b.releaseBufferResource(buffer);this.buffers.length=0;this.seedPipelines=undefined;this.seedGroups=undefined;}
}
