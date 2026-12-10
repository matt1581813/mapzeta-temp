/** Resource-prepared indexed triangles, in glTF coordinates; no GPU handle crosses the resource boundary. */
export interface ModelGeometryData {
  readonly propertyTable?: import('./GltfProperties.js').GltfPropertyTable;
  readonly featureIds?: Uint32Array<ArrayBuffer>;
  readonly positions: Float32Array<ArrayBuffer>;
  readonly indices: Uint16Array<ArrayBuffer> | Uint32Array<ArrayBuffer>;
  readonly minimum: readonly [number, number, number];
  readonly maximum: readonly [number, number, number];
}
/** One active glTF node/primitive instance. Geographic placement and Cesium axis correction belong to the render consumer. */
export interface ModelDrawData {
  readonly sourceNode?: number;
  readonly sourceMesh?: number;
  readonly sourcePrimitive?: number;
  readonly nullFeatureId?: number;
  readonly metadata?: unknown;
  readonly geometry: number;
  readonly matrix: Float64Array<ArrayBuffer>;
  readonly color: readonly [number, number, number, number];
  readonly doubleSided: boolean;
}
/** Independently owned numeric geometry and instances for the admitted static opaque model slice. */
export interface ModelAssetData {
  readonly geometries: readonly ModelGeometryData[];
  readonly draws: readonly ModelDrawData[];
}
