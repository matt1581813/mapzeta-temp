import {createHash} from 'node:crypto';

const prefix='src/render/features/volume/clouds/shaders/';
const air={file:prefix+'cloudView.wgsl',before:'let air=cloudAirToPoint(airRay,front*.001,vec2f(-1));',after:'let air=CloudAirTransfer(vec3f(0),vec3f(1),0.0,0.0,false,false);'};
const ground='if((lightA.w>0.0||lightB.w>0.0)&&p[4].w!=0.0&&point.height<cloudParameters.rows[18].z&&mip<.5){groundDepth=cloudSecondaryOpticalDepth(position,-point.normal,i32(p[2].x),mip,jitter).opticalDepth;}';
const sun={file:prefix+'cloudRadiance.wgsl',before:'let marched=cloudSecondaryOpticalDepth(position,light.xyz,i32(p[1].w),mip,jitter);var opticalDepth=marched.opticalDepth;',after:'let marched=CloudSecondaryDepth(.5,0.0);var opticalDepth=marched.opticalDepth;'};
const shadow={file:prefix+'cloudRadiance.wgsl',before:'if(p[5].y!=0.0&&point.height<layers.z){\n  let shadowFilterRadius=p[5].z*clamp((dot(light.xyz,normal)-.1)/(-.1),0.0,1.0);\n  opticalDepth+=cloudSampleShadowOpticalDepth(position,point,light.xyz,lightIndex,marched.rayDistance,shadowFilterRadius,jitter,screenCoordinate,true);\n }',after:'// Diagnostic V2: BSM sampling omitted; producer and other passes remain enabled.'};
const constant={file:prefix+'cloudRadiance.wgsl',before:'var source=cloudRadianceOneLight(position,point,direction,weather,media,mip,jitter,lightA,colorA,0u,cacheA,groundDepth,screenCoordinate)+cloudRadianceOneLight(position,point,direction,weather,media,mip,jitter,lightB,colorB,1u,cacheB,groundDepth,screenCoordinate);',after:'var source=vec3f(1.0);'};

/** Return the noncumulative exact WGSL statement replacements for one build.
 * @param {'B'|'V1'|'V2'|'V3'} variant Frozen build identity.
 * @returns {Array<{file:string,before:string,after:string}>} Whole-statement replacement rules.
 * @throws {Error} Unknown variant at the build entry boundary.
 */
export function replacementRules(variant){switch(variant){case 'B':return [];case 'V1':return [air];case 'V2':return [sun,shadow,{file:prefix+'cloudRadiance.wgsl',before:ground,after:ground.replace('cloudSecondaryOpticalDepth(position,-point.normal,i32(p[2].x),mip,jitter).opticalDepth','.5')}];case 'V3':return [air,{file:prefix+'cloudRadiance.wgsl',before:ground,after:'// Diagnostic V3: ground secondary march omitted.'},constant];default:throw new Error('Unknown cloud ablation variant: '+variant);}}

/** Replace exactly one whole statement; absent or ambiguous source invalidates the build.
 * @param {string} source Original WGSL UTF-8 text.
 * @param {{file:string,before:string,after:string}} rule Exact statement and its replacement.
 * @returns {string} Rewritten isolated source text.
 * @throws {Error} Zero or multiple matches.
 */
export function replaceStatement(source,rule){const first=source.indexOf(rule.before);if(first<0||source.indexOf(rule.before,first+rule.before.length)>=0)throw new Error('Expected exactly one statement: '+rule.file+' / '+rule.before);return source.slice(0,first)+rule.after+source.slice(first+rule.before.length);}

/** Hash exact source or build bytes outside frame execution.
 * @param {string|Uint8Array} bytes UTF-8 source or raw bytes.
 * @returns {string} SHA256 hex digest.
 */
export function sha256(bytes){return createHash('sha256').update(bytes).digest('hex');}
