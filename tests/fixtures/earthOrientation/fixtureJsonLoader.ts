import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

/** External file/network boundary for independent original CPU specs; all parsing/interpolation/transforms use production code. */
export const fixtureJsonLoader = {
  /**
   * @param url Original EOP or XYS fixture URL.
   * @returns Original unmodified JSON bytes parsed as unknown.
   * @throws Real filesystem/JSON failure,including the original deliberately missing EOP file.
   */
  async loadJson(url: string): Promise<unknown> {
    const name = url.slice(url.lastIndexOf('/') + 1);
    const directory = name.startsWith('IAU2006_XYS_') ? 'xys' : 'fixtures';
    return JSON.parse(
      await readFile(resolve('artifacts/migration/earthOrientation/reference', directory, name), 'utf8')
    ) as unknown;
  },
};
/** Original async CPU polling contract,with a finite native timer deadline; it does not drive any Scene frame.
 * @param predicate Actual production data-ready query.
 * @returns Resolution after genuine loader completion.
 * @throws Predicate failure or five-second fixture deadline.
 */
export async function pollToPromise(predicate: () => boolean): Promise<void> {
  const deadline = performance.now() + 5000;
  while (!predicate()) {
    if (performance.now() > deadline) {
      throw new Error('Original Earth orientation fixture timed out.');
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 1));
  }
}
