# Local Cesium calculation package

`@cesium/core@0.1.0-mapzeta.3` is a private, locally maintained derivative of the official Apache-2.0 `@cesium/core@0.1.0`. It is not an official Cesium release. The package keeps the original math constructor and `FixedFrameTransforms` identities.

`upstream/Source/` and `upstream/index.js` retain the installed official package bytes. `upstream/declarations.d.ts` is the original declaration source; the build removes its ambient module envelope to generate an external-module declaration without changing the type bodies. Input hashes and migration origins are in `provenance.json`.

`src/astronomy/` adds the accepted Cesium Simon1994 Sun/Moon ephemeris, IAU2000 lunar axes, original TEME/pseudo-fixed transform, and the EOP/XYS/ICRF calculations under verification. CPU dates, vectors and matrices remain double precision. The extension does not implement satellite propagation, TLE/OMM ingestion, or SGP4.

Astronomy tables take an explicit `AstronomyJsonLoader` capability. The package does not import DOM, fetch, a Scene/Resource Worker, GPU code, or a MapZeta execution module. `Assets/IAU2006_XYS/` contains the frozen original XYS chunks. Applications deploy these assets and supply real EOP for their observation date range. The default zero-EOP model is not observed Earth orientation data.

Local ingestion/readiness repairs preserve the original numerical query kernel: validate the complete EOP table before publishing leap-second changes, and preload the actual interpolation window across an XYS file boundary. Original STK values and 1e-14 rotation tolerances remain unchanged. These repairs and original extraction identities are recorded in `provenance.json`.

From the MapZeta root, rebuild with `npm run build:core`. A package-local build uses `npm run build` in this folder after installing its compiler dependency. Packaged ESM/declarations live in `lib/` and are reproducible from `src/`; source tests remain in the parent project's original-assertion suite. No package publication is authorized.

`ProjectionJitter` in `src/projection/` supplies the original fixed eight-phase Halton(2,3), Float64 clip/inverse math and reusable Matrix4 outputs. Its positive physical extent is admitted at construction. `prepare(baseProjection,baseInverse)` consumes prepared matrices that do not alias the retained output fields; it never advances the phase. `applyToClipMatrix` and `applyToInverseClipMatrix` support explicit caller-owned or in-place destinations. `advance()` and `reset()` are pure sequence operations; the application owns successful-submit policy. No Camera,frame loop,Worker or GPU object is imported.
