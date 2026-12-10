import { Matrix4 } from '../../upstream/index.js';
/** Independent Float64 eight-phase projection calculation. Rendering/submit ownership is deliberately outside this math package. */
export declare class ProjectionJitter {
    readonly projection: Matrix4;
    readonly inverseProjection: Matrix4;
    readonly pixels: Float64Array<ArrayBuffer>;
    readonly uv: Float64Array<ArrayBuffer>;
    readonly width: number;
    readonly height: number;
    private _index;
    private _revision;
    /**
     * @param extent Positive integer physical pixel width/height for this fixed projection extent.
     * @throws RangeError for an invalid extent at this creation boundary.
     */
    constructor(extent: {
        readonly width: number;
        readonly height: number;
    });
    /** Current fixed phase in [0,7]; calculation alone does not advance it. */
    get index(): number;
    /** Preparation revision for mutable result consumers; not a frame or submit counter. */
    get revision(): number;
    /** Apply the selected sample to retained private projection/inverse workspaces.
     * @param projection Already prepared base projection,never mutated.
     * @param inverseProjection Matching base inverse,never mutated.
     * @returns No value; pixels/uv/projection/inverseProjection keep their original identity and Float64 precision.
     * @throws No configuration/shape error; callers supply matrices from their admitted projection owner.
     */
    prepare(projection: Matrix4, inverseProjection: Matrix4): void;
    /** Left-multiply a clip-space matrix by the prepared XY offset,leaving Z/W and the caller's input unchanged.
     * @param source Prepared base projection or view-projection matrix.
     * @param result Caller-owned destination; may alias source.
     * @returns The same result object,without allocation or a public-Camera mutation.
     * @throws No validation error; source/result have the original Matrix4 numeric contract.
     */
    applyToClipMatrix(source: Matrix4, result: Matrix4): Matrix4;
    /** Right-multiply a matching inverse by inverse clip translation; no generic matrix inversion is required.
     * @param source Prepared inverse projection or inverse view-projection matrix.
     * @param result Caller-owned destination; may alias source.
     * @returns The same result object,without allocating or narrowing numeric values.
     * @throws No validation error; source/result have the original Matrix4 numeric contract.
     */
    applyToInverseClipMatrix(source: Matrix4, result: Matrix4): Matrix4;
    /**
     * @returns No value; the execution owner chooses when a successful operation advances to the next phase.
     */
    advance(): void;
    /**
     * @returns No value; restart the fixed pattern after an explicit discontinuity.
     */
    reset(): void;
}
