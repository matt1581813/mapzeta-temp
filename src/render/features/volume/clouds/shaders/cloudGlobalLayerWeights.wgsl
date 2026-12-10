fn cloudGlobalLayers(coverage:vec4f)->vec4f {
 let sceneCoverage=cloudGlobalMap.geometry.x;
 if(cloudGlobalMap.source.y==5.0){return coverage*min(2.0,sceneCoverage*2.5);}
 let g=coverage.x;
 // Layer 0: broad low marine stratocumulus / frontal deck (natural low profile).
 // Layer 1: deep convective storm cores — quadratic ramp rises smoothly ONLY in dense
 //          storm cores (no abrupt 2-tier cliff walls or extruded small-cloud towers).
 // Layer 2: delicate translucent high-altitude fibrous cirrus & storm anvil veil.
 let floor=max(.004,.11-sceneCoverage*.23);
 let low=pow(clamp((g-floor)/(1.0-floor),0.0,1.0),1.15);
 let t=smoothstep(.52,.98,g);
 let tower=t*t;
 let cirrus=smoothstep(.08,.55,g)*mix(.22,.68,smoothstep(.38,.86,g));
 return vec4f(low,tower,cirrus,0)*min(2.0,sceneCoverage*2.25);
}
