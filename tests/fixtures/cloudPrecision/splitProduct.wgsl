// Diagnostic candidate: each split part has at most 12 significant bits.
// Its four scalar products are exact in the declared normal/nonoverflow range.
fn cloudSplitProductResidual(a:f32,b:f32,product:f32)->f32 {
 let ah=bitcast<f32>(bitcast<u32>(a)&0xfffff000u);let al=a-ah;
 let bh=bitcast<f32>(bitcast<u32>(b)&0xfffff000u);let bl=b-bh;
 let error1=product-ah*bh;let error2=error1-al*bh;let error3=error2-ah*bl;
 return al*bl-error3;
}
fn cloudPairMultiply(a:vec2f,b:vec2f)->vec2f {
 let product=a.x*b.x;let error=cloudSplitProductResidual(a.x,b.x,product)+a.x*b.y+a.y*b.x+a.y*b.y;
 let high=product+error;return vec2f(high,error-(high-product));
}
