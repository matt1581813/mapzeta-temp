import {encodePositionHighLow} from '../../../src/render/gpu/coordinates/encodePositionHighLow.ts';
import {captureCloudRadianceParameters} from '../../../src/render/features/volume/clouds/CloudRadianceParameters.ts';
import {exact,exactAdd,exactMultiply,toNumber,productOracle,sphereOracle,remainderOracle,exactSubtract} from '../../render/volume/cloudPrecision/ExactFloat32.mjs';
const f=Math.fround;

/** Capture the production encoder's actual f32 halves and separately captured B halves.
 * @param {number[]} position Authoritative ECEF doubles. @param {number[]} radii Ellipsoid radii.
 * @returns {object} Exact uploaded inputs and independent mapped oracle.
 */
export function coordinateInput(position,radii){const high=[0,0,0],low=[0,0,0];encodePositionHighLow(...position,high,low);const bh=radii.map(radius=>f(6360000/radius)),bl=radii.map((radius,i)=>f(6360000/radius-bh[i]));for(let i=0;i<3;i++){high[i]=f(high[i]);low[i]=f(low[i]);}const mapped=high.map((value,i)=>toNumber(exactMultiply(exactAdd(exact(value),exact(low[i])),exactAdd(exact(bh[i]),exact(bl[i])))));return {high,low,bh,bl,mapped,authoritative:position.map((value,i)=>value*6360000/radii[i])};}
/** Build bounded runtime-uploaded controls, using raw references without copying the old raw files.
 * @param {object} raw Actual AMD result. @param {Uint8Array} stbn Original read-only STBN bytes.
 * @returns {object[]} Compact query cases and independent expected data.
 */
