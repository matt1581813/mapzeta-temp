/** Column-major View × model. Inputs and the distinct output slot all retain packed CPU doubles. */
export function writeModelProjection(
  view: Float64Array,
  model: Float64Array,
  destination: Float64Array
): void {
  for (let column = 0; column < 16; column += 4) {
    const x = model[column]!;
    const y = model[column + 1]!;
    const z = model[column + 2]!;
    const w = model[column + 3]!;
    for (let row = 0; row < 4; row++) {
      destination[column + row] =
        view[row]! * x + view[4 + row]! * y + view[8 + row]! * z + view[12 + row]! * w;
    }
  }
}
