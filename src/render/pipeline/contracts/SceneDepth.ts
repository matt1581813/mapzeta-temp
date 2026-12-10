/** Borrowed current native attachment, created once per actual depth generation. Its Backend/real borrowers own the lifetime. */
export interface SceneDepthSnapshot {
  readonly texture: GPUTexture;
  readonly view: GPUTextureView;
  readonly format: 'depth32float';
  readonly width: number;
  readonly height: number;
  readonly sampleCount: 1;
  readonly attachmentGeneration: number;
  readonly deviceGeneration: number;
}
