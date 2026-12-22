export interface BasisKtx2FileInstance {
  isValid(): boolean;
  close(): void;
  delete(): void;
  getWidth(): number;
  getHeight(): number;
  getFaces(): number;
  getLayers(): number;
  getLevels(): number;
  isUASTC(): boolean;
  isETC1S(): boolean;
  isHDR(): boolean;
  isHDR4x4(): boolean;
  isHDR6x6(): boolean;
  isSRGB(): boolean;
  getHasAlpha(): boolean;
  getImageTranscodedSizeInBytes(
    levelIndex: number,
    layerIndex: number,
    faceIndex: number,
    format: number
  ): number;
  startTranscoding(): number;
  transcodeImage(
    dst: Uint8Array,
    levelIndex: number,
    layerIndex: number,
    faceIndex: number,
    format: number,
    getAlphaForOpaqueFormats: number,
    channel0: number,
    channel1: number
  ): number;
}

export interface BasisModule {
  initializeBasis(): void;
  KTX2File: new (data: Uint8Array) => BasisKtx2FileInstance;
  transcoder_texture_format: {
    readonly cTFETC1_RGB: { readonly value: number };
    readonly cTFETC2_RGBA: { readonly value: number };
    readonly cTFBC1_RGB: { readonly value: number };
    readonly cTFBC4_R: { readonly value: number };
    readonly cTFBC5_RG: { readonly value: number };
    readonly cTFBC7_RGBA: { readonly value: number };
    readonly cTFBC6H: { readonly value: number };
    readonly cTFASTC_4x4_RGBA: { readonly value: number };
    readonly cTFASTC_HDR_4x4_RGBA: { readonly value: number };
    readonly cTFASTC_HDR_6x6_RGBA: { readonly value: number };
    readonly cTFETC2_EAC_R11: { readonly value: number };
    readonly cTFETC2_EAC_RG11: { readonly value: number };
    readonly cTFRGBA32: { readonly value: number };
    readonly cTFRGBA_HALF: { readonly value: number };
  };
}

export interface BasisModuleInitOptions {
  readonly wasmBinary?: ArrayBuffer | Uint8Array;
  readonly locateFile?: (path: string, prefix: string) => string;
  readonly instantiateWasm?: (
    imports: WebAssembly.Imports,
    receiveInstance: (instance: WebAssembly.Instance) => void
  ) => Record<string, never>;
}

declare const BASIS: (options?: BasisModuleInitOptions) => Promise<BasisModule>;
export default BASIS;
