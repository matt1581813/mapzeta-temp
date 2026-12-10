/** Specialize physical WGSL once during pipeline preparation.
 * @param source Feature vertex source with an optional terrain-normal input marker.
 * @returns Source consuming prepared ECEF normals at vertex location 2.
 */
export function prepareTerrainNormalVertex(source: string): string {
  return source
    .replace('/*TERRAIN_NORMAL_INPUT*/', ', @location(2) terrainNormal:vec3f')
    .replace('normalize(out.positionWC*naturalLighting.normalScale.xyz)', 'terrainNormal');
}
