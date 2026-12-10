/** Mutable original Cesium EOP sample,retained by its actual computation consumer (Apache-2.0). */
export declare class EarthOrientationParametersSample {
    xPoleWander: number;
    yPoleWander: number;
    xPoleOffset: number;
    yPoleOffset: number;
    ut1MinusUtc: number;
    /**
     * @param xPoleWander Pole motion about X,radians.
     * @param yPoleWander Pole motion about Y,radians.
     * @param xPoleOffset Celestial pole X correction,radians.
     * @param yPoleOffset Celestial pole Y correction,radians.
     * @param ut1MinusUtc UT1 minus UTC,seconds.
     * @returns Sample storage; zero defaults support the explicit original NONE provider.
     */
    constructor(xPoleWander?: number, yPoleWander?: number, xPoleOffset?: number, yPoleOffset?: number, ut1MinusUtc?: number);
}
