import {thresholds} from './cases.mjs';

/** Assert established numerical invariants from actual GPU bytes and report ungated reconstruction quality.
 * @param {object} result Actual case arrays plus full extent and accepted phase.
 * @returns {object} Numerical gates, nonzero controls and relative quality metrics.
 * @throws {Error} Nonfinite data, fresh mismatch or incorrect independent recomposition.
 */
export function analyse(result){
 const {width,height,phase,lowColor,lowFront,resolvedColor,resolvedFront,fullColor,fullFront,original,background,composed,lowTruncatedLimit,resolvedComplete,geometry}=result,lowWidth=Math.ceil(width/4),bayer=[0,8,2,10,12,4,14,6,3,11,1,9,15,7,13,5],slot=bayer.indexOf(phase%16),offset=[slot%4,Math.floor(slot/4)];let fresh=0,nonzero=0,empty=0,maximumFresh=0,maximumRecomposition=0,mae=0,alphaMAE=0,maximum=0;
 for(const values of [lowColor,lowFront,resolvedColor,resolvedFront,fullColor,fullFront,original,background,composed])if(values.some(value=>!Number.isFinite(value)))throw new Error('Nonfinite GPU signal: '+result.name);
 for(let y=0;y<height;y++)for(let x=0;x<width;x++){
  const i=y*width+x,l=Math.floor(y/4)*lowWidth+Math.floor(x/4),isFresh=x===Math.min(Math.floor(x/4)*4+offset[0],width-1)&&y===Math.min(Math.floor(y/4)*4+offset[1],height-1);
  if(fullColor[i*4+3]>0)nonzero++;else empty++;
  const expectedComplete=isFresh?(lowTruncatedLimit[l]<0?1:0):(geometry.values[i*16+1]===0?1:0);if(resolvedComplete[i]!==expectedComplete)throw new Error('History completeness does not match actual guide/target: '+result.name);
  if(isFresh){fresh++;_near(lowFront[l],fullFront[i],thresholds.frontAbsolute,thresholds.frontRelative,'low/full front');_near(resolvedFront[i],lowFront[l],0,0,'fresh resolve front');for(let c=0;c<4;c++){maximumFresh=Math.max(maximumFresh,Math.abs(lowColor[l*4+c]-fullColor[i*4+c]));_near(lowColor[l*4+c],fullColor[i*4+c],thresholds.absolute,thresholds.relative,'low/full color');_near(resolvedColor[i*4+c],lowColor[l*4+c],0,0,'fresh resolve color');}}
  for(let c=0;c<4;c++){
   const composite=fullColor[i*4+c]+background[i*4+c]*(1-fullColor[i*4+3]);maximumRecomposition=Math.max(maximumRecomposition,Math.abs(composite-original[i*4+c]));_near(composite,original[i*4+c],thresholds.absolute,thresholds.relative,'frozen layer/original');
   const actual=resolvedColor[i*4+c]+background[i*4+c]*(1-resolvedColor[i*4+3]);_near(actual,composed[i*4+c],thresholds.absolute,thresholds.relative,'actual composition');
   const error=Math.abs(resolvedColor[i*4+c]-fullColor[i*4+c]);if(c<3){mae+=error;maximum=Math.max(maximum,error);}else alphaMAE+=error;
  }
 }return {fresh,nonzero,empty,maximumFresh,maximumRecomposition,rgbMAE:mae/(width*height*3),alphaMAE:alphaMAE/(width*height),rgbMaximum:maximum,qualityGate:'pending reviewer decision; no invented fork threshold'};
}
/** @private Established first-stage absolute+relative bound, or exact fresh copy assertion. */
function _near(actual,expected,absolute,relative,label){if(Math.abs(actual-expected)>absolute+relative*Math.abs(expected))throw new Error(label+': '+actual+' vs '+expected);}
