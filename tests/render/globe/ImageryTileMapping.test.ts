import { it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Rectangle, WebMercatorProjection } from '@cesium/core';
import { GeographicTilingScheme } from '../../../src/shared/tiling/GeographicTilingScheme.js';
import { WebMercatorTilingScheme } from '../../../src/shared/tiling/WebMercatorTilingScheme.js';
import { ImageryTileMapping } from '../../../src/render/globe/imagery/ImageryTileMapping.js';

interface OriginalCase {
  name: string;
  scheme: string;
  address: [number, number, number];
  base: boolean;
  sourceRectangle?: [number, number, number, number];
  layerRectangle?: [number, number, number, number];
  tileWidth?: number;
  minimumLevel?: number;
  maximumLevel?: number;
  minimumTerrainLevel?: number;
  maximumTerrainLevel?: number;
  geometricError: number;
  terrainRectangle: [number, number, number, number];
  created: boolean;
  mappings: unknown[];
}
const original = JSON.parse(readFileSync('tests/fixtures/imageryMapping/nativeMappings.json', 'utf8')) as {
  cases: OriginalCase[];
};
for (const item of original.cases) {
  it('original imagery mapping: ' + item.name, () => {
    const tilingScheme =
      item.scheme === 'geographic' ? new GeographicTilingScheme() : new WebMercatorTilingScheme();
    const mapper = new ImageryTileMapping(
      {
        tilingScheme,
        rectangle:
          item.sourceRectangle === undefined
            ? tilingScheme.rectangle
            : new Rectangle(...item.sourceRectangle),
        tileWidth: item.tileWidth ?? 256,
        minimumLevel: item.minimumLevel ?? 0,
        maximumLevel: item.maximumLevel,
      },
      {
        base: item.base,
        rectangle:
          item.layerRectangle === undefined ? Rectangle.MAX_VALUE : new Rectangle(...item.layerRectangle),
        minimumTerrainLevel: item.minimumTerrainLevel,
        maximumTerrainLevel: item.maximumTerrainLevel,
      }
    );
    const mappings = mapper.map({
      rectangle: new Rectangle(...item.terrainRectangle),
      level: item.address[2],
      geometricError: item.geometricError,
    });
    assert.deepEqual(mappings, item.mappings);
  });
}
it('imagery mapping ownership: results and caller rectangles remain independent across preparations', () => {
  const tilingScheme = new GeographicTilingScheme();
  const rectangle = Rectangle.clone(Rectangle.MAX_VALUE);
  const mapper = new ImageryTileMapping(
    { tilingScheme, rectangle, tileWidth: 256, minimumLevel: 0, maximumLevel: 0 },
    { base: true }
  );
  const terrain = tilingScheme.tileXYToRectangle(0, 0, 0);
  const first = mapper.map({ rectangle: terrain, level: 0, geometricError: 1 });
  const saved = structuredClone(first);
  rectangle.west = 0;
  mapper.map({ rectangle: tilingScheme.tileXYToRectangle(1, 0, 0), level: 0, geometricError: 1 });
  assert.deepEqual(first, saved);
  assert.deepEqual(mapper.map({ rectangle: terrain, level: 0, geometricError: 1 }), saved);
  assert.equal(terrain.west, -Math.PI);
});
it('imagery mapping layer coverage: an empty source/layer intersection has no demand', () => {
  const tilingScheme = new GeographicTilingScheme();
  const mapper = new ImageryTileMapping(
    {
      tilingScheme,
      rectangle: new Rectangle(-1, -0.5, -0.5, 0.5),
      tileWidth: 256,
      minimumLevel: 0,
      maximumLevel: 0,
    },
    { base: true, rectangle: new Rectangle(0.5, -0.5, 1, 0.5) }
  );
  assert.deepEqual(mapper.map({ rectangle: tilingScheme.rectangle, level: 0, geometricError: 1 }), []);
});
it('imagery mapping fallback: geographic ancestor transform maps child UV into its ready ancestor', () => {
  const tilingScheme = new GeographicTilingScheme();
  const mapper = new ImageryTileMapping(
    { tilingScheme, rectangle: tilingScheme.rectangle, tileWidth: 256, minimumLevel: 0, maximumLevel: 0 },
    { base: true }
  );
  assert.deepEqual(
    mapper.transform(new Rectangle(-Math.PI, 0, 0, Math.PI / 2), Rectangle.MAX_VALUE, false),
    [0, 0.5, 0.5, 0.5]
  );
});
it('imagery fallback converts a Mercator coverage edge to its geographic latitude when the ready parent was reprojected', () => {
  const tilingScheme = new WebMercatorTilingScheme();
  const mapper = new ImageryTileMapping(
    { tilingScheme, rectangle: tilingScheme.rectangle, tileWidth: 256, minimumLevel: 0, maximumLevel: 10 },
    { base: true }
  );
  const terrain = new Rectangle(0, 0, 1, Math.PI / 3);
  const halfLatitude = Math.PI / 6;
  const edge =
    WebMercatorProjection.geodeticLatitudeToMercatorAngle(halfLatitude) /
    WebMercatorProjection.geodeticLatitudeToMercatorAngle(Math.PI / 3);
  const target = {
    x: 0,
    y: 0,
    level: 2,
    rectangle: [0, 0, 1, Math.PI / 3] as const,
    textureCoordinateRectangle: [0.1, edge, 0.9, 1] as const,
    translationAndScale: [0, 0, 1, 1] as const,
    useWebMercatorT: true,
  };
  const fallback = mapper.mapReadyImage(terrain, target, terrain, false);
  assert.equal(fallback.useWebMercatorT, false);
  assert.ok(Math.abs(fallback.textureCoordinateRectangle[1] - 0.5) < 1e-15);
  assert.equal(fallback.textureCoordinateRectangle[3], 1);
  assert.equal(fallback.textureCoordinateRectangle[0], 0.1);
  assert.equal(fallback.textureCoordinateRectangle[2], 0.9);
  assert.deepEqual(fallback.translationAndScale, [0, 0, 1, 1]);
  assert.equal(target.textureCoordinateRectangle[1], edge);
});
it('imagery fallback keeps the original coverage mask identity when projection is unchanged', () => {
  const tilingScheme = new WebMercatorTilingScheme();
  const mapper = new ImageryTileMapping(
    { tilingScheme, rectangle: tilingScheme.rectangle, tileWidth: 256, minimumLevel: 0, maximumLevel: 10 },
    { base: true }
  );
  const terrain = new Rectangle(0, 0, 1, 1);
  const target = {
    x: 0,
    y: 0,
    level: 2,
    rectangle: [0, 0, 1, 1] as const,
    textureCoordinateRectangle: [0, 0, 1, 1] as const,
    translationAndScale: [0, 0, 1, 1] as const,
    useWebMercatorT: true,
  };
  assert.equal(
    mapper.mapReadyImage(terrain, target, terrain, true).textureCoordinateRectangle,
    target.textureCoordinateRectangle
  );
  assert.equal(
    mapper.mapReadyImage(terrain, { ...target, useWebMercatorT: false }, terrain, false)
      .textureCoordinateRectangle,
    target.textureCoordinateRectangle
  );
});
