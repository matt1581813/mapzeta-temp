// Fixed rayIntersections.ts semantics. MIT,Copyright(c)2024 Shota Matsuda.
struct CloudSphereHits {first:vec4f,second:vec4f}
fn cloudRayIntersectsGround(position:vec3f,direction:vec3f,radius:f32)->bool {
 let r=length(position);let mu=dot(position,direction)/r;
 return mu<0.0&&r*r*(mu*mu-1.0)+radius*radius>=0.0;
}
fn cloudRaySpheres(position:vec3f,direction:vec3f,radii:vec4f)->CloudSphereHits {
 let b=2.0*dot(direction,position);let c=vec4f(dot(position,position))-radii*radii;
 let d=vec4f(b*b)-4.0*c;let q=sqrt(max(vec4f(0),d));let masked=d<=vec4f(0);
 return CloudSphereHits(select((-b-q)*0.5,vec4f(-1),masked),select((-b+q)*0.5,vec4f(-1),masked));
}
fn cloudRayNearFar(ground:bool,hits:CloudSphereHits,height:f32,near:f32,minHeight:f32,maxHeight:f32,maxDistance:f32)->vec2f {
 if(height<minHeight){if(ground){return vec2f(-1);}return vec2f(hits.second.y,min(hits.second.z,maxDistance));}
 if(height<maxHeight){if(ground){return vec2f(near,hits.first.y);}return vec2f(near,hits.second.z);}
 var range=vec2f(hits.first.z,hits.second.z);if(ground){range.y=hits.first.y;}return range;
}
fn cloudShadowNearFar(ground:bool,hits:CloudSphereHits,height:f32,near:f32,top:f32,maxDistance:f32)->vec2f {
 var range:vec2f;if(height<top){range=vec2f(near,select(hits.second.w,hits.first.x,ground));}
 else{range=vec2f(hits.first.w,hits.second.w);if(ground){range.y=hits.first.x;}}range.y=min(range.y,maxDistance);return range;
}
fn cloudHazeNearFar(ground:bool,hits:CloudSphereHits,height:f32,near:f32,top:f32)->vec2f {
 var range=vec2f(near,hits.second.z);if(height<top){if(ground){range.y=hits.first.x;}}
 else{if(ground){range.y=hits.first.x;}}return range;
}
