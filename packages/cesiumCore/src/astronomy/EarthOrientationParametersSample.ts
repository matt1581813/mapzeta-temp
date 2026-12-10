/** Mutable original Cesium EOP sample,retained by its actual computation consumer (Apache-2.0). */
export class EarthOrientationParametersSample {
  /**
   * @param xPoleWander Pole motion about X,radians.
   * @param yPoleWander Pole motion about Y,radians.
   * @param xPoleOffset Celestial pole X correction,radians.
   * @param yPoleOffset Celestial pole Y correction,radians.
   * @param ut1MinusUtc UT1 minus UTC,seconds.
   * @returns Sample storage; zero defaults support the explicit original NONE provider.
   */
  constructor(
    public xPoleWander = 0,
    public yPoleWander = 0,
    public xPoleOffset = 0,
    public yPoleOffset = 0,
    public ut1MinusUtc = 0
  ) {}
}
