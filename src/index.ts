export type {
  TerrainRgbOptions,
  TerrainRgbConfiguration,
  TerrainCacheOptions,
  TerrainCacheConfiguration,
} from './shared/terrain/TerrainRgb.js';
export {
  MAPBOX_TERRAIN_RGB_ENCODING,
  TERRARIUM_TERRAIN_RGB_ENCODING,
  MILLIMETER_TERRAIN_RGB_ENCODING,
} from './shared/terrain/TerrainHeightEncoding.js';
export type {
  TerrainHeightEncodingKind,
  TerrainRgb24EncodingOptions,
  TerrainRgba32EncodingOptions,
  TerrainFloat32EncodingOptions,
  TerrainHeightEncodingOptions,
  TerrainHeightEncoding,
} from './shared/terrain/TerrainHeightEncoding.js';
export type {
  GlobalHeightfieldDescriptor,
  TerrainHeightGridData,
  BareTerrainHeightfieldStatistics,
} from './shared/heightfield/HeightfieldContract.js';
export { TerrainRgbProvider } from './main/terrain/TerrainRgbProvider.js';
export type { TerrainRgbProviderOptions } from './main/terrain/TerrainRgbProvider.js';
export { QuantizedMeshProvider } from './main/terrain/QuantizedMeshProvider.js';
export type {
  QuantizedMeshProviderOptions,
  CesiumIonTerrainOptions,
  CesiumIonAttribution,
} from './main/terrain/QuantizedMeshProvider.js';
export {
  EngineeringTerrainPatch,
  addEngineeringTerrainPatch,
  computeEngineeringTerrainMatrix,
} from './main/terrain/EngineeringTerrainPatch.js';
export type {
  EngineeringTerrainOrigin,
  EngineeringTerrainPatchOptions,
} from './main/terrain/EngineeringTerrainPatch.js';
export {
  compileEngineeringTinToMzn,
  parseObjToEngineeringTin,
  parseLandXmlToEngineeringTin,
} from './shared/terrain/buildEngineeringTinMzn.js';
export type {
  EngineeringTinInput,
  CompiledEngineeringTinMzn,
  ParsedLandXmlTin,
} from './shared/terrain/buildEngineeringTinMzn.js';
export type {
  QuantizedMeshOptions,
  QuantizedMeshConfiguration,
  QuantizedMeshLayerMetadata,
  QuantizedMeshTileMetadata,
  TerrainSourceConfiguration,
} from './shared/terrain/QuantizedMesh.js';
export type { TerrainNormalMode } from './shared/terrain/TerrainMeshData.js';
export type {
  TerrainNaniteOptions,
  TerrainNaniteConfiguration,
  TerrainNaniteDebugMode,
  TerrainNaniteTinMode,
  TerrainNaniteActiveMode,
  TerrainNaniteStatistics,
} from './shared/terrain/TerrainNaniteContract.js';
export {
  DEFAULT_VERTICAL_EXAGGERATION,
  DEFAULT_VERTICAL_EXAGGERATION_RELATIVE_HEIGHT,
  DEFAULT_TERRAIN_MODIFICATIONS_CONFIGURATION,
  DEFAULT_TERRAIN_UNDERWATER_CONFIGURATION,
  applyVerticalExaggeration,
  exaggerateHeightRange,
} from './shared/terrain/TerrainSurfaceModifiers.js';
export type {
  TerrainModificationKind,
  TerrainExcavateMode,
  TerrainHeightStampMode,
  TerrainModificationRegion,
  TerrainHeightStamp,
  TerrainModificationsOptions,
  TerrainModificationsConfiguration,
  TerrainUnderwaterOptions,
  TerrainUnderwaterConfiguration,
} from './shared/terrain/TerrainSurfaceModifiers.js';
export { TileAvailability } from './shared/terrain/TileAvailability.js';
export type { TileAvailabilityRange } from './shared/terrain/TileAvailability.js';
export { GeographicTilingScheme } from './shared/tiling/GeographicTilingScheme.js';
export { WebMercatorTilingScheme } from './shared/tiling/WebMercatorTilingScheme.js';
export type { TilingScheme } from './shared/tiling/TilingScheme.js';
export { Viewer } from './main/Viewer.js';
export { CameraControllerHandle } from './main/CameraControllerHandle.js';
export type {
  CameraControllerConfiguration,
  CameraControllerPatch,
} from './shared/protocol/CameraInputProtocol.js';
export type { ViewerOptions } from './main/parseViewerOptions.js';
export type {
  SceneSnapshot,
  RenderLoopConfiguration,
  NaniteDrawSample,
} from './shared/protocol/SceneProtocol.js';
export type { ScenePickResult } from './shared/data/ScenePick.js';
export type { SceneHandle } from './main/SceneHandle.js';
export type {
  HomogeneousVolumeOptions,
  HomogeneousVolumeConfiguration,
} from './shared/volume/HomogeneousVolume.js';
export {
  cloudPresets,
  defaultCloudConfiguration,
  defaultCloudHighLayer,
  defaultCloudMidLayer,
  resolveCloudQualityProfile,
} from './shared/volume/Clouds.js';
export type {
  CloudPresetId,
  CloudQuality,
  CloudQualityProfile,
  CloudParameters,
  CloudOptions,
  CloudConfiguration,
  CloudMidLayerConfiguration,
  CloudMidLayerOptions,
  CloudHighLayerConfiguration,
  CloudHighLayerOptions,
} from './shared/volume/Clouds.js';
export {
  cloudShellAtlasCatalog,
  midCloudSpecies,
  midCloudSpeciesList,
  highCloudSpecies,
  highCloudSpeciesList,
} from './shared/volume/CloudShellCatalog.js';
export type {
  CloudShellBand,
  CloudShellKernel,
  CloudShellAtlasId,
  CloudShellAtlasMeta,
  CloudMidType,
  CloudHighType,
  CloudShellSpeciesSpec,
} from './shared/volume/CloudShellCatalog.js';
export {
  MAX_LOCAL_FOG_VOLUMES,
  defaultVolumetricTyndallConfiguration,
  defaultVolumetricFogConfiguration,
  resolveVolumetricFroxelProfile,
} from './shared/volume/VolumetricFog.js';
export type {
  VolumetricFogQuality,
  LocalFogVolumeOptions,
  LocalFogVolumeConfiguration,
  VolumetricTyndallOptions,
  VolumetricTyndallConfiguration,
  VolumetricFogOptions,
  VolumetricFogConfiguration,
  VolumetricFroxelProfile,
} from './shared/volume/VolumetricFog.js';
export type {
  EnvironmentOptions,
  EnvironmentLightOptions,
  EnvironmentSnapshot,
  EnvironmentConfigurationSnapshot,
} from './shared/environment/EnvironmentConfiguration.js';
export type {
  CelestialHaloOptions,
  CelestialHaloConfiguration,
  SunOptions,
  MoonOptions,
  SunConfiguration,
  MoonConfiguration,
} from './shared/environment/CelestialConfiguration.js';
export type {
  AtmosphereOptions,
  AtmosphereParameters,
  AtmosphereColor,
  AtmosphereQualityId,
} from './shared/environment/AtmosphereTypes.js';
export type { NaturalLightingOptions } from './shared/environment/NaturalLightingConfiguration.js';
export type {
  WorkerTaskModule,
  WorkerTaskReference,
  WorkerTaskModuleRegistration,
  WorkerTaskScene,
} from './shared/protocol/FrameTaskProtocol.js';
export type { MainFrameTask } from './main/tasks/FrameTaskBinding.js';
export type { ClockHandle } from './main/ClockHandle.js';
export { Timeline } from '../widgets/Source/Timeline/Timeline.js';
export { TimelineTrack } from '../widgets/Source/Timeline/TimelineTrack.js';
export { TimelineHighlightRange } from '../widgets/Source/Timeline/TimelineHighlightRange.js';
export type { TimelineTimeEvent, TimelineZoomEvent } from '../widgets/Source/Timeline/Timeline.js';
export type { ClockEvent, ClockListener } from './main/clock/ClockEventDispatcher.js';
export type { ClockDate, ClockConfiguration, ClockState } from './shared/protocol/ClockProtocol.js';
export type { CameraHandle } from './main/CameraHandle.js';
export type { SceneAssetLoader, NaniteAssetOptions } from './main/SceneAssetLoader.js';
export type { GltfAssetOptions } from './shared/assets/GltfAsset.js';
export type { TilesetAssetOptions } from './shared/assets/TilesetAsset.js';
export type { AssetLoaderOptions } from './shared/assets/AssetLoaderOptions.js';
export type { ModelHandle } from './main/ModelHandle.js';
export type { ModelCollectionHandle } from './main/ModelCollectionHandle.js';
export type { FeatureTransformProgramHandle } from './main/FeatureTransformProgramHandle.js';
export type { ModelOptions, ModelSnapshot, ModelTransformPatch } from './shared/protocol/ModelProtocol.js';
export {
  FEATURE_MATERIAL_UNKNOWN,
  FEATURE_MATERIAL_OPAQUE,
  FEATURE_MATERIAL_MASKED,
  FEATURE_MATERIAL_TRANSLUCENT,
  FEATURE_MATERIAL_MIXED,
} from './shared/protocol/FeatureTransformProgramProtocol.js';
export type {
  FeatureMaterialClass,
  FeatureTransformProgramMode,
  FeatureTransformSleepState,
  FeatureTransformProgramRuntimeSnapshot,
  FeatureTransformUniformType,
  FeatureTransformUniformValue,
  FeatureBoundsPolicy,
  NormalizedFeatureBoundsPolicy,
  FeatureTransformProgramOptions,
} from './shared/protocol/FeatureTransformProgramProtocol.js';
export type {
  FracturePattern,
  ResolvedFracturePattern,
  FractureSurfaceKind,
  FractureSleepState,
  FracturePhysicsBackendMode,
  FeatureFractureOptions,
  FeatureFractureResult,
  FeatureFractureRuntimeSnapshot,
} from './shared/protocol/FeatureFractureProtocol.js';
export {
  DESTRUCTION_MATERIAL_KINDS,
  RESOLVED_DESTRUCTION_MATERIALS,
  DESTRUCTION_MATERIAL_PRESETS,
  getDestructionMaterialPreset,
  resolveDestructionMaterial,
} from './shared/destruction/DestructionMaterialPresets.js';
export type {
  DestructionMaterialKind,
  ResolvedDestructionMaterial,
  DestructionMaterialPreset,
} from './shared/destruction/DestructionMaterialPresets.js';
export { MaterialPhysicsRegistryHandle } from './main/physics/MaterialPhysicsRegistryHandle.js';
export type { MaterialPhysicsChangeListener } from './main/physics/MaterialPhysicsRegistryHandle.js';
export {
  RIGID_BODY_PHYSICS_DOMAIN,
  isValidMaterialPhysicsDomain,
  readMaterialPhysicsRef,
  readModelMaterialPhysicsAssignment,
  readModelFeatureMaterialPhysicsEntries,
} from './shared/physics/MaterialPhysicsProtocol.js';
export type {
  MaterialPhysicsDomain,
  RigidBodyMaterialPhysicsProperties,
  RigidBodyMaterialPhysicsOverrides,
  RigidBodyMaterialPhysicsDefinition,
  RigidBodyMaterialPhysicsPatch,
  RigidBodyMaterialPhysicsSnapshot,
  MaterialPhysicsDefinition,
  MaterialPhysicsPatch,
  MaterialPhysicsSnapshot,
  MaterialPhysicsDomainPreset,
  MaterialPhysicsDomainSyncState,
  MaterialPhysicsDomainRegistration,
  MaterialPhysicsDomainInfo,
  MaterialPhysicsDomainHandle,
  MaterialPhysicsListFilter,
  InlineMaterialPhysics,
  MaterialPhysicsRef,
  ModelMaterialPhysicsAssignment,
  ModelFeatureMaterialPhysicsEntry,
  ModelMaterialPhysicsSnapshot,
  NormalizedMaterialPhysicsRef,
  NormalizedModelMaterialPhysicsAssignment,
  NormalizedModelFeatureMaterialPhysicsEntry,
} from './shared/physics/MaterialPhysicsProtocol.js';
export {
  BUILTIN_DESTRUCTION_MATERIAL_IDS,
  BUILTIN_DESTRUCTION_MATERIALS,
  GPU_DESTRUCTION_MATERIAL_MAX_SLOTS,
  deriveDestructionPhysics,
  isBuiltinDestructionMaterialId,
  isValidDestructionMaterialId,
  isValidDestructionMaterialSelector,
  readDestructionMaterialDefinition,
  readDestructionMaterialPatch,
  readDestructionMaterialBindingRule,
  readDestructionMaterialProfile,
} from './shared/destruction/DestructionMaterialProtocol.js';
export type {
  BuiltinDestructionMaterialId,
  DestructionMaterialId,
  DestructionMaterialSelector,
  DestructionFractureType,
  DestructionMaterialProperties,
  DestructionMaterialOverrides,
  DestructionMaterialDefinition,
  DestructionMaterialPatch,
  DestructionMaterialSnapshot,
  DestructionMaterialBindingTarget,
  DestructionMaterialBindingRule,
  SerializedDestructionMaterialBindingRule,
  DestructionMaterialProfileJson,
  DestructionMaterialChangeEvent,
  DestructionGeometryMetrics,
  DestructionEnvironmentMetrics,
  DerivedDestructionPhysics,
} from './shared/destruction/DestructionMaterialProtocol.js';
export type {
  DestructionMaterialRegistryHandle,
  DestructionMaterialChangeListener,
} from './main/destruction/DestructionMaterialRegistryHandle.js';
export type {
  PhysicsFieldKind,
  PhysicsFieldFalloff,
  PhysicsFieldCenterSpace,
  PhysicsFieldOptions,
  ImpactFractureOptions,
} from './shared/fields/FieldTypes.js';
export type {
  DestructionVolumeShape,
  DestructionMaterialFilter,
  DestructionCenterSpace,
  DestructionVolumeQueryOptions,
  SpatialFeatureCandidate,
  BatchFractureVolumeOptions,
  BatchFractureVolumeResult,
} from './shared/destruction/DestructionVolumeProtocol.js';
export {
  getTornadoEfRating,
  deriveTornadoPhysicsFromWindSpeed,
  readMassDestructionOptions,
  readMassDestructionRuntimePatch,
} from './shared/destruction/MassDestructionProtocol.js';
export type {
  TornadoEfRating,
  DerivedTornadoPhysics,
  DestructionGranularity,
  MassDestructionMaterialFilter,
  MassDestructionScope,
  MassDetachmentMode,
  MassDestructionEffectKind,
  MassDestructionTargetOptions,
  MassDestructionDetachmentOptions,
  MassDestructionPhysicsOptions,
  MassDestructionShatterOptions,
  MassDestructionStreamlineOptions,
  MassDestructionOptions,
  NormalizedMassDestructionStreamlines,
  NormalizedMassDestructionOptions,
  MassDestructionRuntimePatch,
} from './shared/destruction/MassDestructionProtocol.js';
export type {
  ActiveDestructionPreset,
  DestructionWorldHandle,
} from './main/destruction/DestructionWorldHandle.js';
export type {
  MassDestructionSession,
  MassDestructionSessionSnapshot,
} from './main/destruction/presets/MassDestructionPreset.js';
export type { ArtilleryStrikeOptions } from './main/destruction/presets/ArtilleryStrikePreset.js';
export type { TornadoStripOptions } from './main/destruction/presets/TornadoStripPreset.js';
export type { StructuralCollapseOptions } from './main/destruction/presets/StructuralCollapsePreset.js';
export type {
  ModelColorMode,
  ModelExplodeMode,
  ModelExplodeOptions,
  ModelFeatureTransformOptions,
  ModelHighlightOptions,
  ModelOutlineOptions,
  ModelFeatureStylePatch,
  ExplicitModelStyleTarget,
  ModelStyleTarget,
  ModelFeatureStyleEntry,
} from './shared/protocol/ModelStyleProtocol.js';
export type { GlobeOptions, GlobePatch, GlobeSnapshot } from './shared/protocol/GlobeProtocol.js';
export type { GlobeHandle } from './main/GlobeHandle.js';
export type { ImageryLayerHandle, ImageryTileErrorDetail } from './main/ImageryLayerHandle.js';
export type { ImageryLayerCollectionHandle } from './main/ImageryLayerCollectionHandle.js';
export type {
  ImagerySourceConfiguration,
  ImagerySourceOptions,
  ImageryLayerOptions,
  ImageryLayerPatch,
  ImageryLayerSnapshot,
  ImagerySnapshot,
} from './shared/protocol/ImageryProtocol.js';
export type {
  CameraConfiguration,
  CameraView,
  CameraOrientation,
  CameraProjection,
  CameraSnapshot,
  CameraMotion,
  WindowPosition,
  WorkerCamera,
} from './shared/protocol/CameraProtocol.js';

