import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {spawn} from 'node:child_process';
import {createServer} from 'node:http';
import {copyFile,mkdir,readFile,readdir,realpath,stat,writeFile} from 'node:fs/promises';
import {dirname,extname,isAbsolute,relative,resolve,sep} from 'node:path';
import {build} from 'esbuild';
import {chromium} from 'playwright-core';
import {closeServer,projectRoot,readProjectConfig} from './projectTools.mjs';

/** @private Hash retained bytes. @param {Uint8Array} bytes File contents. @returns {string} SHA256. */
function _sha(bytes){return createHash('sha256').update(bytes).digest('hex');}

/** @private Persist a machine-readable checkpoint. @param {string} path Absolute destination. @param {unknown} value Evidence record. @returns {Promise<void>} Written JSON. */
async function _json(path,value){await writeFile(path,JSON.stringify(value,null,2)+'\n');}

/** @private Enumerate actual fresh output files; recursion descends one directory each time.
 * @param {string} root Current directory. @returns {Promise<string[]>} Absolute regular file paths. @throws {Error} Unreadable directory or unsupported link.
 */
async function _files(root){
  const paths=[];
  for(const entry of await readdir(root,{withFileTypes:true})){
    const path=resolve(root,entry.name);
    if(entry.isDirectory())paths.push(...await _files(path));
    else {assert.ok(entry.isFile(),`Unexpected output link: ${path}`);paths.push(path);}
  }
  return paths.sort();
}

/** @private Run the real Node/npm/TypeScript tools without shell interpolation and retain both streams.
 * @param {string[]} args Node arguments. @param {string} cwd Subprocess directory. @param {string} log Retained log prefix.
 * @returns {Promise<string>} Successful stdout. @throws {Error} Launch failure, nonzero exit or bounded tool timeout.
 */
async function _run(args,cwd,log){
  let stdout='',stderr='';
  const child=spawn(process.execPath,args,{cwd,windowsHide:true,stdio:['ignore','pipe','pipe']});
  child.stdout.setEncoding('utf8');child.stderr.setEncoding('utf8');
  child.stdout.on('data',data=>{stdout+=data;});child.stderr.on('data',data=>{stderr+=data;});
  const timer=setTimeout(()=>child.kill(),180000);
  try{
    const status=await new Promise((resolveExit,rejectExit)=>{child.once('error',rejectExit);child.once('close',(code,signal)=>resolveExit({code,signal}));});
    await _json(log+'-command.json',{executable:process.execPath,args,cwd,...status});
    assert.equal(status.code,0,`Tool failed (${status.code??status.signal}); see ${log}.stderr.log`);
    return stdout;
  }finally{clearTimeout(timer);await writeFile(log+'.stdout.log',stdout);await writeFile(log+'.stderr.log',stderr);}
}

/** @private Exercise npm's actual pack selection and retain the complete selected-file manifest.
 * @param {string} directory Package root. @param {string} destination New archive directory. @param {string} npmCli npm's actual Node CLI.
 * @param {string} log Retained log prefix. @param {number} maximumBytes Configured archive budget.
 * @returns {Promise<{path:string,sha256:string,metadata:object}>} Archive identity and npm's file selection. @throws {Error} Pack/size failure.
 */
async function _pack(directory,destination,npmCli,log,maximumBytes){
  const metadata=JSON.parse(await _run([npmCli,'pack','.', '--ignore-scripts','--workspaces=false','--json','--pack-destination',destination],directory,log))[0];
  const path=resolve(destination,metadata.filename),bytes=await readFile(path);
  assert.ok(bytes.length<=maximumBytes,`Archive exceeds configured budget: ${path}`);
  const result={path,sha256:_sha(bytes),metadata};await _json(log+'-archive.json',result);return result;
}

/** @private Serve only the actually installed SDK and explicitly identified test inputs.
 * @param {string} installation Installed SDK root. @param {string} math Independent installed math bundle. @param {object} report Request/error ledger.
 * @returns {Promise<{server:import('node:http').Server,url:string}>} Bounded localhost fixture. @throws {Error} Fixture/bind failure.
 */
