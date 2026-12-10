// Native-control assertions adapted from the archived runNativeGcFrequency/createNativeImageryControl references.
// The official Cesium library and its default continuous-rAF implementation remain unchanged.
const C=globalThis.Cesium,capacity=240000,columns=18,objectOffset=5;
const frames=new Float64Array(capacity*columns),raw=new Float64Array(capacity),labels=new Uint16Array(capacity),motionTimes=new Float64Array(capacity);
const names=Object.freeze(['createTexture','createBuffer','createVertexArray','createFramebuffer','createRenderbuffer','createSampler','createShader','createProgram','deleteTexture','deleteBuffer','deleteVertexArray','deleteFramebuffer','deleteRenderbuffer']);
const counts=new Float64Array(names.length),previous=new Float64Array(names.length),baseline=new Float64Array(names.length),endCounts=new Float64Array(names.length);
const glp=WebGL2RenderingContext.prototype,createTexture=glp.createTexture,createBuffer=glp.createBuffer,createVertexArray=glp.createVertexArray,createFramebuffer=glp.createFramebuffer,createRenderbuffer=glp.createRenderbuffer,createSampler=glp.createSampler,createShader=glp.createShader,createProgram=glp.createProgram,deleteTexture=glp.deleteTexture,deleteBuffer=glp.deleteBuffer,deleteVertexArray=glp.deleteVertexArray,deleteFramebuffer=glp.deleteFramebuffer,deleteRenderbuffer=glp.deleteRenderbuffer;
/** Observe only real native factory calls;no draw/flush/rAF method is replaced or manufactured. */
glp.createTexture=function(){counts[0]++;return createTexture.call(this);};
/** Observe native buffer creation and preserve receiver/result. */
glp.createBuffer=function(){counts[1]++;return createBuffer.call(this);};
/** Observe native VAO creation without retaining its wrapper. */
glp.createVertexArray=function(){counts[2]++;return createVertexArray.call(this);};
/** Observe native framebuffer creation without retaining it. */
glp.createFramebuffer=function(){counts[3]++;return createFramebuffer.call(this);};
/** Observe native renderbuffer creation without retaining it. */
glp.createRenderbuffer=function(){counts[4]++;return createRenderbuffer.call(this);};
/** Observe native sampler creation without retaining it. */
glp.createSampler=function(){counts[5]++;return createSampler.call(this);};
/** Observe native shader creation;the original shader type reaches the actual driver. */
glp.createShader=function(type){counts[6]++;return createShader.call(this,type);};
/** Observe actual linked-program ownership without changing compilation. */
glp.createProgram=function(){counts[7]++;return createProgram.call(this);};
/** Count actual delete calls,not native object unregisters or an inferred live-object ledger. */
glp.deleteTexture=function(value){counts[8]++;return deleteTexture.call(this,value);};
/** Count native buffer-delete calls without holding the resource alive. */
glp.deleteBuffer=function(value){counts[9]++;return deleteBuffer.call(this,value);};
/** Count native VAO-delete calls without holding the resource alive. */
glp.deleteVertexArray=function(value){counts[10]++;return deleteVertexArray.call(this,value);};
/** Count native framebuffer-delete calls. */
glp.deleteFramebuffer=function(value){counts[11]++;return deleteFramebuffer.call(this,value);};
/** Count native renderbuffer-delete calls. */
glp.deleteRenderbuffer=function(value){counts[12]++;return deleteRenderbuffer.call(this,value);};