// Re-export original mathematical values; no parallel Matrix/Cartesian wrapper hierarchy.
export {
  Cartesian2,
  Cartesian3,
  Cartographic,
  Rectangle,
  ClockRange,
  ClockStep,
  Ellipsoid,
  FixedFrameTransforms,
  FixedFrameTransforms as Transforms,
  GeographicProjection,
  HeadingPitchRoll,
  JulianDate,
  Matrix3,
  Matrix4,
  Quaternion,
  TimeStandard,
  WebMercatorProjection,
} from '@cesium/core';
export { ProjectionJitter } from '@cesium/core';
// Astronomy calculations share the exact core date/vector/matrix constructors in main and Workers.
export {
  Simon1994PlanetaryPositions,
  Iau2000Orientation,
  IauOrientationAxes,
  computeTemeToPseudoFixedMatrix,
  EarthOrientationParameters,
  EarthOrientationParametersSample,
  Iau2006XysData,
  Iau2006XysSample,
  IcrfFixedTransforms,
} from '@cesium/core';
export type {
  AstronomyJsonLoader,
  IauOrientationParameters,
  EarthOrientationParametersOptions,
  EarthOrientationProvider,
  Iau2006XysDataOptions,
} from '@cesium/core';
export { FetchAstronomyJsonLoader } from './main/astronomy/FetchAstronomyJsonLoader.js';
export type {
  EarthOrientationOptions,
  EarthOrientationConfiguration,
  EarthOrientationSnapshot,
} from './shared/astronomy/EarthOrientationConfiguration.js';
export type { EarthOrientationCoverage } from '@cesium/core';

