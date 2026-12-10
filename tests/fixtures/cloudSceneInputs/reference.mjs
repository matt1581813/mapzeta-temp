// Independent Float64 physical quadrature. The retained pre-existing oracle
// supplies shell/density/extinction, not candidate WGSL or candidate functions.
import {shell,density,extinction,transmission} from '../../legacy/atmosphere/atmosphereCpuReference.mjs';
const dot=(a,b)=>a[0]*b[0]+a[1]*b[1]+a[2]*b[2];
function lookup(table,u,v){const x=Math.max(0,Math.min(1,u))*(table.width-1),y=Math.max(0,Math.min(1,v))*(table.height-1),ix=Math.floor(x),iy=Math.floor(y),jx=Math.min(ix+1,table.width-1),jy=Math.min(iy+1,table.height-1);return [0,1,2].map(c=>{const at=(a,b)=>table.values[(b*table.width+a)*4+c];return (at(ix,iy)*(1-x+ix)+at(jx,iy)*(x-ix))*(1-y+iy)+(at(ix,jy)*(1-x+ix)+at(jx,jy)*(x-ix))*(y-iy);});}
/** Independently parameterize actual accepted T/MS texels; no stand-in pixels. */
function incident(lut,height,mu){const p=lut.parameters,r=p.bottomRadius+height,H=Math.sqrt(p.atmosphereHeight*(2*p.bottomRadius+p.atmosphereHeight)),rho=Math.sqrt(Math.max(0,height*(2*p.bottomRadius+height))),top=p.bottomRadius+p.atmosphereHeight;
 const horizon=-rho/r;
 const distance=-r*mu+Math.sqrt(Math.max(0,r*r*mu*mu+top*top-r*r));
 const T=mu<horizon?[0,0,0]:lookup(lut.transmittance,(distance-(top-r))/(rho+H-(top-r)),rho/H);
 const M=lookup(lut.multipleScattering,(1+Math.sign(mu)*Math.sqrt(Math.abs(mu)))/2,Math.sqrt(Math.max(0,height/p.atmosphereHeight)));
 return {T,M};}
/** Quadratic path cells, distinct from candidate cosine cells; physical source
 * and attenuation use Float64 and the unchanged independent density equations. */
export function integrate(lut,origin,direction,distance,light=[1,0,0],steps=96){const p=lut.parameters,segment=shell(p,origin,direction),end=Math.min(segment.end,distance),length=Math.max(0,end-segment.entry),T=[1,1,1],L=[0,0,0],cosine=dot(direction,light),g=p.mieAnisotropy,pr=3*(1+cosine*cosine)/(16*Math.PI),pm=3*(1-g*g)*(1+cosine*cosine)/(8*Math.PI*(2+g*g)*(1+g*g-2*g*cosine)**1.5);
 for(let i=0;i<steps&&length>0;i++){const a=length*(i/steps)**2,b=length*((i+1)/steps)**2,ds=b-a,t=segment.entry+(a+b)/2,position=origin.map((v,k)=>v+direction[k]*t),r=Math.hypot(...position),h=r-p.bottomRadius,n=density(p,h),sigma=extinction(p,n),{T:sun,M}=incident(lut,h,dot(position,light)/r);
  for(let c=0;c<3;c++){const source=(p.rayleighScattering[c]*n[0]*pr+p.mieScattering[c]*n[1]*pm)*sun[c]+(p.rayleighScattering[c]*n[0]+p.mieScattering[c]*n[1])*M[c],integral=sigma[c]===0?ds:-Math.expm1(-sigma[c]*ds)/sigma[c];L[c]+=T[c]*source*integral;T[c]*=Math.exp(-sigma[c]*ds);}}
 return {L,T,segment,exactT:length===0?[1,1,1]:transmission(p,origin.map((v,i)=>v+direction[i]*segment.entry),direction,length,2048)};
}
/** Higher-resolution independent hemispherical angular integral of unit light. */
export function skyReference(lut,height,mu,thetaCount=32,phiCount=64,pathSteps=96){const light=[Math.sqrt(1-mu*mu),0,mu],origin=[0,0,lut.parameters.bottomRadius+height],E=[0,0,0];for(let j=0;j<thetaCount;j++){const a=j*Math.PI/(2*thetaCount),b=(j+1)*Math.PI/(2*thetaCount),theta=(a+b)/2,weight=(Math.cos(a)**2-Math.cos(b)**2)*Math.PI/phiCount;for(let i=0;i<phiCount;i++){const phi=(i+.5)*2*Math.PI/phiCount,d=[Math.sin(theta)*Math.cos(phi),Math.sin(theta)*Math.sin(phi),Math.cos(theta)],{L}=integrate(lut,origin,d,1e8,light,pathSteps);for(let c=0;c<3;c++)E[c]+=L[c]*weight;}}return E;}