async function _host(installation,math,report){
  const page=await readFile(resolve(projectRoot,'tests/browser/distribution/index.html'));
  const model=JSON.parse(await readFile(resolve(projectRoot,'tests/browser/gltfAsset/fixtures/Box.gltf'),'utf8'));
  model.materials[0].pbrMetallicRoughness.baseColorFactor=[1,0,0,1];
  const modelBytes=Buffer.from(JSON.stringify(model));
  /** Serve a captured input or an installed package file; reject escapes at this HTTP trust boundary. */
  const server=createServer(async(request,response)=>{
    const path=new URL(request.url,'http://fixture').pathname;
    try{
      let bytes,type;
      if(path==='/'){bytes=page;type='text/html; charset=utf-8';}
      else if(path==='/red.gltf'){bytes=modelBytes;type='model/gltf+json';}
      else if(path==='/independentMath.js'){bytes=await readFile(math);type='text/javascript';}
      else {
        assert.ok(path.startsWith('/sdk/'),`Unserved route ${path}`);
        const file=resolve(installation,decodeURIComponent(path.slice(5))),within=relative(installation,file);
        assert.ok(within!==''&&!isAbsolute(within)&&within!=='..'&&!within.startsWith('..'+sep),`Escaped package route ${path}`);
        bytes=await readFile(file);const extension=extname(file);
        type=extension==='.js'?'text/javascript':extension==='.json'?'application/json':'application/octet-stream';
      }
      report.requests.push({path,bytes:bytes.length,sha256:_sha(bytes),status:200});
      response.writeHead(200,{'Content-Type':type,'Cache-Control':'no-store'});response.end(bytes);
    }catch(error){report.requests.push({path,status:404,error:String(error)});response.writeHead(404);response.end('Unavailable test route');}
  });
  await new Promise((resolveListen,rejectListen)=>{server.once('error',rejectListen);server.listen(0,'127.0.0.1',resolveListen);});
  report.fixture={pageSha256:_sha(page),redModelSha256:_sha(modelBytes)};
  return {server,url:`http://127.0.0.1:${server.address().port}`};
}

/** @private Inspect actual compositor pixels, without a renderer substitute.
 * @param {import('playwright-core').Page} page Real installed-SDK page. @param {string} path Retained screenshot.
 * @returns {Promise<{width:number,height:number,red:number,redCenterX:number|null,sha256:string}>} Visible pixels and PNG identity. @throws {Error} Screenshot/readback failure.
 */
async function _pixels(page,path){
  await page.evaluate(()=>window.waitFrames(3));
  const bytes=await page.locator('#stage canvas').screenshot({path});
  const values=await page.evaluate(async base64=>{
    const image=new Image();image.src='data:image/png;base64,'+base64;await image.decode();
    const canvas=document.createElement('canvas');canvas.width=image.width;canvas.height=image.height;
    const context=canvas.getContext('2d');context.drawImage(image,0,0);
    const rgba=context.getImageData(0,0,canvas.width,canvas.height).data;let red=0,xsum=0;
    for(let index=0;index<rgba.length;index+=4)if(rgba[index]>150&&rgba[index+1]<60&&rgba[index+2]<60){red++;xsum+=(index/4)%canvas.width;}
    return {width:canvas.width,height:canvas.height,red,redCenterX:red===0?null:xsum/red};
  },bytes.toString('base64'));
  return {...values,sha256:_sha(bytes)};
}

/** @private Validate the ordinary packaged Viewer/default workers, foreign Matrix4 and XYS/lifecycle paths.
 * @param {string} installation Installed SDK. @param {string} math Consumer-only math bundle. @param {string} output Evidence directory.
 * @param {{width:number,height:number,timeoutMs:number}} config Functional fixture limits. @param {string} executable Browser executable.
 * @returns {Promise<object>} Native frame/pixel/route/closure records. @throws {Error} Any real integration assertion or bounded watchdog failure.
 */
