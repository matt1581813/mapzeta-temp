export interface ScenePickResult {
  readonly modelId: number;
  readonly kind: 'gltf' | 'mztt' | 'fracture';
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
  readonly fractureId?: number;
  readonly pieceId?: number;
  readonly fractureLevel?: number;
  readonly surfaceKind?: 'exterior' | 'interior';
}
