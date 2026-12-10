import {rays,observer} from './scenarios.mjs';
export const atlas={width:16,height:16,cascades:3,extent:[2000,4000,8000],anchor:[6361200,0,0],near:1,far:10001};
const dot=(a,b)=>a[0]*b[0]+a[1]*b[1]+a[2]*b[2];
const cross=(a,b)=>[a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]];
const normalize=a=>{const length=Math.hypot(...a);return a.map(v=>v/length);};
/** CPU fixture geometry only: explicit light-plane texels and analytical shell roots. */
export function atlasInputs(direction){
 const u=normalize(cross(direction,Math.abs(direction[2])<.9?[0,0,1]:[0,1,0])),v=cross(direction,u),values=[],matrices=[];
 for(let cascade=0;cascade<3;cascade++){
  const extent=atlas.extent[cascade],matrix=new Array(16).fill(0);matrix[15]=1;for(let i=0;i<3;i++){matrix[i*4]=2*u[i]/extent;matrix[i*4+1]=2*v[i]/extent;matrix[i*4+2]=direction[i];}matrices.push(matrix);
  for(let y=0;y<atlas.height;y++)for(let x=0;x<atlas.width;x++){
   const a=((x+.5)/atlas.width-.5)*extent,b=((y+.5)/atlas.height-.5)*extent,target=atlas.anchor.map((n,i)=>n+u[i]*a+v[i]*b),radius=Math.hypot(...target),beta=dot(target,direction),c=(radius-(6360000+2200))*(radius+(6360000+2200)),topDiscriminant=beta*beta-c,ray=direction.map(n=>-n);
   // This light-plane texel can miss the cloud shell. A zero-length fixture
   // ray exercises the original empty BSM result without inventing NaN input.
   if(topDiscriminant<0){values.push({origin:target,direction:ray,distance:0,jitter:.5,mip:[0,.5,1][cascade],cascade,x,y,miss:true});continue;}
   const root=Math.sqrt(topDiscriminant),toTop=beta>0?-c/(beta+root):-beta+root,origin=target.map((n,i)=>n+direction[i]*toTop),B=dot(origin,ray),C=(Math.hypot(...origin)-(6360000+750))*(Math.hypot(...origin)+(6360000+750)),disc=B*B-C;
   const distance=disc<0?1e6:Math.max(0,-B-Math.sqrt(disc));values.push({origin,direction:ray,distance,jitter:.5,mip:[0,.5,1][cascade],cascade,x,y});
  }
 }
 return {values,matrices,u,v};
}
export function packRays(){return new Float32Array(rays.flatMap((ray,i)=>{
 const high=ray.origin.map(Math.fround),low=ray.origin.map((n,k)=>Math.fround(n-high[k]));
 return [...high,ray.jitter,...low,ray.texels,...ray.direction,ray.near,ray.far,0,i,0];
}));}
export function packBSM(queries){return new Float32Array(queries.flatMap(q=>{const hi=q.origin.map(Math.fround),lo=q.origin.map((n,i)=>Math.fround(n-hi[i]));return [...hi,q.jitter,...lo,q.mip,...q.direction,q.distance,q.x,q.y,q.cascade,0];}));}
export function shadowValues(sunMatrices,moonMatrices,sunActive=true,moonActive=true){
 const identity=[1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1];return {anchorHigh:[...atlas.anchor,atlas.near],anchorLow:[0,0,0,atlas.far],depthRow:[1,0,0,atlas.anchor[0]-observer[0]],options:[3,1/atlas.width,1/atlas.height,6],intervals:[[0,.2,sunActive?0:-1,moonActive?3:-1],[.2,.5,0,0],[.5,1,0,0],[0,0,0,0]],matrices:[...sunMatrices,identity,...moonMatrices,identity]};
}
export function pcfInputs(){const cases=[];for(const uv of [[.1,.2],[.5,.5],[0,0],[1,1],[-.01,.5],[1.01,.5]])for(let layer=0;layer<3;layer++)for(const radius of [0,4])cases.push({uv,layer,radius,distanceTop:200000,distanceOffset:100,depth:[.1999,.2,.2001,.4999,.5,.5001][cases.length%6],jitter:[.1,.5,.9][cases.length%3]});return cases;}
export function packPCF(cases){return new Float32Array(cases.flatMap((q,i)=>[...q.uv,q.distanceTop,0,q.distanceOffset,q.radius,q.layer,0,q.depth,q.jitter,0,0,0,2,i,0]));}
export function packPhases(cases){return new Float32Array(cases.flatMap(q=>[q.cosine,q.attenuation,0,0,0,0,0,0,0,0,0,0,0,1,0,0]));}
export function packRootControls(){return new Float32Array([2199.9,2199,2200].flatMap(height=>{const value=6360000+height,hi=Math.fround(value),low=Math.fround(value-hi);return [hi,0,0,0,low,0,0,0,1,0,0,0,0,3,0,0];}));}
export function svsInputs(){const cases=[];for(const sign of [-1,1])for(const period of [100,1000])for(const epsilon of [-.0001,0,.0001]){const plane=sign*(period===100?63600:30000)*period,normalY=sign*Math.fround(.85065080835204),point=[sign*6361000,(plane+epsilon)/normalY,-sign*100.25];cases.push({point,direction:[0,sign,0],period,jitter:.5});}for(const sign of [-1,1])cases.push({point:[sign*6361000,-sign*1250.125,sign*7800.001],direction:[sign*.6,.48,-sign*.64],period:117.25,jitter:.3});return cases;}
export function packSVS(cases){return new Float32Array(cases.flatMap(q=>{const high=q.point.map(Math.fround),low=q.point.map((v,i)=>Math.fround(v-high[i]));return [...high,q.jitter,...low,q.period,...q.direction,0,0,4,0,0];}));}
