export const fixture={width:16,height:16,resizeWidth:24,resizeHeight:12,radius:6360000,background:[.025,.05,.1,.25],opaque:[.4,.1,.05,1],colorScale:1/65536};
export const light=Object.freeze({revision:1,solar:true,direction:Object.freeze([1,0,0]),color:Object.freeze([1,.8,.6]),illuminanceLux:100000,moonDirection:Object.freeze([0,1,0]),moonColor:Object.freeze([.6,.8,1]),moonIlluminanceLux:0,moonPosition:Object.freeze([0,0,0])});
export const poses=[
 {name:'below',position:[6360400,0,0],direction:[1,0,0],up:[0,0,1]},
 {name:'inside',position:[6361100,0,0],direction:[0,1,0],up:[0,0,1]},
 {name:'above',position:[6369000,0,0],direction:[-1,0,0],up:[0,0,1]},
 {name:'horizon',position:[6360400,0,0],direction:[0,1,0],up:[0,0,1]},
 {name:'space-empty',position:[6369000,0,0],direction:[1,0,0],up:[0,0,1]},
 {name:'geo',position:[42146000,0,0],direction:[-1,0,0],up:[0,0,1],fov:.1}
];
export const cloudOptions={coverage:1,bottomRadius:6360000,layers:[{channel:'r',altitude:750,height:650,shadow:true,densityScale:.002},{channel:'g',altitude:1000,height:1200,shadow:true,densityScale:.002},{channel:'b',altitude:7500,height:500,densityScale:.00003,shapeAmount:.4,shapeDetailAmount:0,coverageFilterWidth:.5},{channel:'a'}]};
export const frozenCases=['below-occluder-before','below-occluder-after','inside','above','horizon','space-empty','geo-rebased','moon-only','dark','bsm-off','empty-cloud','orthographic-far-zero','resize-old-baseline','resize-old-still-live','resize-new','exposure-double','post-release-current-view'];
