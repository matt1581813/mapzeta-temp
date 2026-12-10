/**
 * @param value New external request priority; omission means zero and lower finite numbers execute first.
 * @returns Checked scalar.
 * @throws TypeError for nonnumeric/nonfinite input.
 */
export function readRequestPriority(value: unknown = undefined): number {
  if (value === undefined) {
    return 0;
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError('Request priority must be a finite number.');
  }
  return value;
}

/**
 * Recompute a canonical priority after its former minimum subscriber leaves or raises its value.
 * @internal
 * @param subscribers Nonempty remaining prepared owners; each priority is at least the former minimum.
 * @param previous Former minimum; finding another equal owner proves the answer without scanning the entire set.
 * @returns The best remaining scalar, without allocation or revalidation.
 */
export function minimumRequestPriority(
  subscribers: Iterable<{ readonly priority: number }>,
  previous: number
): number {
  let minimum = Infinity;
  for (const subscriber of subscribers) {
    if (subscriber.priority === previous) {
      return previous;
    }
    if (subscriber.priority < minimum) {
      minimum = subscriber.priority;
    }
  }
  return minimum;
}
