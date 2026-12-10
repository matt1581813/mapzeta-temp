// The unresolved column is parameterized by geometric thickness (m) and vertical optical depth.
fn planetColumnProfile(coverage:f32)->vec2f {
 let filled=smoothstep(.105,.74,coverage);
 return vec2f(360.+680.*filled,4.8*filled*filled*cloudGlobalMap.densityScale);
}