async function _browser(installation,math,output,config,executable){
  const report={status:'running',errors:[],requests:[],workers:[]};let host,browser,watchdog;
  try{
    host=await _host(installation,math,report);
    browser=await chromium.launch({executablePath:executable,headless:true});
    watchdog=setTimeout(()=>{report.watchdogExpired=true;void browser.close();},config.timeoutMs*6);
    const page=await browser.newPage({viewport:{width:640,height:480},deviceScaleFactor:1});page.setDefaultTimeout(config.timeoutMs);
    page.on('pageerror',error=>report.errors.push(error.message));
    page.on('console',message=>{if(message.type()==='error')report.errors.push(message.text());});
    page.on('requestfailed',request=>report.errors.push(`${request.url()}: ${request.failure()?.errorText}`));
    const closures=[];
    /** Attach before startup and resolve only the actual Playwright worker close event. */
    page.on('worker',worker=>{
      const entry={url:worker.url(),closed:false};report.workers.push(entry);
      closures.push(new Promise(resolveClosed=>worker.once('close',()=>{entry.closed=true;entry.closedAt=new Date().toISOString();resolveClosed();})));
    });
    await page.goto(host.url);await page.waitForFunction(()=>window.startDistribution!==undefined);
    report.initial=await page.evaluate(({width,height})=>window.startDistribution(width,height),config);
    assert.equal(report.initial.sameConstructor,false);assert.equal(report.initial.isSdkMatrix,false);
    assert.deepEqual(report.initial.state.modelMatrix,report.initial.expected);assert.equal(report.initial.state.status,'ready');
    report.visible=await _pixels(page,resolve(output,'visible.png'));assert.ok(report.visible.red>100,JSON.stringify(report.visible));
    assert.equal(report.visible.width,config.width);assert.equal(report.visible.height,config.height);
    report.shiftedState=await page.evaluate(()=>{
      const shifted=window.math.Matrix4.multiplyByTranslation(window.placement,new window.math.Cartesian3(5,0,0),new window.math.Matrix4());
      return window.model.configure({modelMatrix:shifted});
    });
    report.shifted=await _pixels(page,resolve(output,'shifted.png'));assert.ok(Math.abs(report.shifted.redCenterX-report.visible.redCenterX)>1);
    report.updated=await page.evaluate(()=>window.model.configure({modelMatrix:window.placement}));
    assert.deepEqual(report.updated.modelMatrix,report.initial.expected);
    report.restored=await _pixels(page,resolve(output,'restored.png'));assert.deepEqual(report.restored,report.visible);
    report.before=await page.evaluate(()=>window.viewer.inspect());await page.evaluate(()=>window.waitFrames(8));
    report.after=await page.evaluate(()=>window.viewer.inspect());assert.ok(report.after.frameSerial>report.before.frameSerial);
    // Explicit functional queries are bounded here;they do not enter product rendering or the performance observer.
    const deadline=Date.now()+config.timeoutMs;
    do{
      report.reference=await page.evaluate(()=>window.viewer.inspect());
      if(report.reference.earthOrientation.status==='ready')break;
      await page.evaluate(()=>window.waitFrames(1));
    }while(Date.now()<deadline);
    assert.equal(report.reference.earthOrientation.status,'ready');assert.equal(report.reference.earthOrientation.quality,'zero-eop');
    assert.ok(report.requests.some(request=>/^\/sdk\/dist\/assets\/IAU2006_XYS\/IAU2006_XYS_\d+\.json$/.test(request.path)&&request.status===200));
    await page.evaluate(()=>window.viewer.resize(160,128,1));report.resized=await _pixels(page,resolve(output,'resized.png'));
    assert.equal(report.resized.width,160);assert.equal(report.resized.height,128);assert.ok(report.resized.red>100);
    report.released=await page.evaluate(async()=>{await window.model.destroy();return window.viewer.inspect();});
    assert.equal(report.released.gpu.buffers,0);assert.equal(report.released.gpu.textures,0);assert.equal(report.released.gpu.models,0);assert.equal(report.released.gpu.draws,0);
    assert.deepEqual(report.workers.map(worker=>worker.url).sort(),[host.url+'/sdk/dist/workers/resourceWorker.js',host.url+'/sdk/dist/workers/sceneWorker.js']);
    await page.screenshot({path:resolve(output,'installed-viewer.png')});
    await page.evaluate(()=>window.viewer.destroy());
    let closeTimer;
    try{await Promise.race([Promise.all(closures),new Promise((_,rejectClosed)=>{closeTimer=setTimeout(()=>rejectClosed(new Error('Actual workers did not close within 5s')),5000);})]);}
    finally{clearTimeout(closeTimer);}
    report.workersClosedBeforeBrowserClose=report.workers.every(worker=>worker.closed);assert.equal(report.workersClosedBeforeBrowserClose,true);
    report.errors.push(...await page.evaluate(()=>window.renderErrors));assert.deepEqual(report.errors,[]);
    assert.equal(report.requests.filter(request=>request.status!==200).length,0);report.status='passed';return report;
  }catch(error){report.status='failed';report.failure=error.stack??String(error);throw error;}
  finally{clearTimeout(watchdog);await _json(resolve(output,'browser.json'),report);if(browser!==undefined)await browser.close();if(host!==undefined)await closeServer(host.server);}
}

