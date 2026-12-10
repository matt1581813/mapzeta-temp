/** Frozen mapped-metre rays. The oracle consumes original planet f32 positions;
 * candidate additionally tests split ECEF/world construction and paired offsets. */
export const observer=[6360500,0,0];
export const rays=[
 {name:'inside-tangent',origin:[6361100,0,0],direction:[0,1,0],near:0,far:1800,jitter:.5,texels:1},
 {name:'through-outward',origin:[6360800,0,0],direction:[1,0,0],near:0,far:1700,jitter:.13,texels:1},
 {name:'downward',origin:[6361900,0,0],direction:[-1,0,0],near:0,far:1400,jitter:.91,texels:1},
 {name:'negative-world',origin:[-6361200,0,0],direction:[0,-1,0],near:80,far:2080,jitter:.3,texels:1.2},
 {name:'high-layer',origin:[0,0,-6367750],direction:[0,1,0],near:0,far:1400,jitter:.5,texels:1},
 {name:'outside-empty',origin:[6365000,0,0],direction:[1,0,0],near:0,far:1000,jitter:.5,texels:1},
 {name:'zero-distance',origin:[0,6361100,0],direction:[0,1,0],near:0,far:0,jitter:.7,texels:1},
 {name:'distant-empty',origin:[6365000,0,0],direction:[1,0,0],near:0,far:100000,jitter:.5,texels:1},
 {name:'observer-vs-near-start',origin:[6360800,0,0],direction:[1,0,0],near:300,far:2200,jitter:.4,texels:1},
 {name:'moon-lit-y',origin:[0,6361100,0],direction:[0,1,0],near:0,far:1200,jitter:.5,texels:1},
 {name:'zero-jitter-cloud-interior',origin:[6361000,0,0],direction:[0,1,0],near:0,far:100000,jitter:0,texels:1}
];
export const batches=[
 {name:'default',density:.2,coverage:1,radiance:{},sun:{direction:[1,0,0],color:[1,.8,.6],lux:100000},moon:{direction:[0,1,0],color:[.6,.8,1],lux:0}},
 {name:'thin',density:.002,coverage:1,radiance:{},sun:{direction:[1,0,0],color:[1,.8,.6],lux:100000},moon:{direction:[0,1,0],color:[.6,.8,1],lux:0}},
 {name:'backward-no-ground-powder',density:.002,coverage:1,radiance:{groundBounce:false,powder:false,multiScatteringOctaves:1},sun:{direction:[-1,0,0],color:[1,.8,.6],lux:100000},moon:{direction:[0,1,0],color:[.6,.8,1],lux:0}},
 {name:'forward-accurate-phase',density:.002,coverage:1,radiance:{accuratePhaseFunction:true},sun:{direction:[0,1,0],color:[1,.8,.6],lux:100000},moon:{direction:[1,0,0],color:[.6,.8,1],lux:0}},
 {name:'cached-light',density:.002,coverage:1,radiance:{accurateSunSkyLight:false},sun:{direction:[1,0,0],color:[1,.8,.6],lux:100000},moon:{direction:[0,1,0],color:[.6,.8,1],lux:0}},
 {name:'sun-only',density:.002,coverage:1,radiance:{},sun:{direction:[1,0,0],color:[1,.8,.6],lux:1000},moon:{direction:[0,1,0],color:[.6,.8,1],lux:0}},
 {name:'moon-only',density:.002,coverage:1,radiance:{},sun:{direction:[1,0,0],color:[1,.8,.6],lux:0},moon:{direction:[0,1,0],color:[.6,.8,1],lux:2}},
 {name:'both',density:.002,coverage:1,radiance:{},sun:{direction:[1,0,0],color:[1,.8,.6],lux:1000},moon:{direction:[0,1,0],color:[.6,.8,1],lux:2}},
 {name:'dark',density:.002,coverage:1,radiance:{},sun:{direction:[1,0,0],color:[1,.8,.6],lux:0},moon:{direction:[0,1,0],color:[.6,.8,1],lux:0}},
 {name:'one-step',density:.002,coverage:1,radiance:{maxIterationCount:1},sun:{direction:[1,0,0],color:[1,.8,.6],lux:1000},moon:{direction:[0,1,0],color:[.6,.8,1],lux:0}},
 {name:'zero-step',density:.002,coverage:1,radiance:{maxIterationCount:0},sun:{direction:[1,0,0],color:[1,.8,.6],lux:1000},moon:{direction:[0,1,0],color:[.6,.8,1],lux:0}},
 {name:'no-bsm',density:.002,coverage:1,radiance:{bsm:false},sun:{direction:[1,0,0],color:[1,.8,.6],lux:1000},moon:{direction:[0,1,0],color:[.6,.8,1],lux:0}},
 {name:'thin-no-ground',density:.002,coverage:1,radiance:{groundBounce:false},sun:{direction:[1,0,0],color:[1,.8,.6],lux:100000},moon:{direction:[0,1,0],color:[.6,.8,1],lux:0}},
 {name:'thin-no-powder',density:.002,coverage:1,radiance:{powder:false},sun:{direction:[1,0,0],color:[1,.8,.6],lux:100000},moon:{direction:[0,1,0],color:[.6,.8,1],lux:0}},
 {name:'thin-one-octave',density:.002,coverage:1,radiance:{multiScatteringOctaves:1},sun:{direction:[1,0,0],color:[1,.8,.6],lux:100000},moon:{direction:[0,1,0],color:[.6,.8,1],lux:0}},
 {name:'moon-other-direction',density:.002,coverage:1,radiance:{},sun:{direction:[1,0,0],color:[1,.8,.6],lux:0},moon:{direction:[1,0,0],color:[.6,.8,1],lux:2}},
 {name:'long-step-interior-diagnostic',diagnostic:true,density:.2,coverage:1,radiance:{minStepSize:1000,maxStepSize:1000,perspectiveStepScale:1},sun:{direction:[1,0,0],color:[1,.8,.6],lux:100000},moon:{direction:[0,1,0],color:[.6,.8,1],lux:0}}
];
export const phaseCases=[-1,-.7,0,.7,.99,1].flatMap(cosine=>[1,.5,.125].map(attenuation=>({cosine,attenuation})));
export const bsmDiagnostics=[{name:'first-cell-transmittance-underflow',origin:[6361000,0,0],direction:[0,1,0],distance:100000,jitter:.5,mip:0,x:0,y:0,cascade:0}];
/** Matched input data,not a second cloud implementation. */
export function cloudOptions(batch,shadow=false){return {coverage:batch.coverage,bottomRadius:6360000,shadow,layers:[{channel:'r',altitude:750,height:650,shadow:true,densityScale:batch.density},{channel:'g',altitude:1000,height:1200,shadow:true,densityScale:batch.density},{channel:'b',altitude:7500,height:500,densityScale:batch.density*.015,shapeAmount:.4,shapeDetailAmount:0,coverageFilterWidth:.5},{channel:'a'}]};}
