import {fixture,frozenCases} from '../../tests/fixtures/cloudPass/scenarios.mjs';
const dot=(a,b)=>a[0]*b[0]+a[1]*b[1]+a[2]*b[2];
const matvec=(m,v)=>[0,1,2,3].map(row=>m[row]*v[0]+m[row+4]*v[1]+m[row+8]*v[2]+m[row+12]*v[3]);
/** Float64 analytic sphere intersections;independent of the paired GPU solver. */
function roots(p,d,radius){const a=dot(d,d),b=dot(p,d),r=Math.hypot(...p),c=(r-radius)*(r+radius),D=b*b-a*c;if(D<=0)return;const q=Math.sqrt(D);return [(-b-q)/a,(-b+q)/a];}

/** Reconstruct expected geometry from actual Camera/raster depth,then check
 * physical composition,component controls and native ownership independently.
 */
export function compare(raw,limits){
 const failures=[],failureCounts={},stats={};let failureCount=0;
 const require=(ok,name,data)=>{if(!ok){failureCount++;failureCounts[name]=(failureCounts[name]??0)+1;if(failures.length<100)failures.push({name,data});}};
 const delta=(name,a,e,bound,where)=>{const group=stats[name]??={count:0,maximum:0,worst:null};group.count++;const error=Math.abs(a-e);if(group.worst===null||error>group.maximum){group.maximum=error;group.worst={a,e,signed:a-e,bound,where};}require(Number.isFinite(a)&&Number.isFinite(e)&&error<=bound,name,{a,e,error,bound,where});};
 const by=Object.fromEntries(raw.cases.map(c=>[c.name,c]));require(raw.errors.length===0,'unexpected WebGPU errors',raw.errors);require(raw.cases.length===frozenCases.length&&frozenCases.every(name=>by[name]),'frozen case matrix');
 for(const match of raw.physicalMatch)require(match.maximum===0,'accepted physical LUT identity',match);
 const B=raw.ellipsoidRadii.map(r=>fixture.radius/r);
 for(const c of raw.cases){const pixels=c.width*c.height;let samples=0,opacity=0;
  require(c.rays.length===pixels*36+4,'probe layout',c.name);require(JSON.stringify(c.rays.slice(-4))==='[0.125,1,1,1]','equal-high positive pair interval',c.rays.slice(-4));
  for(let pixel=0;pixel<pixels;pixel++){
   const q=pixel*36,o=pixel*4,alpha=c.rays[q+15],source=c.source.slice(o,o+4);samples+=c.rays[q+5];opacity+=alpha;
   for(let lane=0;lane<4;lane++)require(Number.isFinite(c.output[o+lane]),'finite actual color',{case:c.name,pixel,lane});
   for(let lane=0;lane<3;lane++){const physical=c.rays[q+12+lane]*c.rays[q+16+lane]+c.rays[q+20+lane]*alpha,expected=physical*c.rays[q+19]+source[lane]*(1-alpha);delta('physical HDR composite',c.output[o+lane],expected,limits.pixelAbsolute+limits.pixelRelative*Math.abs(expected),{case:c.name,pixel,lane});}
   delta('premultiplied alpha',c.output[o+3],alpha+source[3]*(1-alpha),1e-6,{case:c.name,pixel});
   const x=pixel%c.width+.5,y=Math.floor(pixel/c.width)+.5,clip=[x/c.width*2-1,1-y/c.height*2,1,1],inverse=c.camera.inverseProjection.map(Math.fround),nearH=matvec(inverse,clip),near=nearH.slice(0,3).map(v=>v/nearH[3]),ortho=c.camera.convention==='reverse-z-finite-orthographic',originEC=ortho?[near[0],near[1],0]:[0,0,0],length=Math.hypot(...near),directionEC=ortho?[0,0,-1]:near.map(v=>v/length),m=c.camera.viewMatrix;
   const rotate=v=>[m[0]*v[0]+m[1]*v[1]+m[2]*v[2],m[4]*v[0]+m[5]*v[1]+m[6]*v[2],m[8]*v[0]+m[9]*v[1]+m[10]*v[2]],offset=rotate(originEC),worldDirection=rotate(directionEC),scaled=worldDirection.map((v,i)=>v*B[i]),k=Math.hypot(...scaled),expectedDirection=scaled.map(v=>v/k),origin=[0,1,2].map(i=>c.rays[q+24+i]+c.rays[q+28+i]),direction=c.rays.slice(q+32,q+35);
   for(let i=0;i<3;i++){delta('actual Camera mapped direction',direction[i],expectedDirection[i],2e-7,{case:c.name,pixel,axis:i});delta('paired Camera ray origin',origin[i],(c.camera.position[i]+offset[i])*B[i],limits.shadowWorldMeters,{case:c.name,pixel,axis:i});}
   const h=Math.hypot(...origin)-fixture.radius,earth=roots(origin,direction,fixture.radius),bottom=roots(origin,direction,fixture.radius+750),top=roots(origin,direction,fixture.radius+8000),ground=earth!==undefined&&earth[0]>=0,nearDistance=dot(near.map((v,i)=>v-originEC[i]),directionEC)*k;
   let entry=nearDistance,end=-1;if(h<750){if(!ground&&bottom&&top){entry=bottom[1];end=Math.min(top[1],200000);}}else if(h<8000){end=ground?bottom[0]:top[1];}else if(top){entry=top[0];end=ground?bottom[0]:top[1];}entry=Math.max(entry,nearDistance);
   const covered=c.coverage[o+3]>0;if(covered){const surfaceH=matvec(inverse,[clip[0],clip[1],c.depth[pixel],1]);if(surfaceH[3]!==0){const surface=surfaceH.slice(0,3).map(v=>v/surfaceH[3]);end=Math.min(end,Math.max(0,dot(surface.map((v,i)=>v-originEC[i]),directionEC))*k);}}
   delta('paired shell/depth entry',c.rays[q]+c.rays[q+1],entry,limits.shadowWorldMeters,{case:c.name,pixel});delta('paired shell/depth length',c.rays[q+2],end-entry,limits.shadowWorldMeters,{case:c.name,pixel});
  }
  stats[c.name]={samples,opacity};
  if(c.shadowGeometry){const g=c.shadowGeometry;for(let i=0;i<g.expected.length;i++){const o=i*16,expected=g.expected[i];for(let lane=0;lane<3;lane++)delta('actual BSM texel plane',g.values[o+lane]+g.values[o+4+lane],expected.plane[lane],limits.shadowWorldMeters,{case:c.name,texel:expected});if(g.values[o+15]===1){const position=[0,1,2].map(k=>g.values[o+8+k]+g.values[o+12+k]);delta('actual BSM shell-entry height',Math.hypot(...position)-fixture.radius,2200,limits.shadowWorldMeters,{case:c.name,texel:expected});delta('paired field at BSM entry',g.values[o+11],2200,limits.shadowWorldMeters,{case:c.name,texel:expected});}}}
 }
 for(const name of ['below-occluder-before','below-occluder-after','inside','above','horizon','geo-rebased'])require(stats[name].samples>0&&stats[name].opacity>0,'nonempty actual cloud pixels',{name,stats:stats[name]});
 for(const name of ['space-empty','empty-cloud'])require(JSON.stringify(by[name].output)===JSON.stringify(by[name].source),'empty cloud exact background',name);
 const before=by['below-occluder-before'],after=by['below-occluder-after'];let behind=0,front=0;
 for(let i=0;i<before.width*before.height;i++)if(before.coverage[i*4+3]>0){behind++;require(before.rays[i*36+15]===0,'cloud behind actual occluder was visible',i);front+=after.rays[i*36+15];}require(behind>0&&front>0,'opaque front/back controls',{behind,front});
 const ortho=by['orthographic-far-zero'];let farZero=0;for(let i=0;i<ortho.width*ortho.height;i++)if(ortho.coverage[i*4+3]>0&&ortho.depth[i]===0)farZero++;require(farZero>0,'actual orthographic far0 raster coverage');
 const geo=by['geo-rebased'];let repaired=0;for(let i=0;i<geo.width*geo.height;i++)if(geo.rays[i*36+4]===0&&geo.rays[i*36+5]>0)repaired++;require(repaired>0,'GEO original miss/rebased actual nonzero',repaired);
 require(JSON.stringify(by['resize-old-baseline'].output)===JSON.stringify(by['resize-old-still-live'].output),'pending resize changed old View');require(raw.resizeInputsPreserved&&raw.instancePreserved,'resize/release recreated Scene inputs/BSM');
 for(const [a,b,name] of [['resize-new','exposure-double','exposure'],['post-release-current-view','exposure-double','lux']]){const first=by[a],second=by[b],factor=2;let effect=0;for(let i=0;i<first.width*first.height;i++){const alpha=first.rays[i*36+15];for(let lane=0;lane<3;lane++){const base=first.source[i*4+lane]*(1-alpha),expected=(first.output[i*4+lane]-base)*factor+base;delta(name+' linear color',second.output[i*4+lane],expected,limits.pixelAbsolute+limits.pixelRelative*Math.abs(expected),{i,lane});effect=Math.max(effect,Math.abs(second.output[i*4+lane]-first.output[i*4+lane]));}}require(effect>1e-6,name+' no nonzero effect');const changed=name==='exposure'?second:first;require(changed.deltas.shadow===0,name+' rebaked BSM',{case:changed.name,deltas:changed.deltas});}
 let shadowEffect=0,moonSignal=0;for(let i=0;i<by.inside.output.length;i++)if(i%4!==3)shadowEffect=Math.max(shadowEffect,Math.abs(by.inside.output[i]-by['bsm-off'].output[i]));for(let i=0;i<by['moon-only'].width*by['moon-only'].height;i++){for(let k=0;k<3;k++)moonSignal=Math.max(moonSignal,by['moon-only'].rays[i*36+12+k]);require(by['moon-only'].rays[i*36+15]===by.dark.rays[i*36+15],'light changed opacity');for(let k=0;k<3;k++)require(by.dark.rays[i*36+12+k]===0,'dark physical radiance');}require(shadowEffect>1e-6&&moonSignal>1e-5,'BSM/moon nonzero effects',{shadowEffect,moonSignal});
 require(raw.atlasBefore.every(Number.isFinite)&&raw.atlasBefore.some((value,i)=>i%4===2&&value>0),'real BSM finite/nonempty');
 for(const item of raw.observerIdentity)require(item.revision===1&&item.captured&&JSON.stringify(item.output)===JSON.stringify(item.expected),'equal-revision workspace identity',item);require(JSON.stringify(raw.observerIdentity[0].output)!==JSON.stringify(raw.observerIdentity[1].output),'distinct observer uniform outputs');
 require(raw.failed&&JSON.stringify(raw.faultBaseline)===JSON.stringify(raw.afterFailure),'partial View native failure cleanup');require(raw.cancelled&&JSON.stringify(raw.cancelHit?.bindings)==='[0,1,2]'&&JSON.stringify(raw.beforeCancel)===JSON.stringify(raw.afterCancel),'late View cancellation cleanup');
 require(raw.submitFailed&&raw.dirtyAfterFailure>0&&JSON.stringify(raw.previousAtlas)===JSON.stringify(raw.afterFailedSubmit),'failed submit changed atlas/lost dirty');require(raw.discard.serialBefore===raw.discard.serialAfter&&raw.discard.dirty>0,'encoded discard accepted shadow');require(raw.acceptedAfterFault.fault&&raw.acceptedAfterFault.serialAfter===raw.acceptedAfterFault.serialBefore+1&&raw.acceptedAfterFault.dirty===0,'post-submit exception lost accepted shadow');
 const stable=raw.stable;for(const key of ['textures','views','groups','writes','compute','shadow'])require(stable.after[key]===stable.before[key],'stable '+key,stable);require(stable.after.cloud-stable.before.cloud===32&&stable.after.submits-stable.before.submits===32&&stable.serialAfter-stable.serialBefore===32,'stable actual32 cloud/draw/submit',stable);
 require(raw.afterRelease.textures===raw.beforeRelease.textures-4&&raw.afterRelease.buffers<raw.beforeRelease.buffers,'retired View/input owner');require(JSON.stringify(raw.final)==='{"textures":0,"buffers":0,"registry":0}','final owned zero',raw.final);
 return {passed:failureCount===0,failureCount,failureCounts,failures,stats,checks:{farZero,repaired,shadowEffect,moonSignal},scope:raw.scope};
}
