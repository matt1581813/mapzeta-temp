// MapZeta tile precomposite raster (frozen plan artifacts/migration/imageryTilePrecomposite).
// The tile's own triangles are rasterized in tile-UV space, so each composite texel receives the same
// barycentric UV/Mercator-T interpolation as the on-screen surface fragment at that tile coordinate.
// v=1 maps to texel row 0; the display shader samples (u, 1-v).
struct VertexOutput { @builtin(position) position:vec4f, @location(0) textureCoordinates:vec3f, }
@vertex fn main(@location(1) textureCoordinates:vec3f)->VertexOutput {
    var output:VertexOutput;
    output.position=vec4f(textureCoordinates.xy*2.0-1.0,0.0,1.0);
    output.textureCoordinates=textureCoordinates;
    return output;
}
