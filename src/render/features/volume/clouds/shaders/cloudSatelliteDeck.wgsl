struct CloudDeckSample {
 density: vec4f,
 skyVisibility: f32,
}

// A column has one footprint from its condensation level to its top. The
// satellite envelope bounds the whole bank; the type field only lifts parts of it.
fn cloudSatelliteDeck(position:CloudPosition,point:CloudWorldPoint,weather:CloudWeatherSample,mip:f32)->CloudDeckSample {
 let profile=weather.density;
 let breakup=cloudGlobalMap.cleanup.w;
 if(breakup==0.0){return CloudDeckSample(profile,1.0);}
 let orbital=cloudOrbitalBody(profile,cloudOrbitalPattern(point.normal,mip,true));
 let farDensity=mix(profile,orbital,.95);
 let resolved=(1.0-smoothstep(.55,2.0,mip))*(1.0-smoothstep(6000.0,18000.0,cloudCoordinates.rows[1].w));
 if(resolved==0.0){return CloudDeckSample(mix(profile,farDensity,breakup),1.0);}

 let repeat=cloudCoordinates.rows[6].xyz*.15;
 let surfaceOffset=(cloudDetailDrift()-point.normal*point.height)*repeat;
 let foot=cloudOrdinaryPhase(position,repeat,cloudParameters.rows[14].xyz)+surfaceOffset;
 let region=textureSampleLevel(cloudShape,cloudLinear,foot,0).r;
 let cell=textureSampleLevel(cloudShape,cloudLinear,foot*2.0+vec3f(.31,.72,.19),0).r;
 let moist=smoothstep(.68,.89,region);
 // Project broad, rounded footprints on the spherical condensation surface.
 // Integer harmonics keep them continuous when the world-space phase wraps.
 let swell=sin(3.14159265*(foot*vec3f(7,6,9)+vec3f(.28,.54,.09)
  +vec3f(.19*moist,.24*cell,-.16*moist)));
 let radial=saturate(1.0-dot(swell*swell,vec3f(.35,.51,.47))/.62);
 let updraft=radial*(2.0-radial)*smoothstep(.75,.91,region);
 let h=weather.heightFraction.x;
 let shoulder=smoothstep(.69,.89,cell);
 let roof=.17+.055*moist+.075*shoulder+.35*updraft;

 // Advect the same three-dimensional boundary through both eye and sunlight
 // rays. Only the skin is corrugated; the interior remains optically connected.
 let aboveBase=point.height-cloudGlobalMap.lower.x;
 let lobeUv=foot*5.0+point.normal*aboveBase*(repeat*5.0)+vec3f(.14,.39,.72);
 let lobe=textureSampleLevel(cloudShape,cloudLinear,lobeUv,0).r;
 let billow=smoothstep(.68,.91,lobe);
 var edge=(billow-.50)*(.065+.15*updraft);
 if(cloudParameters.rows[22].x!=0.0 && mip<1.3){
  let detailUv=cloudOrdinaryPhase(position,cloudCoordinates.rows[7].xyz,
   cloudParameters.rows[16].xyz+cloudDetailDrift()*cloudCoordinates.rows[7].xyz);
  let detail=textureSampleLevel(cloudDetail,cloudLinear,detailUv,0).r;
  edge+=(detail-.72)*.10*(1.0-smoothstep(.45,1.3,mip));
 }
 let depth=roof+edge-h;
 let cap=smoothstep(-.012,.036,depth);
 let footprint=smoothstep(.035,.46,orbital.x);
 let root=orbital.x*(.36+.50*moist);
 let core=footprint*(.30+.70*billow)*smoothstep(0.0,.11,h);
 let low=mix(root,core,smoothstep(.08,.22,h))*cap;
 // An ordinary elevated liquid sheet becomes thick only in the same areas
 // that support deeper convection. Keep its own altitude and satellite coverage.
 let middleTop=.105+.17*updraft+.045*shoulder;
 let middle=orbital.y*(.42+.32*moist)*(1.0-smoothstep(middleTop-.054,middleTop+.012,weather.heightFraction.y));
 let nearDensity=vec4f(low,middle,orbital.zw);
 let coverAbove=smoothstep(.015,.19,depth)*smoothstep(.04,.45,orbital.x);
 let blend=resolved*breakup;
 return CloudDeckSample(mix(mix(profile,farDensity,breakup),nearDensity,blend),1.0-.45*coverAbove*blend);
}
