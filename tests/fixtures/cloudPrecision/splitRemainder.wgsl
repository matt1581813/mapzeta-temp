// Third independent factor: paired quotient product, preserving floor/fract phase semantics.
fn cloudPositionPlaneRemainder(point:CloudPosition,normal:vec3f,period:f32)->f32 {
 let value=cloudPositionDot(point,normal);let quotient=value.x/period;
 let product=cloudPairMultiply(vec2f(quotient,0),vec2f(period,0));
 let remainder=cloudPairAdd(value,-product);let residual=remainder.x+remainder.y;
 return fract(fract(quotient)+residual/period)*period;
}
