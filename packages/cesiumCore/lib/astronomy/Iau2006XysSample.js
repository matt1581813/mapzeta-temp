/** Original Cesium mutable IAU2006 X/Y/s sample (Apache-2.0); a consumer may retain one result across all queries. */
export class Iau2006XysSample {
    x;
    y;
    s;
    /**
     * @param x Celestial intermediate pole X,radians.
     * @param y Celestial intermediate pole Y,radians.
     * @param s CIO locator,radians.
     * @returns Numeric sample storage,with explicit zero defaults.
     */
    constructor(x = 0, y = 0, s = 0) {
        this.x = x;
        this.y = y;
        this.s = s;
    }
}
