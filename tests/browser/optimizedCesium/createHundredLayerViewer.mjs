import * as Cesium from 'cesium';

/** Create the original100-layer scene on the archived formal Scene Worker.
 * Derived from the SHA-retained createHdrViewer.js fixture;only the declared100-layer inputs differ.
 * @param {{hdrConfiguration:{enabled:boolean},targetFrameRate:number,useDefaultRenderLoop:boolean,workerUrl:string,time:string,layerCount:number,imagerySources:string[],firstLayerAlpha:number,layerAlpha:number,maximumLevel:number,longitude:number,latitude:number,altitude:number}} config Frozen ten-source/WebMercator8/unlit/Off setup,with degrees and ellipsoid metres.
 * @returns {Cesium.Viewer} Original public Viewer owning its real transferred canvas and formal Workers.
 * @throws {Error} Original native creation,provider or public configuration failure.
 */
export function createHundredLayerViewer(config){
  const viewer=new Cesium.Viewer('cesiumContainer',{
    hdrConfiguration:config.hdrConfiguration,animation:false,timeline:false,
    baseLayerPicker:false,geocoder:false,homeButton:false,sceneModePicker:false,
    projectionPicker:false,navigationHelpButton:false,fullscreenButton:false,
    selectionIndicator:false,infoBox:false,skyBox:false,skyAtmosphere:false,
    scene3DOnly:true,baseLayer:false,targetFrameRate:config.targetFrameRate,
    useDefaultRenderLoop:config.useDefaultRenderLoop,
    contextOptions:{renderBackend:{preferred:'webgpu',webgpu:{
      presentationMode:'single-canvas',renderThread:'scene-worker',
      powerPreference:'high-performance',enableTimestampQuery:false,workerUrl:config.workerUrl
    }}}
  });
  viewer.clock.currentTime=Cesium.JulianDate.fromIso8601(config.time);
  viewer.clock.shouldAnimate=false;
  const scene=viewer.scene;
  scene.globe.enableLighting=false;
  scene.atmosphere.configuration={enabled:false,style:'standardEarth',quality:'standard',parameters:{}};
  scene.sun=undefined;scene.moon=undefined;scene.sunBloom=false;
  for(let index=0;index<config.layerCount;index++){
    viewer.imageryLayers.add(new Cesium.ImageryLayer(new Cesium.UrlTemplateImageryProvider({
      url:config.imagerySources[index%config.imagerySources.length],
      maximumLevel:config.maximumLevel,hasAlphaChannel:true,tileWidth:256,tileHeight:256,
      tilingScheme:new Cesium.WebMercatorTilingScheme()
    }),{alpha:index===0?config.firstLayerAlpha:config.layerAlpha}));
  }
  viewer.camera.setView({destination:Cesium.Cartesian3.fromDegrees(config.longitude,config.latitude,config.altitude),orientation:{heading:0,pitch:-Math.PI/2,roll:0}});
  viewer.resize();
  return viewer;
}