let widget,configuration,phase='loading',start=0,recordedEnd,until=Infinity,active=false,frameCount=0,rawCount=0,overflow=false,serial=0,finish,rejectWindow,motion;
const errors=[],layerSetup=[],destination=new C.Cartesian3(),view={destination,orientation:{heading:0,pitch:-Math.PI/2,roll:0}},render=C.Scene.prototype.render;
/** @private Preserve the original smoothstep/geodetic path with retained native Cesium Camera containers. */
function _position(segment,ratio){const t=ratio*ratio*(3-2*ratio);C.Cartesian3.fromDegrees(segment.longitude+(segment.toLongitude-segment.longitude)*t,segment.latitude+(segment.toLatitude-segment.latitude)*t,segment.altitude+(segment.toAltitude-segment.altitude)*t,C.Ellipsoid.WGS84,destination);widget.scene.camera.setView(view);}
/** @private Advance the frozen original segment schedule only when the real widget invokes Scene.render. */
function _motion(at){motion.startedAt??=at;motion.lastAt=at;const elapsed=at-motion.startedAt;while(motion.segmentIndex+1<motion.plan.segments.length&&elapsed>=motion.plan.segments[motion.segmentIndex].endMs){const previous=motion.plan.segments[motion.segmentIndex];if(previous.moving)_position(previous,1);motion.segmentIndex++;}const segment=motion.plan.segments[motion.segmentIndex];if(segment.moving){_position(segment,Math.min(1,(elapsed-segment.startMs)/(segment.endMs-segment.startMs)));motion.updates++;}}
/** @private Mark real finite-window settlement;the default widget continues creating new frames afterwards. */
function _stop(at){active=false;recordedEnd=at;endCounts.set(counts);performance.mark('gcTrace:'+phase+':end',{startTime:at});const resolve=finish;finish=undefined;rejectWindow=undefined;resolve?.();}
/** Sample actual successful native Scene.render calls,not GPU submits or physical presentation. No frame driver is installed. */
C.Scene.prototype.render=function(time){const began=performance.now(),before=serial;if(active&&motion!==undefined)_motion(began);render.call(this,time);const ended=performance.now();if(!active)return;if(rawCount<capacity)raw[rawCount++]=began;else overflow=true;if(serial!==before){if(frameCount<capacity){const offset=frameCount*columns;frames[offset]=began;frames[offset+1]=ended-began;frames[offset+2]=0;frames[offset+3]=serial;frames[offset+4]=ended;for(let index=0;index<names.length;index++){frames[offset+objectOffset+index]=counts[index]-previous[index];previous[index]=counts[index];}labels[frameCount]=motion?.segmentIndex??0;motionTimes[frameCount]=motion?.lastAt??began;frameCount++;}else overflow=true;}if(ended>=until)_stop(ended);};
/** @private Report an actual browser/native rendering failure through the bounded host measurement promise. */
function _failure(error){const message=String(error?.message??error);errors.push(message);const reject=rejectWindow;rejectWindow=undefined;finish=undefined;if(active)_stop(performance.now());reject?.(new Error(message));}
addEventListener('error',event=>_failure(event.error??event.message));
addEventListener('unhandledrejection',event=>_failure(event.reason));

/** @private Arm fixed numeric storage and unique GC markers;all configuration is captured before timed frames. */
function _start(name,durationMs){phase=name;frameCount=0;rawCount=0;overflow=false;recordedEnd=undefined;baseline.set(counts);previous.set(counts);start=performance.now();until=start+durationMs;performance.mark('gcTrace:'+name+':start',{startTime:start});active=true;}
/** Update the requested visible scene/phase label only at host boundaries. @param {string} name Human-readable phase. @returns {void} Updates one retained text node. */
function setPhase(name){document.getElementById('testStatus').textContent=(configuration?.testName??'原生Cesium1.146')+'\n'+(configuration?.layerCount??0)+'层 · WebGL2/主线程 · 兼容直出/AA Off\n'+(configuration?.width??0)+'×'+(configuration?.height??0)+' · 影像上限'+(configuration?.maximumLevel??0)+'\n阶段：'+name;}
/** Create an unmodified native CesiumWidget with the original native-control effects and matched scene inputs.
 * @param {object} config Host-admitted physical extent,layer URLs/order/alpha,maximumLevel and initial geodetic camera.
 * @returns {object} Actual widget/context/presentation facts,not completed imagery readiness.
 * @throws {Error} Actual native library,context,provider or configuration failure.
 */
