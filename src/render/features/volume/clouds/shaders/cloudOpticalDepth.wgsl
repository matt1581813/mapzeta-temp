// createMarchOpticalDepth from fixed marchClouds.ts. MIT,Copyright(c)2024 Shota Matsuda.
struct CloudOpticalDepth {opticalDepth:f32,rayDistance:f32}
fn cloudMarchOpticalDepth(origin:vec3f,direction:vec3f,maxIterations:i32,mip:f32,jitter:f32)->CloudOpticalDepth {
 let start=f32(maxIterations+1);let count=i32(max(0.0,(mip*(1.0-start)+start)-jitter));
 var depth=0.5;var rayDistance=0.0;
 if(count!=0){
  depth=0.0;var stepSize=cloudParameters.rows[17].z/f32(count);var nextDistance=stepSize*jitter;
  for(var i=0;i<count;i++){
   rayDistance=nextDistance;let position=direction*rayDistance+origin;let uv=cloudGlobeUv(position);
   let weather=cloudSampleWeather(uv,length(position)-cloudParameters.rows[18].w,mip);
   let media=cloudSampleMedia(weather,position,uv,mip,jitter);
   depth+=media.extinction*stepSize;nextDistance+=stepSize;stepSize*=cloudParameters.rows[17].w;
  }
 }
 return CloudOpticalDepth(depth,rayDistance);
}
