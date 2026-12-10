struct Parameters {
  inputIndex: u32,
  outputIndex: u32,
  frameValue: u32,
  reserved: u32,
}
@group(0) @binding(0) var<storage, read> inputValues: array<u32>;
@group(0) @binding(1) var<storage, read_write> outputValues: array<u32>;
@group(0) @binding(2) var<uniform> parameters: Parameters;

@compute @workgroup_size(1)
fn main() {
  outputValues[parameters.outputIndex] = inputValues[parameters.inputIndex] + parameters.frameValue;
}
