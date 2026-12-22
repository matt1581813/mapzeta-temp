// Low uses4 and standard/high8 nodes per clipped volume cell. Sky uses3/3/5
// cells, retaining its original12/24/40 total source evaluations. Specialize at
// pipeline preparation,never inspect stable quality configuration per frame.
override ATM_VOLUME_STEPS:u32=8u;
const ATM_GAUSS2=array<vec2f,2>(
  vec2f(0.2113248654051871,0.5),
  vec2f(0.7886751345948129,0.5)
);
const ATM_GAUSS4=array<vec2f,4>(
  vec2f(0.0694318442029737,0.173927422568727),
  vec2f(0.330009478207572,0.326072577431273),
  vec2f(0.669990521792428,0.326072577431273),
  vec2f(0.930568155797026,0.173927422568727)
);
const ATM_GAUSS8=array<vec2f,8>(
  vec2f(0.0198550717512319,0.0506142681451881),
  vec2f(0.101666761293187,0.111190517226687),
  vec2f(0.237233795041836,0.156853322938944),
  vec2f(0.408282678752175,0.181341891689181),
  vec2f(0.591717321247825,0.181341891689181),
  vec2f(0.762766204958164,0.156853322938944),
  vec2f(0.898333238706813,0.111190517226687),
  vec2f(0.980144928248768,0.0506142681451881)
);

// Orbital depth cells can contain the entire thin atmosphere. Uniform midpoint
// samples then miss the dense ground end by a phase-dependent amount. Integrate
// each clipped cell with the same number of Gauss-Legendre source evaluations;
// keep cumulative transport,ground clipping and empty-cell reuse unchanged.
fn atm_volumeIntegrationNode(index:u32)->vec2f {
  if(ATM_VOLUME_STEPS==4u){return ATM_GAUSS4[index];}
  return ATM_GAUSS8[index];
}
