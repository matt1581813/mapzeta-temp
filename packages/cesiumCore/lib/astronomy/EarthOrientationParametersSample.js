/** Mutable original Cesium EOP sample,retained by its actual computation consumer (Apache-2.0). */
export class EarthOrientationParametersSample {
    xPoleWander;
    yPoleWander;
    xPoleOffset;
    yPoleOffset;
    ut1MinusUtc;
    /**
     * @param xPoleWander Pole motion about X,radians.
     * @param yPoleWander Pole motion about Y,radians.
     * @param xPoleOffset Celestial pole X correction,radians.
     * @param yPoleOffset Celestial pole Y correction,radians.
     * @param ut1MinusUtc UT1 minus UTC,seconds.
     * @returns Sample storage; zero defaults support the explicit original NONE provider.
     */
    constructor(xPoleWander = 0, yPoleWander = 0, xPoleOffset = 0, yPoleOffset = 0, ut1MinusUtc = 0) {
        this.xPoleWander = xPoleWander;
        this.yPoleWander = yPoleWander;
        this.xPoleOffset = xPoleOffset;
        this.yPoleOffset = yPoleOffset;
        this.ut1MinusUtc = ut1MinusUtc;
    }
}
