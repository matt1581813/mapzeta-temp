// Fourth independent factor: surface uses the same split residual, no density/light changes.
fn cloudSurfacePairMultiply(a:vec2f,b:vec2f)->vec2f {
 let product=a.x*b.x;let error=cloudSplitProductResidual(a.x,b.x,product)+a.x*b.y+a.y*b.x+a.y*b.y;
 let high=product+error;return vec2f(high,error-(high-product));
}
