import {Cartesian3,Ellipsoid,EncodedCartesian3} from '@cesium/core';
/** Independent analytical spherical P points inverted into ECEF; no product mapping call. */
export function worldCases(radius){
 const radii=Ellipsoid.WGS84.radii,result=[];
 for(const [longitude,latitude] of [[0,0],[48,32],[20,89],[-140,-90],[180,0],[-130,45]])for(const height of [900,1700,7800,20000000]){
  const lon=longitude*Math.PI/180,lat=latitude*Math.PI/180,n=[Math.cos(lat)*Math.cos(lon),Math.cos(lat)*Math.sin(lon),Math.sin(lat)];
  const mapped=n.map(v=>v*(radius+height));const ecef=new Cartesian3(mapped[0]*radii.x/radius,mapped[1]*radii.y/radius,mapped[2]*radii.z/radius);
  const points=[ecef,new Cartesian3(ecef.x+n[0]*.01*radii.x/radius,ecef.y+n[1]*.01*radii.y/radius,ecef.z+n[2]*.01*radii.z/radius)];
  const values=[];for(const point of points){const encoded=EncodedCartesian3.fromCartesian(point);values.push(encoded.high.x,encoded.high.y,encoded.high.z,0,encoded.low.x,encoded.low.y,encoded.low.z,0);}
  const cameras=[[-300,210,80],[500,-350,220]].map(delta=>new Cartesian3(ecef.x+delta[0],ecef.y+delta[1],ecef.z+delta[2]));
  result.push({longitude,latitude,height,mapped,n,points:points.map(p=>[p.x,p.y,p.z]),values,cameras:cameras.map(p=>[p.x,p.y,p.z])});
 }
 return result;
}
export const skyPoints=[{name:'day-ground',height:0,mu:23/31},{name:'day-cloud',height:1.5,mu:15/31},{name:'sunset-cloud',height:1,mu:-1/31},{name:'night-cloud',height:1,mu:-9/31}];
export const airPoints=[
 {name:'short',originHeight:1,direction:[0,0,1],distance:.1},
 {name:'cloud-horizon',originHeight:1,direction:[1,0,0],distance:80},
 {name:'ground-clipped',originHeight:2,direction:[0,0,-1],distance:100},
 {name:'before-ground',originHeight:2,direction:[0,0,-1],distance:1},
 {name:'orbit-through',originHeight:2000,direction:[0,0,-1],distance:3000},
 {name:'vacuum',originHeight:2000,direction:[0,0,1],distance:100},
 {name:'zero',originHeight:1,direction:[1,0,0],distance:0}
];
export const zeroMediumParameters={rayleighScattering:[0,0,0],mieScattering:[0,0,0],mieExtinction:[0,0,0],absorptionExtinction:[0,0,0],groundAlbedo:[0,0,0]};
/** Integer-axis planet points are exactly representable by the accepted f32 kernel. */
export function planetControls(radius){const radii=Ellipsoid.WGS84.radii;return [[radius+1000,0,0],[0,radius+1700,0],[0,0,radius+900],[-radius-1200,0,0],[0,-radius-1600,0],[0,0,-radius-7800]].map(planet=>{const point=new Cartesian3(planet[0]*radii.x/radius,planet[1]*radii.y/radius,planet[2]*radii.z/radius),encoded=EncodedCartesian3.fromCartesian(point),world=[encoded.high.x,encoded.high.y,encoded.high.z,0,encoded.low.x,encoded.low.y,encoded.low.z,0],original=[...planet,0,0,0,0,0];return {planet,world:[...world,...world],original:[...original,...original]};});}