export type { ResourceCacheHandle, CachePolicyOptions } from './main/ResourceCacheHandle.js';
export { ResourceCachePolicy } from './main/ResourceCacheHandle.js';
export type { ResourceCacheConfiguration } from './shared/protocol/SceneCacheProtocol.js';
export type {
  CachePolicy,
  CacheSourcePolicy,
  CacheCategory,
  CacheCategoryLimit,
  CacheKeyRules,
  CachePolicyReference,
  CacheStatistics,
  BlobCacheControl,
  BlobCacheSource,
  BlobCacheInvalidation,
  BlobCacheInvalidationResult,
  CacheRevisionComparison,
  CacheRevisionResult,
} from './shared/data/CacheData.js';
export type { TileDiscardPolicy, TileDiscardPolicyModule } from './shared/imagery/TileDiscardPolicy.js';
export type {
  HdrOptions,
  HdrConfigurationSnapshot,
  CesiumHdrConfiguration,
  UnrealHdrConfiguration,
} from './shared/postProcess/HdrTypes.js';
export type { HdrState } from './shared/postProcess/HdrState.js';

export type {
  AntiAliasingOptions,
  AntiAliasingSnapshot,
} from './shared/postProcess/AntiAliasingConfiguration.js';
export type { AntiAliasingState } from './shared/postProcess/AntiAliasingState.js';

export { WeatherHandle } from './main/WeatherHandle.js';
export type * from './shared/weather/WeatherTypes.js';
export { WindHandle } from './main/WindHandle.js';
export type {
  WindPublicationMode,
  WindQualityTier,
  WindObstacleBox,
  WindVisualizationConfig,
  NormalizedWindVisualizationConfig,
  CustomWindConfig,
  CycloneSource,
  LocalVortexSource,
  WindFieldConfiguration,
  NormalizedWindFieldConfiguration,
  SceneWindRuntimeSnapshot,
} from './shared/wind/WindFieldProtocol.js';