export function buildCases(raw,stbn){
 const cases=[];let sequence=0;const words=new DataView(new ArrayBuffer(4)),radiance=captureCloudRadianceParameters().packed;
 for(const [a,b,label] of [[4097,4097,'positive exact residual +1'],[-4097,4097,'negative exact residual -1'],[0,4097,'zero weak control'],[6378538,.9971563816070557,'real origin high product'],[42146000,.9971563816070557,'GEO high product']])cases.push(_product(sequence++,f(a),f(b),label));
 let seed=0x27653ab1;for(let i=0;i<96;i++){seed=(Math.imul(seed,1664525)+1013904223)>>>0;words.setUint32(0,((seed&1)<<31)|((91+(i%85))<<23)|(seed&0x7fffff),true);const a=words.getFloat32(0,true);seed=(Math.imul(seed,1664525)+1013904223)>>>0;words.setUint32(0,((seed&1)<<31)|((91+((i*17)%85))<<23)|(seed&0x7fffff),true);cases.push(_product(sequence++,a,words.getFloat32(0,true),'bounded signed exponent control'));}
 const radii=raw.ellipsoidRadii;
 for(const item of raw.cases){const input=coordinateInput(item.camera.position,radii);cases.push({id:sequence++,kind:2,label:'raw '+item.name,high:input.high,low:input.low,bh:input.bh,bl:input.bl,expected:input.mapped,authoritative:input.authoritative});}
 for(const item of raw.cases)if(item.camera.convention==='reverse-z-finite-orthographic')for(const pixel of [0,Math.floor(item.width*item.height/2),item.width*item.height-1]){
  const input=coordinateInput(item.camera.position,radii),inverse=item.camera.inverseProjection.map(f),view=item.camera.viewMatrix.map(f),x=f(f(f((pixel%item.width+.5)/item.width)*2)-1),y=f(1-f(f((Math.floor(pixel/item.width)+.5)/item.height)*2)),nx=f(f(inverse[0]*x)+inverse[12]),ny=f(f(inverse[5]*y)+inverse[13]),offset=[f(f(view[0]*nx)+f(view[1]*ny)),f(f(view[4]*nx)+f(view[5]*ny)),f(f(view[8]*nx)+f(view[9]*ny))],mappedOffset=offset.map((value,i)=>f(value*f(input.bh[i]+input.bl[i])));
  cases.push({id:sequence++,kind:2,label:'actual orthographic offset pixel '+pixel,high:input.high,low:input.low,bh:input.bh,bl:input.bl,offset,expected:input.mapped.map((value,i)=>value+mappedOffset[i]),authoritative:input.authoritative});
 }
 for(const position of [[65536-.001,0,0],[65536+.001,0,0],[-65536-.001,0,0],[-65536+.001,0,0],[6378137.125,-2312345.125,1345678.25],[-6378137.125,2312345.125,-1345678.25],[7078137.25,1024.125,-2048.25],[42164000.125,-42164000.25,42164000.5]]){const input=coordinateInput(position,radii);cases.push({id:sequence++,kind:2,label:'quadrant/boundary/LEO/GEO',high:input.high,low:input.low,bh:input.bh,bl:input.bl,expected:input.mapped,authoritative:input.authoritative});}
 for(const item of raw.cases){for(const pixel of [0,Math.floor(item.width*item.height/2),item.width*item.height-1]){const q=pixel*36,high=item.rays.slice(q+24,q+27),low=item.rays.slice(q+28,q+31),direction=item.rays.slice(q+32,q+35);for(const height of [0,750,2200,8000])cases.push(_sphere(sequence++,high,low,direction,[6360000,0],height,'raw '+item.name+' pixel '+pixel));}}
 for(const sign of [1,-1])for(const altitude of [.001,750,8000,700000,35786000]){const p=6360000+altitude,h=f(sign*p),l=f(sign*p-h);for(const direction of [[-sign,0,0],[sign,0,0],[0,1,0],[f(-sign*Math.sqrt(Math.max(0,1-(6360000/p)**2))),f(6360000/p),0]])cases.push(_sphere(sequence++,[h,0,0],[l,0,0],direction,[6360000,0],750,'signed ground/LEO/GEO tangent/nonintersection'));}
 for(const [high,low,normal,period,label] of [[[16785408,0,0],[0,0,0],[1,0,0],4097,'quotient residual -1'],[[-16785408,0,0],[0,0,0],[1,0,0],4097,'negative quotient residual +1'],[[16785408,0,0],[1,0,0],[1,0,0],4097,'exact positive period boundary'],[[-16785408,0,0],[-1,0,0],[1,0,0],4097,'exact negative period boundary']])cases.push(_phase(sequence++,high,low,normal,period,label,true));
 for(const item of raw.cases)if(item.shadowGeometry){const values=item.shadowGeometry.values;for(let i=0;i<values.length;i+=16){const sample=item.shadowGeometry.expected[i/16],source=sample.source===0?item.light.direction:item.light.moonDirection,mapped=source.map((value,axis)=>-value*6360000/radii[axis]),length=Math.hypot(...mapped),direction=mapped.map(value=>f(value/length)),pixel=sample.pixel,jitter=f(stbn[(pixel[1]%128)*128+pixel[0]%128]/255);cases.push({id:sequence++,kind:8,label:'actual BSM '+item.name+' source '+sample.source+' texel '+i/16,high:values.slice(i,i+3),low:values.slice(i+4,i+7),direction,jitter,bsm:[radiance[24],radiance[25],radiance[26]],radius:[6360000,0],height:750,top:2200,expected:null});}}
 for(const D of [16785408,16785408-2,16785408+2,2**48-2**24,1.0000001192092896]){const root=f(Math.sqrt(f(D))),remainder=exactSubtract(exact(f(D)),exactMultiply(exact(root),exact(root)));cases.push({id:sequence++,kind:7,label:'sqrt residual strong/runtime',a:[f(D),0],strong:D===16785408,expectedRoot:root,expectedResidual:toNumber(remainder),expectedLow:f(toNumber(remainder)/(2*root))});}
 // Separate surface multiplication audit uses the exact same input products, including +1/-1 controls.
 for(const item of cases.slice(0,12))cases.push({...item,id:sequence++,kind:5,label:'surface '+item.label});
 return cases;
}
/** @private Scalar product expected high/low is obtained from a BigInt dyadic product. */
function _product(id,a,b,label){const oracle=productOracle(a,b);return {id,kind:1,label,a:[a,0],b:[b,0],expected:[oracle.high,oracle.low]};}
/** @private Stable exact-coefficient sphere oracle avoids catastrophic quadratic cancellation. */
function _sphere(id,high,low,direction,radius,height,label){return {id,kind:3,label,high,low,direction,radius,height,expected:sphereOracle(high,low,direction,radius,height)};}
/** @private Signed integer remainder oracle retains floor semantics independently of the candidate. */
function _phase(id,high,low,normal,period,label,strong){return {id,kind:4,label,high,low,normal,period,strong,expected:remainderOracle(high,low,normal,period)};}
/** Pack actual inputs into eight vec4 storage words; no failure coordinate is embedded in WGSL.
 * @param {object[]} cases Prepared case records. @returns {number[]} Flat finite f32 upload values.
 */
export function packCases(cases){const result=new Float32Array(cases.length*32);for(const [index,item] of cases.entries()){const base=index*32;result[base]=item.kind;result[base+1]=item.id;if(item.kind===1||item.kind===5){result.set(item.a,base+4);result.set(item.b,base+12);}else if(item.kind===7)result.set(item.a,base+4);else{result.set(item.high,base+4);result.set(item.low,base+8);if(item.kind===2){result.set(item.bh,base+12);result.set(item.bl,base+16);if(item.offset)result.set(item.offset,base+24);}else if(item.kind===3||item.kind===8){result.set(item.direction,base+12);result.set([item.radius[0],item.radius[1],item.height,item.top??0],base+20);if(item.kind===8)result.set([item.jitter,...item.bsm],base+24);}else{result.set(item.normal,base+24);result[base+23]=item.period;}}}return Array.from(result);}