function initialize(config){configuration=config;setPhase('初始化');const stage=document.getElementById('stage');stage.style.width=config.width/devicePixelRatio+'px';stage.style.height=config.height/devicePixelRatio+'px';_start('loading',Infinity);widget=new C.CesiumWidget(stage,{baseLayer:false,terrainProvider:new C.EllipsoidTerrainProvider(),skyBox:false,skyAtmosphere:false,msaaSamples:1,orderIndependentTranslucency:false,requestRenderMode:false,useBrowserRecommendedResolution:false,contextOptions:{webgl:{powerPreference:'high-performance',antialias:false}},clock:new C.Clock({currentTime:C.JulianDate.fromIso8601('2026-10-21T00:00:00Z'),shouldAnimate:false})});const scene=widget.scene;scene.postRender.addEventListener(()=>{serial++;});scene.renderError.addEventListener((_scene,error)=>_failure(error));scene.fog.enabled=false;scene.fog.renderable=false;scene.useDepthPicking=false;scene.logarithmicDepthBuffer=false;scene.postProcessStages.fxaa.enabled=false;scene.highDynamicRange=false;scene.globe.enableLighting=false;scene.globe.baseColor=new C.Color(0,0,.5,1);scene.globe.showGroundAtmosphere=false;scene.globe.maximumScreenSpaceError=config.maximumScreenSpaceError??2;scene.screenSpaceCameraController.enableInputs=false;scene.camera.frustum.fov=Math.PI/3;scene.camera.frustum.near=1;scene.camera.frustum.far=5e8;C.Cartesian3.fromDegrees(config.longitude,config.latitude,config.altitude,C.Ellipsoid.WGS84,destination);scene.camera.setView(view);for(let index=0;index<config.layerCount;index++){const url=config.imagerySources===undefined?config.imageryUrl+'?mapzetaLayer='+index:config.imagerySources[index%config.imagerySources.length],alpha=index===0?(config.firstLayerAlpha??config.layerAlpha??.5):(config.layerAlpha??.5),provider=new C.UrlTemplateImageryProvider({url,tilingScheme:new C.WebMercatorTilingScheme(),maximumLevel:config.maximumLevel,tileWidth:256,tileHeight:256,hasAlphaChannel:true}),layer=scene.imageryLayers.addImageryProvider(provider);layer.alpha=alpha;provider.errorEvent.addEventListener(error=>_failure(error));layerSetup.push({index,url,alpha});}widget.resize();return inspect();}
/** Inspect original readiness:all shown layers participate in actual rendered tile imagery,not just the layer collection.
 * @returns {object} Actual shown/drawn/loaded/frame/context/camera facts;called only during preparation or at boundaries.
 * @throws {Error} Actual native scene/context failure.
 */