/** Build, pack and independently install both private packages,then execute their actual public distribution.
 * @param {string} configPath Checked-in distribution limits/paths;ordinary build/browser settings come from projectConfig.json.
 * @returns {Promise<void>} Retained archives,strict consumer,isolated native Worker/asset/lifecycle evidence and source identity.
 * @throws {Error} Any package,installation,source,boundary,type or actual browser assertion failure;failures remain archived.
 */
export async function main(configPath){
  const config=JSON.parse(await readFile(resolve(projectRoot,configPath),'utf8')),project=await readProjectConfig('tools/projectConfig.json');
  assert.equal(config.functionalOnly,true);assert.equal(config.sdkPackage,'mapzeta');assert.equal(config.corePackage,'@cesium/core');
  assert.ok(config.width>0&&config.height>0&&config.timeoutMs>0);
  const id=new Date().toISOString().replaceAll(':','-').replaceAll('.','-');
  const output=resolve(projectRoot,config.outputDirectory,id),stage=resolve(projectRoot,'.tmp/.build/distributionStaging',id,'sdk');
  const consumer=resolve(projectRoot,config.consumerDirectory,id),release=resolve(projectRoot,config.releaseDirectory,id);
  await mkdir(output,{recursive:true});await mkdir(stage,{recursive:true});await mkdir(consumer,{recursive:true});await mkdir(release,{recursive:true});
  const report={status:'running',scope:config.scope,configPath,output,stage,consumer,release,startedAt:new Date().toISOString()};
  try{
    const baseline=JSON.parse(await readFile(resolve(projectRoot,config.productBaseline),'utf8'));
    const sources=baseline.files.filter(file=>file.path.startsWith('src/')||file.path.startsWith('packages/cesiumCore/'));
    for(const file of sources)assert.equal(_sha(await readFile(resolve(projectRoot,file.path))),file.sha256,`Baseline mismatch: ${file.path}`);
    report.sourceBaseline={manifest:config.productBaseline,sha256:_sha(await readFile(resolve(projectRoot,config.productBaseline))),count:sources.length};
    const coldInputs=['package.json','package-lock.json','.gitignore','README.md','THIRD_PARTY_NOTICES.md','tools/build.mjs','tools/projectConfig.json',configPath,'tools/runDistributionAcceptance.mjs','tests/browser/distribution/index.html','tests/fixtures/distribution/consumer.ts','tests/fixtures/distribution/consumerProbe.mjs','packages/cesiumCore/package.json','artifacts/framework/buildMetadata.json'];
    const inputRecords=[];
    for(const path of coldInputs){
      const bytes=await readFile(resolve(projectRoot,path)),destination=resolve(output,'inputSnapshot',path);await mkdir(dirname(destination),{recursive:true});await writeFile(destination,bytes);
      inputRecords.push({path,sha256:_sha(bytes)});
    }
    await _json(resolve(output,'inputSnapshot/manifest.json'),{baseline:report.sourceBaseline,files:inputRecords});
    const stagedConfig=structuredClone(project);stagedConfig.build.outputDirectory=relative(projectRoot,resolve(stage,'dist')).replaceAll('\\','/');
    stagedConfig.build.metadataPath=relative(projectRoot,resolve(output,'buildMetadata.json')).replaceAll('\\','/');
    const stagedConfigPath=resolve(output,'buildConfig.json');await _json(stagedConfigPath,stagedConfig);
    await _run(['tools/build.mjs',stagedConfigPath],projectRoot,resolve(output,'build'));
    const metadata=JSON.parse(await readFile(resolve(output,'buildMetadata.json'),'utf8'));
    assert.equal(metadata.graphs.length,3);report.graphs=metadata.graphs.map(graph=>({entry:graph.entry,inputCount:graph.inputs.length,mainInputs:graph.inputs.filter(path=>path.startsWith('src/main/')).length,renderInputs:graph.inputs.filter(path=>path.startsWith('src/render/')).length,resourceInputs:graph.inputs.filter(path=>path.startsWith('src/resource/')).length}));
    const mainGraph=report.graphs.find(graph=>graph.entry==='src/index.ts'),sceneGraph=report.graphs.find(graph=>graph.entry==='src/render/sceneWorker.ts'),resourceGraph=report.graphs.find(graph=>graph.entry==='src/resource/resourceWorker.ts');
    assert.equal(mainGraph.renderInputs,0);assert.equal(mainGraph.resourceInputs,0);
    assert.equal(sceneGraph.mainInputs,0);assert.equal(sceneGraph.resourceInputs,0);assert.ok(sceneGraph.renderInputs>0);
    assert.equal(resourceGraph.mainInputs,0);assert.equal(resourceGraph.renderInputs,0);assert.ok(resourceGraph.resourceInputs>0);
    const packageJson=JSON.parse(await readFile(resolve(projectRoot,'package.json'),'utf8'));
    // A distribution has no development workspace or install scripts;file selection remains exactly the root package contract being tested.
    const {scripts,devDependencies,workspaces,...distribution}=packageJson;await _json(resolve(stage,'package.json'),distribution);
    await copyFile(resolve(projectRoot,'.gitignore'),resolve(stage,'.gitignore'));await copyFile(resolve(projectRoot,'README.md'),resolve(stage,'README.md'));
    const expected=[];
    for(const path of await _files(resolve(stage,'dist')))expected.push({path:relative(stage,path).replaceAll('\\','/'),sha256:_sha(await readFile(path)),bytes:(await stat(path)).size});
    await _json(resolve(output,'expectedSdkFiles.json'),expected);
    report.sdk=await _pack(stage,release,config.npmCli,resolve(output,'sdkPack'),config.maximumTarballBytes);
    const included=new Set(report.sdk.metadata.files.map(file=>file.path));
    report.missingSdkFiles=expected.filter(file=>!included.has(file.path));await _json(resolve(output,'packCoverage.json'),{expected:expected.length,selected:included.size,missing:report.missingSdkFiles});
    assert.equal(report.missingSdkFiles.length,0,'Actual npm pack omitted required SDK build files;see packCoverage.json');
    for(const path of included)assert.ok(path==='package.json'||path==='README.md'||path.startsWith('dist/'),`SDK accidentally includes ${path}`);
    assert.ok(included.has('dist/mapzeta.js')&&included.has('dist/types/index.d.ts')&&included.has('dist/workers/sceneWorker.js')&&included.has('dist/workers/resourceWorker.js'));
    assert.equal(expected.filter(file=>/^dist\/assets\/IAU2006_XYS\/IAU2006_XYS_\d+\.json$/.test(file.path)).length,28);
    assert.ok(included.has('dist/THIRD_PARTY_NOTICES.md')&&included.has('dist/licenses/legacy-cesium-fork.txt'));
    report.core=await _pack(resolve(projectRoot,config.coreDirectory),release,config.npmCli,resolve(output,'corePack'),config.maximumTarballBytes);
    await _json(resolve(consumer,'package.json'),{name:'mapzeta-distribution-consumer',version:'1.0.0',private:true,type:'module'});
    const installArgs=[config.npmCli,'install',report.core.path,report.sdk.path,'--ignore-scripts','--workspaces=false','--no-audit','--no-fund'];if(config.installOffline)installArgs.push('--offline');
    await _run(installArgs,consumer,resolve(output,'install'));
    const installation=await realpath(resolve(consumer,'node_modules/mapzeta')),coreInstallation=await realpath(resolve(consumer,'node_modules/@cesium/core'));
    assert.equal(installation.toLowerCase(),resolve(consumer,'node_modules/mapzeta').toLowerCase());assert.equal(coreInstallation.toLowerCase(),resolve(consumer,'node_modules/@cesium/core').toLowerCase());
    const lock=JSON.parse(await readFile(resolve(consumer,'package-lock.json'),'utf8'));await copyFile(resolve(consumer,'package-lock.json'),resolve(output,'consumerPackageLock.json'));
    assert.equal(lock.packages['node_modules/mapzeta'].integrity,report.sdk.metadata.integrity);assert.equal(lock.packages['node_modules/@cesium/core'].integrity,report.core.metadata.integrity);
    assert.equal(lock.packages['node_modules/mapzeta'].version,packageJson.version);assert.equal(lock.packages['node_modules/@cesium/core'].version,'0.1.0-mapzeta.3');
    report.installedSdkMetadata=[];
    for(const path of ['package.json','README.md']){const sha256=_sha(await readFile(resolve(installation,path)));assert.equal(sha256,_sha(await readFile(resolve(stage,path))),`Installed SDK metadata differs: ${path}`);report.installedSdkMetadata.push({path,sha256});}
    report.installedSdk=[];
    for(const file of expected){const sha256=_sha(await readFile(resolve(installation,file.path)));assert.equal(sha256,file.sha256,`Installed SDK differs: ${file.path}`);report.installedSdk.push({...file,sha256});}
    report.installedCore=[];
    for(const file of report.core.metadata.files){const path=resolve(coreInstallation,file.path),original=resolve(projectRoot,config.coreDirectory,file.path),sha256=_sha(await readFile(path));assert.equal(sha256,_sha(await readFile(original)),`Installed core differs: ${file.path}`);report.installedCore.push({path:file.path,sha256});}
    await copyFile(resolve(projectRoot,'tests/fixtures/distribution/consumer.ts'),resolve(consumer,'consumer.ts'));
    await copyFile(resolve(projectRoot,'tests/fixtures/distribution/consumerProbe.mjs'),resolve(consumer,'consumerProbe.mjs'));
    await _json(resolve(consumer,'tsconfig.json'),{compilerOptions:{target:'ES2022',module:'NodeNext',moduleResolution:'NodeNext',lib:['ES2022','DOM'],strict:true,noEmit:true,skipLibCheck:false,types:[]},files:['consumer.ts']});
    await _run([resolve(projectRoot,'node_modules/typescript/bin/tsc'),'--project','tsconfig.json'],consumer,resolve(output,'consumerTypes'));
    report.node=JSON.parse(await _run(['consumerProbe.mjs'],consumer,resolve(output,'consumerNode')));
    const math=resolve(consumer,'independentMath.js');
    const bundled=await build({absWorkingDir:consumer,entryPoints:[resolve(coreInstallation,'lib/index.js')],outfile:math,bundle:true,format:'esm',platform:'browser',target:'es2022',metafile:true,logLevel:'warning'});
    for(const input of Object.keys(bundled.metafile.inputs)){const path=await realpath(resolve(consumer,input)),within=relative(consumer,path);assert.ok(!isAbsolute(within)&&within!=='..'&&!within.startsWith('..'+sep),`Math build escaped consumer: ${input}`);}
    await _json(resolve(output,'independentMathBuild.json'),bundled.metafile);report.independentMathSha256=_sha(await readFile(math));
    await copyFile(math,resolve(output,'independentMath.js'));
    report.browser=await _browser(installation,math,output,config,project.tests.browserExecutable);
    for(const file of sources)assert.equal(_sha(await readFile(resolve(projectRoot,file.path))),file.sha256,`Product changed during delivery gate: ${file.path}`);
    assert.equal(_sha(await readFile(resolve(projectRoot,'artifacts/framework/buildMetadata.json'))),inputRecords.find(file=>file.path==='artifacts/framework/buildMetadata.json').sha256);
    report.status='passed';
  }catch(error){report.status='failed';report.failure=error.stack??String(error);throw error;}
  finally{report.completedAt=new Date().toISOString();await _json(resolve(output,'results.json'),report);process.stdout.write(`Distribution acceptance ${report.status}: ${resolve(output,'results.json')}\n`);}
}
try{await main(process.argv[2]??'tools/distributionAcceptanceConfig.json');}catch(error){console.error(error);process.exitCode=1;}
