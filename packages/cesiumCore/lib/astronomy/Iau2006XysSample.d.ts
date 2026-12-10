/** Original Cesium mutable IAU2006 X/Y/s sample (Apache-2.0); a consumer may retain one result across all queries. */
export declare class Iau2006XysSample {
    x: number;
    y: number;
    s: number;
    /**
     * @param x Celestial intermediate pole X,radians.
     * @param y Celestial intermediate pole Y,radians.
     * @param s CIO locator,radians.
     * @returns Numeric sample storage,with explicit zero defaults.
     */
    constructor(x?: number, y?: number, s?: number);
}
