import {
  EarthOrientationParameters,
  Iau2006XysData,
  IcrfFixedTransforms,
  JulianDate,
  Matrix3,
} from '@cesium/core';
import { ResourceClient } from '../../../src/render/resources/ResourceClient.js';
import { ResourceAstronomyJsonLoader } from '../../../src/render/resources/ResourceAstronomyJsonLoader.js';
import { runCalculationFixture } from './runCalculationFixture.js';

interface TestScope {
  onmessage:
    ((event: MessageEvent<{ port: MessagePort; origin: string; dates: readonly string[] }>) => void) | null;
  postMessage(value: unknown): void;
  close(): void;
}
const scope = self as unknown as TestScope;
/** Test-only direct consumer: actual Resource Worker and core calculations; no new scene presentation or frame driver. */
scope.onmessage = async (event) => {
  let client: ResourceClient | undefined;
  try {
    client = await ResourceClient.connect(event.data.port);
    const result = await runCalculationFixture(
      { EarthOrientationParameters, Iau2006XysData, IcrfFixedTransforms, JulianDate, Matrix3 },
      new ResourceAstronomyJsonLoader(client),
      event.data.origin,
      event.data.dates
    );
    scope.postMessage({ type: 'result', result, diagnostics: client.diagnostics });
  } catch (error) {
    scope.postMessage({ type: 'failure', message: error instanceof Error ? error.stack : String(error) });
  } finally {
    client?.destroy();
    scope.close();
  }
};
