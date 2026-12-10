/** Original Cesium mutable IAU2006 X/Y/s sample (Apache-2.0); a consumer may retain one result across all queries. */
export class Iau2006XysSample {
  /**
   * @param x Celestial intermediate pole X,radians.
   * @param y Celestial intermediate pole Y,radians.
   * @param s CIO locator,radians.
   * @returns Numeric sample storage,with explicit zero defaults.
   */
  constructor(
    public x = 0,
    public y = 0,
    public s = 0
  ) {}
}
