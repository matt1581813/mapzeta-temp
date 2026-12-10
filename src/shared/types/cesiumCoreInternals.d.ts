import '@cesium/core';

declare module '@cesium/core' {
  interface PerspectiveFrustum {
    /** Existing 0.1.0 native getter (Source/PerspectiveFrustum.js): 2*tan(fovy/2), omitted from the upstream declaration file. */
    readonly sseDenominator: number;
  }
}
