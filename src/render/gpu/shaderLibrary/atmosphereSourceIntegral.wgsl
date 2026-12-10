fn atm_sourceIntegral(extinction: vec3f, distance: f32) -> vec3f {
  let tau = extinction*distance;
  // Series avoids catastrophic cancellation and 0/0 at zero extinction.
  let series = distance*(vec3f(1.0)-tau*.5+tau*tau/6.0);
  let quotient = (vec3f(1.0)-exp(-tau))/max(extinction,vec3f(1.0e-30));
  return select(quotient, series, tau < vec3f(.001));
}
