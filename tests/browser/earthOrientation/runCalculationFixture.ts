import type * as Core from '@cesium/core';
import type { AstronomyJsonLoader } from '@cesium/core';

type CoreValues = Pick<
  typeof Core,
  'EarthOrientationParameters' | 'Iau2006XysData' | 'IcrfFixedTransforms' | 'JulianDate' | 'Matrix3'
>;
/** Exercise actual calculation-package constructors in either real execution environment; expected matrices stay in the frozen STK data.
 * @param core Actual core exports from the built public module or this test's real Worker imports.
 * @param loader Execution-side production transport.
 * @param origin Actual local HTTP origin with deployed XYS and the unmodified original EOP table.
 * @param dates Independent original STK observation dates.
 * @returns Plain numeric matrices and actual ownership/result-reuse facts; no renderer is substituted.
 * @throws Native IO,production parser or calculation failure.
 */
export async function runCalculationFixture(
  core: CoreValues,
  loader: AstronomyJsonLoader,
  origin: string,
  dates: readonly string[]
): Promise<{
  matrices: number[][];
  unavailableInitially: boolean;
  resultReused: boolean;
  loadedChunks: number;
  eopProvided: boolean;
  preloadBoundaryReady: boolean;
}> {
  const eop = await core.EarthOrientationParameters.fromUrl(
    origin + '/testAssets/earthOrientation/EOP-2011-July.json',
    loader,
    { addNewLeapSeconds: false }
  );
  const xys = new core.Iau2006XysData(
    { xysFileUrlTemplate: origin + '/dist/assets/IAU2006_XYS/IAU2006_XYS_{0}.json' },
    loader
  );
  const transforms = new core.IcrfFixedTransforms({ iau2006XysData: xys, earthOrientationParameters: eop });
  try {
    const start = core.JulianDate.fromIso8601(dates[0]!);
    const stop = core.JulianDate.fromIso8601(dates[dates.length - 1]!);
    const result = new core.Matrix3();
    const unavailableInitially = transforms.computeIcrfToFixedMatrix(start, result) === undefined;
    await Promise.all([
      transforms.preloadIcrfFixed({ start, stop }),
      transforms.preloadIcrfFixed({ start, stop }),
    ]);
    const matrices: number[][] = [];
    let resultReused = true;
    for (const value of dates) {
      const matrix = transforms.computeIcrfToFixedMatrix(core.JulianDate.fromIso8601(value), result);
      resultReused &&= matrix === result;
      matrices.push(core.Matrix3.pack(matrix!, []));
    }
    await xys.preload(2443391, 43200, 2443391, 43200);
    const preloadBoundaryReady = xys.computeXysRadians(2443391, 43200) !== undefined;
    return {
      matrices,
      unavailableInitially,
      resultReused,
      loadedChunks: xys.revision,
      eopProvided: eop.hasData,
      preloadBoundaryReady,
    };
  } finally {
    xys.destroy();
  }
}
