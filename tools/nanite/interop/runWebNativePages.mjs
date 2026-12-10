import {compareNativeGeometry} from './compareNativeGeometry.mjs';
import {readPreparedGlbOracle} from './readPreparedGlbOracle.mjs';
import assert from 'node:assert/strict';
import {readFile,writeFile,mkdir,readdir,open,copyFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {createServer} from 'node:http';
import {dirname,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {build} from 'esbuild';
import {chromium} from 'playwright-core';
const project=resolve(dirname(fileURLToPath(import.meta.url)),'../../..');

/** @private Decode compositor screenshots only; this is a pixel oracle, not a replacement renderer. */
async function _pixels(page,a,b){return page.evaluate(async ({a,b})=>{
  /** Load actual saved PNG pixels. */async function rgba(base64){const img=new Image();img.src='data:image/png;base64,'+base64;await img.decode();const c=document.createElement('canvas');c.width=img.width;c.height=img.height;const ctx=c.getContext('2d');ctx.drawImage(img,0,0);return {width:c.width,height:c.height,bytes:ctx.getImageData(0,0,c.width,c.height).data};}
  const x=await rgba(a),y=b?await rgba(b):x;let max=0,different=0,foreground=0;for(let i=0;i<x.bytes.length;i++){const delta=Math.abs(x.bytes[i]-y.bytes[i]);max=Math.max(max,delta);if(delta>2)different++;if(i%4===0&&x.bytes[i]>40&&x.bytes[i+1]>40&&x.bytes[i+2]>40)foreground++;}return {width:x.width,height:x.height,maximum:max,different,foreground};
},{a,b});}

/** Verify a finite group of actual single/multi-cluster and cross-page native consumers.
 * @param {string} configPath Frozen bounded cases, input catalog, browser and three-attempt output budget.
 * @returns {Promise<void>} Saves numerical/PNG/native lifecycle evidence and immutable source identities.
 * @throws {Error} Any gate, real GPU/Worker/HTTP failure, timeout or exhausted finite budget.
 */
export async function main(configPath){
  const config=JSON.parse(await readFile(configPath,'utf8')),previous=(await readdir(config.outputDirectory)).filter(x=>/^attempt\d+$/.test(x)),attempt=previous.length+1;let browserRuns=0;
  for(const directory of previous){const result=JSON.parse(await readFile(resolve(config.outputDirectory,directory,'results.json'),'utf8'));if(result.browserLaunched||result.runs.length>0)browserRuns++;else assert.match(result.failure,/ENOENT/,'An unclassified earlier preparation must be inspected before continuing.');}
  // Count actual GPU applications. Historical attempt1 failed fixture IO before browser launch; retain it separately.
  assert.ok(attempt<=config.maximumPreparations&&browserRuns<config.maximumBrowserRuns,'Frozen native-page test budget exhausted.');
  const out=resolve(config.outputDirectory,`attempt${attempt}`);await mkdir(out);const report={status:'running',browserLaunched:false,priorBrowserRuns:browserRuns,scope:'native page installation and fixed cuts, HDR/AA off, not dynamic LOD/streaming/performance',runs:[],errors:[],http:[],config};let server,browser,watchdog;
  try{
    const staging=resolve(project,'.tmp/.build/nativePagesBrowser',`attempt${attempt}`),built=await build({absWorkingDir:project,entryPoints:{sceneWorker:'tests/browser/nativePages/sceneWorker.ts',resourceWorker:'tests/browser/nativeRoot/resourceWorker.ts'},outdir:staging,bundle:true,format:'esm',platform:'browser',target:'es2022',metafile:true,sourcemap:true,loader:{'.wgsl':'text'}});await mkdir(resolve(out,'build'));
    for(const file of ['sceneWorker.js','sceneWorker.js.map','resourceWorker.js','resourceWorker.js.map'])await copyFile(resolve(staging,file),resolve(out,'build',file));
    const sources=[];for(const path of Object.keys(built.metafile.inputs))sources.push({path,sha256:createHash('sha256').update(await readFile(resolve(project,path))).digest('hex')});await writeFile(resolve(out,'sources.json'),JSON.stringify({sources,metafile:built.metafile},null,2));
    const manifest=JSON.parse(await readFile(resolve(config.encodedDirectory,'manifest.json'),'utf8')),rawManifest=JSON.parse(await readFile(resolve(config.rawDirectory,'manifest.json'),'utf8')),blocks=new Map(manifest.blocks.map(x=>[x.id,x])),rawBlocks=new Map(rawManifest.blocks.map(x=>[x.id,x])),fixtures=new Map(),identities=[];
    for(const c of config.cases){
      if(fixtures.has(c.resource))continue;const resource=manifest.resources.find(x=>x.id===c.resource),mesh=manifest.meshes.find(x=>x.root===resource.rootBlock),root=blocks.get(resource.rootBlock),rootBytes=await readFile(resolve(config.encodedDirectory,root.file)),stream=resource.streamBlock?blocks.get(resource.streamBlock):undefined,details=[];
      assert.equal(resource.rootPages.length,1);assert.equal(resource.rootPages[0].byteOffset,0);assert.equal(resource.rootPages[0].byteLength,root.byteLength);
      for(const segment of stream?.segments??[]){const file=await open(resolve(config.encodedDirectory,stream.file),'r'),bytes=Buffer.alloc(segment.storedByteLength);try{const result=await file.read(bytes,0,bytes.length,segment.storedByteOffset);assert.equal(result.bytesRead,bytes.length);}finally{await file.close();}details.push({segment,bytes,container:manifest.containers.find(x=>x.file===stream.file)});}
      const rawInputs=[];for(const id of [mesh.positions,mesh.tangents,mesh.indices]){const block=rawBlocks.get(id),body=await readFile(resolve(config.rawDirectory,block.file));assert.equal(body.byteLength,block.byteLength);assert.equal(createHash('sha256').update(body).digest('hex'),block.sha256);rawInputs.push(body);}let [positions,tangents,indices]=rawInputs;let oracleIdentity={kind:'UE fallback'};
      if(config.sourceOracle.resources.includes(c.resource)){const source=await readPreparedGlbOracle(config.sourceOracle.file,mesh.sourceMesh.split('.').at(-1));positions=source.positions;tangents=source.tangents;indices=source.indices;oracleIdentity={kind:'original imported GLB',...source.identity};}
      fixtures.set(c.resource,{resource,mesh,root,rootBytes,details,positions,tangents,indices});identities.push({id:c.resource,resource,mesh,root,details:details.map(x=>x.segment),rootEncodedSHA:createHash('sha256').update(rootBytes).digest('hex'),oracleIdentity});
    }
    await writeFile(resolve(out,'inputs.json'),JSON.stringify({engineCommit:manifest.engineCommit,prototypeVersion:manifest.prototypeVersion,manifestSHA:createHash('sha256').update(await readFile(resolve(config.encodedDirectory,'manifest.json'))).digest('hex'),fixtures:identities},null,2));
    server=createServer((request,response)=>{void(async()=>{
      const path=new URL(request.url,'http://localhost').pathname;
      if(path==='/'){response.setHeader('Content-Type','text/html');response.end(`<style>html,body{margin:0;background:black}canvas{display:block}#label{position:absolute;top:8px;left:8px;color:white;background:#000b;padding:8px;font:16px monospace}</style><canvas width="${config.width}" height="${config.height}"></canvas><div id="label"></div>`);return;}
      const file=path.split('/').at(-1);if(['sceneWorker.js','resourceWorker.js','sceneWorker.js.map','resourceWorker.js.map'].includes(file)){response.setHeader('Content-Type',file.endsWith('.map')?'application/json':'text/javascript');response.end(await readFile(resolve(out,'build',file)));return;}
      const match=/^\/case\/([A-Za-z0-9]+)\/(.+)$/.exec(path),f=match&&fixtures.get(match[1]);if(!f){response.writeHead(404).end();return;}
      const target=match[2];if(target==='root'){report.http.push({resource:match[1],kind:'root',bytes:f.rootBytes.length});response.writeHead(200,{'Content-Length':f.rootBytes.length});response.end(f.rootBytes);return;}
      if(target==='oracle/positions'||target==='oracle/indices'){const body=target.endsWith('positions')?f.positions:f.indices;report.http.push({resource:match[1],kind:target,bytes:body.length});response.writeHead(200,{'Content-Length':body.length});response.end(body);return;}
      if(target==='details'){const range=request.headers.range,d=f.details.find(x=>range===`bytes=${x.segment.storedByteOffset}-${x.segment.storedByteOffset+x.bytes.length-1}`);if(!d){response.writeHead(416).end();return;}report.http.push({resource:match[1],kind:'detailRange',range,bytes:d.bytes.length});response.writeHead(206,{'Content-Length':d.bytes.length,'Content-Range':`bytes ${d.segment.storedByteOffset}-${d.segment.storedByteOffset+d.bytes.length-1}/${d.container.byteLength}`});response.end(d.bytes);return;}response.writeHead(404).end();
    })().catch(error=>{report.errors.push(String(error));response.destroy(error);});});await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});const origin=`http://127.0.0.1:${server.address().port}`;
    browser=await chromium.launch({executablePath:config.browserExecutable,headless:true});report.browserLaunched=true;await writeFile(resolve(out,'launch.json'),JSON.stringify({pid:process.pid,priorBrowserRuns:browserRuns,currentBrowserRun:browserRuns+1,maximumBrowserRuns:config.maximumBrowserRuns}));watchdog=setTimeout(()=>{report.watchdogExpired=true;void browser.close();},config.timeoutMs);
    for(const c of config.cases){const f=fixtures.get(c.resource),url=origin+'/case/'+c.resource,rootRequest={url:url+'/root',byteLength:f.root.byteLength,storedByteLength:f.root.storedByteLength,sha256:f.root.sha256,crc32:f.root.crc32},details=c.cut==='full'?f.details.map(d=>({url:url+'/details',pageIndex:d.segment.pageIndex,byteLength:d.segment.byteLength,paddedByteLength:d.segment.paddedByteLength,storedByteLength:d.segment.storedByteLength,storedByteOffset:d.segment.storedByteOffset,containerByteLength:d.container.byteLength,sha256:d.segment.sha256,crc32:d.segment.crc32,dependencyPageIndices:d.segment.dependencyPageIndices})):[],input={legacy:c.legacy,request:{root:rootRequest,details,pageCount:f.resource.pageCount,cut:c.cut},rootRequest,center:f.mesh.boundsOrigin,radius:f.mesh.boundsRadius,color:f.mesh.color,doubleSided:f.mesh.twoSided,positionPrecision:f.mesh.positionPrecision},row={id:c.id,cut:c.cut,runs:[]};report.runs.push(row);
      for(const oracle of c.oracle?[false,true]:[false]){
        const page=await browser.newPage({viewport:{width:config.width,height:config.height},deviceScaleFactor:1});page.on('pageerror',error=>report.errors.push(error.message));await page.goto(origin);
        const actual=await page.evaluate(async ({url,input,oracle,label})=>{document.querySelector('#label').textContent=label;const worker=new Worker(url+'/sceneWorker.js',{type:'module'}),pending=new Map();let id=0;window.command=(type,args={})=>new Promise((resolve,reject)=>{const key=++id;pending.set(key,{resolve,reject});worker.postMessage({type,id:key,...args},args.canvas?[args.canvas]:[]);});worker.onmessage=e=>{const p=pending.get(e.data.id);pending.delete(e.data.id);if(e.data.type==='failure')p.reject(new Error(e.data.message));else p.resolve(e.data.result);};worker.onerror=e=>{for(const p of pending.values())p.reject(new Error(e.message));};return await window.command('start',{canvas:document.querySelector('canvas').transferControlToOffscreen(),url,input,oracle});},{url,input,oracle,label:`${c.id} / ${oracle?(config.sourceOracle.resources.includes(c.resource)?'INPUT GLB ORACLE':'FALLBACK ORACLE'):'NATIVE GPU'} / ${c.cut} cut / HDR Off / AA Off / ${config.width}x${config.height}`});
        row.runs.push({oracle,...actual});await writeFile(resolve(out,'partial.json'),JSON.stringify(report,null,2));assert.equal(/swiftshader|software|warp/i.test(JSON.stringify(actual.adapter)),false);assert.equal(actual.after.serial-actual.before.serial,32);assert.equal(actual.after.bufferCreates,actual.before.bufferCreates);assert.equal(actual.after.computes,actual.before.computes);assert.equal(actual.after.completions,0);assert.deepEqual(actual.errors,[]);
        if(!oracle){assert.equal(actual.after.computes,c.legacy?1:2);if(c.expectedRootClusters){
          // Codex, 2026-11-13: assert real decoded indices, not just the CPU's predicted triangle count.
          // An incomplete cross-page group must not contribute even its resident root-page clusters.
          const selected=actual.metadata.selectedClusters;assert.deepEqual(selected.map(x=>[x.page,x.cluster]),c.expectedRootClusters);assert.equal(actual.metadata.triangleCount,c.expectedTriangles);assert.equal(actual.decoded.indices.length,c.expectedTriangles*3);
          for(const cluster of selected)for(let i=cluster.indexBase;i<cluster.indexBase+cluster.triangleCount*3;i++){const vertex=actual.decoded.indices[i];assert.ok(vertex>=cluster.vertexBase&&vertex<cluster.vertexBase+cluster.vertexCount,`GPU index ${i} escaped root cluster ${cluster.cluster}.`);}
          row.rootOwnership={triangleCount:actual.metadata.triangleCount,indexCount:actual.decoded.indices.length,selectedClusters:selected,gpuIndicesWithinSelectedClusters:true,independentCoarsePixelOracle:false};
        }if(c.oracle){try{row.numeric=compareNativeGeometry(actual.decoded,f.positions,f.tangents,f.indices);}catch(error){row.numericFailure=error.stack;}}}
        await page.screenshot({path:resolve(out,c.id+(oracle?'-oracle':'-native')+'-labelled.png')});
        for(const pose of ['front','side','restored']){if(pose!=='front')await page.evaluate(side=>window.command('move',{side}),pose==='side');await page.locator('canvas').screenshot({style:'#label{visibility:hidden !important}',path:resolve(out,c.id+(oracle?'-oracle':'-native')+'-'+pose+'.png')});}
        const remaining=await page.evaluate(()=>window.command('destroy'));row.runs.at(-1).remaining=remaining;assert.deepEqual(remaining,{buffers:0,textures:0,registry:0,requests:0,resourceClosed:true,errors:[]});await page.close();
      }
      const comparison=await browser.newPage();row.pixels=[];for(const pose of ['front','side','restored']){const a=(await readFile(resolve(out,c.id+'-native-'+pose+'.png'))).toString('base64'),b=c.oracle?(await readFile(resolve(out,c.id+'-oracle-'+pose+'.png'))).toString('base64'):undefined,pixels=await _pixels(comparison,a,b);row.pixels.push({pose,...pixels});assert.equal(pixels.width,config.width);assert.equal(pixels.height,config.height);assert.ok(pixels.foreground>1000,JSON.stringify(pixels));if(c.oracle)assert.ok(pixels.maximum<=2,`${c.id}/${pose}: ${JSON.stringify(pixels)}`);}await comparison.close();
      assert.equal(createHash('sha256').update(await readFile(resolve(out,c.id+'-native-front.png'))).digest('hex'),createHash('sha256').update(await readFile(resolve(out,c.id+'-native-restored.png'))).digest('hex'));
      // A numerical failure must not discard adverse screenshots or skip explicit native teardown evidence.
      if(row.numericFailure)throw new Error(row.numericFailure);
    }
    assert.deepEqual(report.errors,[]);assert.equal(report.http.filter(x=>x.kind==='detailRange').length,1);report.status='passed';
  }catch(error){report.status='failed';report.failure=error.stack;throw error;}
  finally{clearTimeout(watchdog);await browser?.close();if(server){server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}await writeFile(resolve(out,'results.json'),JSON.stringify(report,null,2));process.stdout.write(JSON.stringify({status:report.status,output:out,cases:report.runs.map(x=>({id:x.id,numeric:x.numeric,pixels:x.pixels})),failure:report.failure})+'\n');}
}
if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url)await main(resolve(process.argv[2]??'tools/nanite/interop/webNativePagesConfig.json'));
