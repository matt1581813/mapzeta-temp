fn atm_inverseReinhard(linear:vec3f)->vec3f {return linear/max(vec3f(1.0)-linear,vec3f(1.0e-6));}
