const words=new DataView(new ArrayBuffer(8));

/** Decode a finite binary64 exactly as integer times a power of two.
 * @param {number} value Finite IEEE number. @returns {{n:bigint,e:number}} Exact signed dyadic.
 * @throws {RangeError} Nonfinite boundary input.
 */
export function exact(value){
 if(!Number.isFinite(value))throw new RangeError('Exact oracle requires finite numbers');
 if(value===0)return {n:0n,e:0};
 words.setFloat64(0,value,false);const bits=words.getBigUint64(0,false),exponent=Number((bits>>52n)&2047n),fraction=bits&0xfffffffffffffn,sign=bits>>63n?-1n:1n;
 return {n:sign*(exponent===0?fraction:fraction+(1n<<52n)),e:exponent===0?-1074:exponent-1075};
}
/** @param {object} a Dyadic. @param {object} b Dyadic. @returns {object} Exact sum. */
export function exactAdd(a,b){if(a.n===0n)return b;if(b.n===0n)return a;const e=Math.min(a.e,b.e);return {n:(a.n<<BigInt(a.e-e))+(b.n<<BigInt(b.e-e)),e};}
/** @param {object} a Dyadic. @param {object} b Dyadic. @returns {object} Exact difference. */
export function exactSubtract(a,b){return exactAdd(a,{n:-b.n,e:b.e});}
/** @param {object} a Dyadic. @param {object} b Dyadic. @returns {object} Exact product. */
export function exactMultiply(a,b){return {n:a.n*b.n,e:a.e+b.e};}
/** @param {object} a Exact dyadic. @returns {number} Binary64 conversion; geometry oracle retains exact cancellation until here. */
export function toNumber(a){if(a.n===0n)return 0;const sign=a.n<0n?-1:1,integer=a.n<0n?-a.n:a.n,length=integer.toString(2).length,shift=Math.max(0,length-53);let rounded=integer>>BigInt(shift);if(shift){const remainder=integer-(rounded<<BigInt(shift)),half=1n<<BigInt(shift-1);if(remainder>half||remainder===half&&(rounded&1n)!==0n)rounded++;}return sign*Number(rounded)*2**(a.e+shift);}
/** Round an exact dyadic to nearest/even binary32 without using Math.fround as its expected arithmetic.
 * @param {object} a Exact dyadic. @returns {number} Correctly rounded finite/overflow/subnormal f32.
 */
export function round32(a){
 if(a.n===0n)return 0;const negative=a.n<0n,integer=negative?-a.n:a.n,length=integer.toString(2).length,top=length-1+a.e,unit=Math.max(-149,top-23),shift=unit-a.e;let rounded;
 if(shift<=0)rounded=integer<<BigInt(-shift);else{const s=BigInt(shift),base=integer>>s,remainder=integer-(base<<s),half=1n<<(s-1n);rounded=base+(remainder>half||remainder===half&&(base&1n)!==0n?1n:0n);}
 const number=Number(rounded)*2**unit,result=number>3.4028234663852886e38?Infinity:number;return negative?-result:result;
}
/** @param {number} a f32 input. @param {number} b f32 input. @returns {{high:number,low:number,exact:number}} Exact integer-product oracle. */
export function productOracle(a,b){const value=exactMultiply(exact(a),exact(b)),high=round32(value),low=round32(exactSubtract(value,exact(high)));return {high,low,exact:toNumber(value)};}
/** @param {number[]} high Three f32 high lanes. @param {number[]} low Three f32 low lanes. @returns {object[]} Exact three-coordinate representation. */
export function exactPosition(high,low){return high.map((value,i)=>exactAdd(exact(value),exact(low[i])));}
/** Independent stable quadratic oracle: exact dyadic a,b,c,D, then Float64 sqrt and q/c-over-q roots.
 * @param {number[]} high Position high. @param {number[]} low Position low. @param {number[]} direction Quantized direction.
 * @param {number[]} radius Radius high/low. @param {number} height Shell height.
 * @returns {object} Validity, stable roots, height and exact discriminant sign.
 */
export function sphereOracle(high,low,direction,radius,height){
 const p=exactPosition(high,low),r=exactAdd(exactAdd(exact(radius[0]),exact(radius[1])),exact(height));let a=exact(0),b=exact(0),square=exact(0);
 for(let i=0;i<3;i++){const d=exact(direction[i]);a=exactAdd(a,exactMultiply(d,d));b=exactAdd(b,exactMultiply(p[i],d));square=exactAdd(square,exactMultiply(p[i],p[i]));}
 const c=exactSubtract(square,exactMultiply(r,r)),D=exactSubtract(exactMultiply(b,b),exactMultiply(a,c)),A=toNumber(a),B=toNumber(b),C=toNumber(c),base=radius[0]+radius[1],baseDifference=exactSubtract(square,exactMultiply(exact(base),exact(base))),radialHeight=toNumber(baseDifference)/(Math.sqrt(toNumber(square))+base);
 if(D.n<=0n)return {valid:false,near:-1,far:-1,height:radialHeight,discriminant:toNumber(D)};
 const root=Math.sqrt(toNumber(D)),q=-B-(B<0?-1:1)*root,large=q/A,small=C/q;return {valid:true,near:Math.min(large,small),far:Math.max(large,small),height:radialHeight,discriminant:toNumber(D)};
}
/** Exact floor/fraction for signed dyadic dot/period; negative values keep floor semantics.
 * @param {number[]} high Paired position high. @param {number[]} low Paired low. @param {number[]} normal f32 normal.
 * @param {number} period Positive f32 period. @returns {number} Floored remainder in mapped metres, independently derived with integers.
 */
export function remainderOracle(high,low,normal,period){const p=exactPosition(high,low);let sum=exact(0);for(let i=0;i<3;i++)sum=exactAdd(sum,exactMultiply(p[i],exact(normal[i])));const denominator=exact(period),e=Math.min(sum.e,denominator.e),numerator=sum.n<<BigInt(sum.e-e),divisor=denominator.n<<BigInt(denominator.e-e);let remainder=numerator%divisor;if(remainder<0n)remainder+=divisor;return toNumber({n:remainder,e});}
