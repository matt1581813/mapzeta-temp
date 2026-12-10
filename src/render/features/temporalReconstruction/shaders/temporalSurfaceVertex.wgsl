fn temporalPreviousClip(localPosition:vec3f)->vec4f {
  let relativeOrigin=translateHighLowRelativeToEye(temporalSurface.previousAnchorHigh.xyz,temporalSurface.previousAnchorLow.xyz,temporalSurface.previousCameraHigh.xyz,temporalSurface.previousCameraLow.xyz);
  // Static terrain has no separate rigid linear transform. Preserve the original single projection and its arithmetic order.
  if(temporalSurface.parameters.w==0.0){return temporalSurface.previousRelativeViewProjection*vec4f(localPosition+relativeOrigin,1.0);}
  return temporalSurface.previousLinearViewProjection*vec4f(localPosition,0.0)+temporalSurface.previousRelativeViewProjection*vec4f(relativeOrigin,1.0);
}
