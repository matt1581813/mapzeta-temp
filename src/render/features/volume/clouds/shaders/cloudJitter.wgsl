fn cloudGetSTBN(screenCoordinate:vec2i,frame:i32)->f32 {
 return textureLoad(cloudSTBN,vec3i(screenCoordinate%vec2i(128),frame%64),0).r;
}
// A shared screen-wide offset would still repeat every128 pixels. Each screen
// tile instead has a fixed toroidal offset, preserving local STBN ordering and
// its consecutive64-slice temporal cycle. Tile zero retains the original data.
// This changes sample placement only, never the world-space cloud density.
fn cloudViewNoiseCoordinate(screenCoordinate:vec2i,frame:i32)->vec3i {
 let tile=vec2u(screenCoordinate)>>vec2u(7u);
 var seed=(tile.x*0x9e3779b9u)^(tile.y*0x85ebca6bu);
 seed=(seed^(seed>>16u))*0x7feb352du;
 seed=(seed^(seed>>15u))*0x846ca68bu;
 seed=seed^(seed>>16u);
 let offset=vec3i(i32(seed&127u),i32((seed>>7u)&127u),i32((seed>>14u)&63u));
 return vec3i((screenCoordinate+offset.xy)&vec2i(127),(frame+offset.z)&63);
}
fn cloudGetViewSTBN(screenCoordinate:vec2i,frame:i32)->f32 {
 return textureLoad(cloudSTBN,cloudViewNoiseCoordinate(screenCoordinate,frame),0).r;
}