function inspect(){const scene=widget.scene,layers=scene.imageryLayers,used=new Set(),selected=scene.globe._surface._tilesToRender;let maximumTerrainLevel=-1,maximumImageryLevel=-1;for(const tile of selected){maximumTerrainLevel=Math.max(maximumTerrainLevel,tile.level);for(const tileImagery of tile.data?.imagery??[]){const ready=tileImagery.readyImagery;if(ready?.imageryLayer){used.add(ready.imageryLayer);maximumImageryLevel=Math.max(maximumImageryLevel,ready.level);}}}let shown=0,drawn=0;for(let index=0;index<layers.length;index++){const layer=layers.get(index);if(layer.show){shown++;if(used.has(layer))drawn++;}}const gl=scene.context._gl,debug=gl.getExtension('WEBGL_debug_renderer_info'),camera=scene.camera,position=camera.positionWC,direction=camera.directionWC,up=camera.upWC;return {version:C.VERSION,backend:'native-webgl2-main-thread',layerCount:layers.length,shown,drawn,tilesLoaded:scene.globe.tilesLoaded,serial,frameNumber:scene.frameState.frameNumber,selectedTiles:selected.length,maximumTerrainLevel,maximumImageryLevel,requestRenderMode:scene.requestRenderMode,useDefaultRenderLoop:widget.useDefaultRenderLoop,targetFrameRate:widget.targetFrameRate??null,logarithmicDepthBuffer:scene.logarithmicDepthBuffer,msaaSamples:scene.msaaSamples,fxaa:scene.postProcessStages.fxaa.enabled,fog:scene.fog.enabled,enableLighting:scene.globe.enableLighting,context:{webgl2:scene.context.webgl2,vendor:debug===null?gl.getParameter(gl.VENDOR):gl.getParameter(debug.UNMASKED_VENDOR_WEBGL),renderer:debug===null?gl.getParameter(gl.RENDERER):gl.getParameter(debug.UNMASKED_RENDERER_WEBGL),maxTextureImageUnits:gl.getParameter(gl.MAX_TEXTURE_IMAGE_UNITS)},camera:{position:{x:position.x,y:position.y,z:position.z},direction:{x:direction.x,y:direction.y,z:direction.z},up:{x:up.x,y:up.y,z:up.z},fov:camera.frustum.fov,fovy:camera.frustum.fovy},presentation:{width:scene.canvas.width,height:scene.canvas.height,clientWidth:scene.canvas.clientWidth,clientHeight:scene.canvas.clientHeight,devicePixelRatio,visibility:document.visibilityState},layerSetup,requestScheduler:{maximumRequests:C.RequestScheduler.maximumRequests,maximumRequestsPerServer:C.RequestScheduler.maximumRequestsPerServer},errors:[...errors]};}
/** Stop the loading observer only after the host verifies genuine imagery readiness. @returns {object} Stopped actual loading records. */
function finishLoading(){_stop(performance.now());return exportRecords();}
/** Measure one finite window using only real future widget frames.
 * @param {number} durationMs Fixed duration.
 * @param {string} name Unique native GC-window name.
 * @param {object|undefined} plan Original seeded scalar segments,or undefined for fully-ready static.
 * @returns {Promise<object>} Actual stopped records;no timeout draws or per-frame RPC.
 */
async function measure(durationMs,name,plan){motion=plan===undefined?undefined:{plan,startedAt:undefined,segmentIndex:0,lastAt:0,updates:0};_start(name,durationMs);await new Promise((resolve,reject)=>{finish=resolve;rejectWindow=reject;});return exportRecords();}
/** Export the finite recorder outside timed frames;native creation counts are not GPU wire unregisters.
 * @returns {object} Exact clocks,flat rows,GL factory deltas,motion labels and fixed observer bytes.
 */
function exportRecords(){return {phase,start,recordedEnd,stopped:performance.now(),frameCount,rawCount,overflow,columns,objectOffset,timestampColumn:4,intervalClock:'Successful native Scene.render return;not GPU submit or physical presentation',rawClock:'Native Scene.render entry;not rAF argument',names,frames:Array.from(frames.subarray(0,frameCount*columns)),raw:Array.from(raw.subarray(0,rawCount)),counts:Array.from(endCounts,(value,index)=>value-baseline[index]),observerNumericBytes:frames.byteLength+raw.byteLength+labels.byteLength+motionTimes.byteLength+counts.byteLength+previous.byteLength+baseline.byteLength,motion:motion===undefined?undefined:{plan:motion.plan,startedAt:motion.startedAt,updates:motion.updates,frameLabels:Array.from(labels.subarray(0,frameCount)),motionTimes:Array.from(motionTimes.subarray(0,frameCount))},errors:[...errors]};}
/** Destroy the actual native widget;the host separately verifies that its frame counter stops.
 * @returns {object} Public destruction and explicit native delete-call facts,not an inferred driver-resource-zero assertion.
 */
function destroy(){active=false;motion=undefined;widget.destroy();return {destroyed:widget.isDestroyed(),serial,counts:Array.from(counts),errors:[...errors]};}
globalThis.nativeCesium={initialize,inspect,setPhase,finishLoading,measure,exportRecords,destroy,serial:()=>serial};performance.mark('nativeCesium.main.identity');
