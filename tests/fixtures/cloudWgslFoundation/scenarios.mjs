/** Generate frozen asymmetric sampling, shell and integration inputs at the test boundary.
 * @param {number} count Bounded query count;320 exercises STBN x repeat and diverse planet-space optical paths.
 * @returns {{count:number,stride:number,outputRows:number,values:number[]}} Explicit interleaved vec4 query ABI.
 * @throws {Error} No explicit errors.
 */
export function createScenarios(count=320){
 const values=[],radius=6360000,heights=[-10,0,749,750,900,1000,1399,1400,1800,2199,2200,5000,7500,7750,8000,8100];
 const coords=[[-.125,.234375,1.03125],[.1,.2,.3],[.00390625,.99609375,.9921875],[1,0,-1],[.999,.501,.03125],[2.123,-3.25,4.75],[.5/128,2.5/128,3.5/128],[.5/32,1.5/32,2.5/32]];
 for(let i=0;i<count;i++){
  const h=i<160?heights[i%heights.length]:[850,1000,1150,1300,1450,1600,1800,2000][i%8],axis=i%6,p=[0,0,0];let direction;
  if(i<160){p[Math.floor(axis/2)]=(axis%2?-1:1)*(radius+h);p[(Math.floor(axis/2)+1)%3]=31.25;direction=[-Math.sign(p[0]||1),.1,.2];const length=Math.hypot(...direction);for(let a=0;a<3;a++)direction[a]/=length;}
  else{
   // Append angularly diverse planet-space paths;the original160 rows remain unchanged.
   const basis=[1,.07+((i*37)%97)/100,.13+((i*13)%89)/100],length=Math.hypot(...basis);
   for(let a=0;a<3;a++)p[a]=basis[(axis+a)%3]*(radius+h)/length*(axis%2?-1:1);
   direction=[-p[0]/(radius+h),-p[1]/(radius+h),-p[2]/(radius+h)];
  }
  const mip=i<160?[0,.25,.75,1,2][i%5]:[0,0,0,.25][i%4],jitter=i<160?[0,.25,.75,1][i%4]:[.25,.75][i%2],uv=coords[i%coords.length];
  const point=6378137.12345+.01,anchor=6378137.12345,ph=65536*Math.floor(point/65536),ah=65536*Math.floor(anchor/65536);
  if(i<2){values.push(20,0,0,mip,0,1,0,jitter,uv[0],uv[1],[0,1,63,64,65][i%5],[0,1,2,4][i%4],10,i===0?19:20,21,22,10,1,9,11,...uv,i%4,ph,0,0,0,point-ph,0,0,0,ah,0,0,0,anchor-ah,0,0,0);}
  else values.push(...p,mip,...direction,jitter,uv[0],uv[1],[0,1,63,64,65][i%5],i<160?[0,1,2,4][i%4]:4,radius,radius+750,radius+8000,radius+2200,h,1,750,8000,...uv,i%4,ph,0,0,0,point-ph,0,0,0,ah,0,0,0,anchor-ah,0,0,0);
 }
 return {count,stride:40,outputRows:13,values};
}

/** Fixed parameter combinations; switches are source compile-time options in the TSL reference.
 * @returns {Array<{coverage:number,shapeDetail:boolean,turbulence:boolean,shadow:boolean}>} All feature toggles and coverage endpoints.
 * @throws {Error} No explicit errors.
 */
export function createBatches(){return [
 {coverage:.3,shapeDetail:true,turbulence:true,shadow:false},
 {coverage:.3,shapeDetail:false,turbulence:true,shadow:false},
 {coverage:.3,shapeDetail:true,turbulence:false,shadow:false},
 {coverage:.3,shapeDetail:false,turbulence:false,shadow:true},
 {coverage:0,shapeDetail:true,turbulence:true,shadow:false},
 {coverage:1,shapeDetail:true,turbulence:true,shadow:false}
];}
