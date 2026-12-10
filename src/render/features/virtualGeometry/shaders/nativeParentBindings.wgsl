@group(0) @binding(1) var<storage, read_write> bounds: array<vec4u>;
@group(0) @binding(2) var<storage, read> placements: array<Placement>;
@group(0) @binding(3) var<storage, read> projections: array<mat4x4f>;
@group(0) @binding(4) var<uniform> view: View;
@group(0) @binding(5) var<storage, read> selectedEpochs: array<u32>;
struct Cut { previous: u32, current: u32, parentBase: u32, pageCount: u32 }
@group(0) @binding(6) var<uniform> cut: Cut;
