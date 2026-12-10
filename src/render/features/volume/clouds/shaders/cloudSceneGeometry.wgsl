// C2 geometry boundary. Shell coefficients use paired-point radial height;
// neither a fine field coordinate nor a radius difference is recovered from a
// collapsed Earth-sized f32. Distances and radii below are mapped metres.
fn cloudSceneSphere(position:CloudPosition,direction:vec3f,height:f32)->CloudSceneRoots {
 return cloudSceneSphereAtRadius(position,direction,height,vec2f(cloudCoordinates.rows[0].w,cloudCoordinates.rows[8].w));
}
