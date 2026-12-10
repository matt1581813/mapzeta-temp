/**
 * Wait for every started preparation before its owner can release shared inputs.
 * If several fail, propagate the original reason of the first rejected entry in input order.
 */
export async function waitForRenderPreparations(work: readonly (Promise<void> | undefined)[]): Promise<void> {
  const results = await Promise.allSettled(work);
  for (const result of results) {
    if (result.status === 'rejected') {
      throw result.reason;
    }
  }
}
