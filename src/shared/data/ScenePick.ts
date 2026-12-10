export interface ScenePickResult {
  readonly modelId: number;
  readonly kind: 'gltf' | 'mztt';
  readonly sourceNode?: number;
  readonly sourceMesh?: number;
  readonly sourcePrimitive?: number;
  readonly featureId?: number | bigint;
  readonly metadata?: unknown;
  readonly component?: number;
  readonly geometry?: number;
  readonly page?: number;
  readonly cluster?: number;
  readonly triangle?: number;
  readonly clusterVertex?: number;
}
