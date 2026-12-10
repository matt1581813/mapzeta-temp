import assert from 'node:assert/strict';
import {readFile,writeFile,mkdir,readdir} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {createServer} from 'node:http';
import {resolve,dirname} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {build} from 'esbuild';
import {chromium} from 'playwright-core';

const project=resolve(dirname(fileURLToPath(import.meta.url)),'../../..');
/** @private Compare GPU native output against the separately exported fallback, allowing only the frozen position grid error. */
function _numeric(decoded,positions,tangents,indices){
  const raw=new Float32Array(positions.buffer,positions.byteOffset,positions.byteLength/4),reference=Array.from(raw,x=>x*.01),normal=[];
  for(let v=0;v<raw.length/3;v++)for(let a=0;a<3;a++)normal.push(Math.max(-1,tangents.readInt8(v*8+4+a)/127));
  const map=[],used=new Set();let maximumPositionError=0,minimumNormalDot=1;
  for(let v=0;v<decoded.positions.length/3;v++){
    let match=-1,best=Infinity;
    for(let r=0;r<raw.length/3;r++){
      if(used.has(r))continue;let distance=0,dot=0,norm=0;
      for(let a=0;a<3;a++){distance=Math.max(distance,Math.abs(decoded.positions[v*3+a]-reference[r*3+a]));dot+=decoded.normals[v*3+a]*normal[r*3+a];norm+=normal[r*3+a]**2;}
      dot/=Math.sqrt(norm);if(distance<=.00063&&dot>=.999&&distance<best){best=distance;match=r;}
    }
    assert.notEqual(match,-1,`Unmatched native vertex ${v}: ${decoded.positions.slice(v*3,v*3+3)} / ${decoded.normals.slice(v*3,v*3+3)}`);used.add(match);map.push(match);maximumPositionError=Math.max(maximumPositionError,best);
    let dot=0,norm=0;for(let a=0;a<3;a++){dot+=decoded.normals[v*3+a]*normal[match*3+a];norm+=normal[match*3+a]**2;}minimumNormalDot=Math.min(minimumNormalDot,dot/Math.sqrt(norm));
  }
  // Attribute-equivalent duplicate vertices are compared by their geometry identity, not arbitrary fallback numbering.
  /** Preserve winding by allowing cyclic rotation only. */
  const triangleKey=ids=>{const keys=ids.map(i=>[...reference.slice(i*3,i*3+3),...normal.slice(i*3,i*3+3)].map(x=>x.toFixed(5)).join(','));return [keys.join('|'),[keys[1],keys[2],keys[0]].join('|'),[keys[2],keys[0],keys[1]].join('|')].sort()[0];};
  const expected=[],actual=[];
  for(let i=0;i<indices.byteLength;i+=12)expected.push(triangleKey([indices.readUInt32LE(i),indices.readUInt32LE(i+4),indices.readUInt32LE(i+8)]));
  for(let i=0;i<decoded.indices.length;i+=3){const ids=decoded.indices.slice(i,i+3);for(const v of ids)assert.ok(v<map.length,`Native index out of range: ${v}`);actual.push(triangleKey(ids.map(v=>map[v])));}
  assert.deepEqual(actual.sort(),expected.sort());return {vertices:map.length,triangles:actual.length,maximumPositionError,minimumNormalDot,directedTriangleMultisetEqual:true};
}

/** Run one finite real two-Worker/native-GPU root acceptance, retaining failures and source identities.
 * @param {string} configPath Fixed input/output/browser/attempt-budget JSON; no asset paths are inferred or downloaded.
 * @returns {Promise<void>} Saves numerical, native cadence/lifecycle, presentation and independent-oracle evidence.
 * @throws {Error} A failed frozen gate, native error, timeout, or exhausted three-attempt budget.
 */
export async function main(configPath){
  const config=JSON.parse(await readFile(configPath,'utf8')),root=resolve(config.outputDirectory),attempts=(await readdir(root)).filter(x=>/^attempt\d+$/.test(x)).length;
  assert.ok(attempts<config.maximumAttempts,'Frozen browser budget exhausted.');const out=resolve(root,`attempt${attempts+1}`);await mkdir(out);
  const report={status:'running',scope:'single native root/opaque/AA off/HDR off; not complete Nanite or performance acceptance',config,errors:[],counts:{},runs:[]};let server,browser,watchdog;
  try {
    const compiled=await build({absWorkingDir:project,entryPoints:{sceneWorker:'tests/browser/nativeRoot/sceneWorker.ts',resourceWorker:'tests/browser/nativeRoot/resourceWorker.ts'},bundle:true,format:'esm',platform:'browser',target:'es2022',outdir:resolve(out,'build'),loader:{'.wgsl':'text'},metafile:true,sourcemap:true});
    const sources=[];for(const file of Object.keys(compiled.metafile.inputs))sources.push({path:file,sha256:createHash('sha256').update(await readFile(resolve(project,file))).digest('hex')});
    await writeFile(resolve(out,'sources.json'),JSON.stringify({sources,metafile:compiled.metafile},null,2));
    const manifest=JSON.parse(await readFile(resolve(config.encodedDirectory,'manifest.json'),'utf8')),block=manifest.blocks.find(x=>x.id===config.rootId),unsupported=manifest.blocks.find(x=>x.id===config.unsupportedRootId);
    assert.equal(manifest.prototypeVersion,3);assert.equal(block.sha256,'4573dba34d3ad1e747dad1defce06c678c1f0e8eb061e6566d04f3bf6786edaa');
    const bytes=await readFile(resolve(config.encodedDirectory,block.file)),unsupportedBytes=await readFile(resolve(config.encodedDirectory,unsupported.file)),positions=await readFile(resolve(config.rawDirectory,'mesh93.positions.bin')),tangents=await readFile(resolve(config.rawDirectory,'mesh93.tangents.bin')),indices=await readFile(resolve(config.rawDirectory,'mesh93.indices.bin'));
    await writeFile(resolve(out,'inputs.json'),JSON.stringify({manifestSha:createHash('sha256').update(await readFile(resolve(config.encodedDirectory,'manifest.json'))).digest('hex'),block,unsupported,mesh:manifest.meshes.find(x=>x.root===config.rootId),encodedSHA:createHash('sha256').update(bytes).digest('hex')},null,2));
    server=createServer((request,response)=>{const url=new URL(request.url,'http://localhost'),path=url.pathname;report.counts[path]=(report.counts[path]??0)+1;
      if(path==='/'){response.setHeader('Content-Type','text/html');response.end(`<style>html,body{margin:0;background:black}canvas{display:block}#label{position:absolute;top:8px;left:8px;color:white;background:#000b;padding:8px;font:16px monospace}</style><canvas width="${config.width}" height="${config.height}"></canvas><div id="label">Native root mesh93 / 44 vertices / 32 triangles / HDR Off / AA Off / ${config.width}x${config.height}</div>`);return;}
      const data=path==='/root'?bytes:path==='/truncated'?bytes.subarray(0,bytes.length-1):path==='/unsupported'?unsupportedBytes:path==='/oracle/positions'?positions:path==='/oracle/indices'?indices:undefined;
      if(path==='/slow'){response.writeHead(200);response.write(bytes.subarray(0,1));const timer=setTimeout(()=>response.end(bytes.subarray(1)),1000);response.on('close',()=>clearTimeout(timer));return;}
      if(data){response.writeHead(200,{'Content-Type':'application/octet-stream','Content-Length':data.length});response.end(data);return;}
      if(['/sceneWorker.js','/resourceWorker.js','/sceneWorker.js.map','/resourceWorker.js.map'].includes(path)){response.setHeader('Content-Type',path.endsWith('.map')?'application/json':'text/javascript');void readFile(resolve(out,'build',path.slice(1))).then(data=>response.end(data),error=>{report.errors.push(String(error));response.writeHead(500).end();});return;}
      response.writeHead(404).end();
    });await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});const url=`http://127.0.0.1:${server.address().port}`;
    browser=await chromium.launch({executablePath:config.browserExecutable,headless:true});watchdog=setTimeout(()=>{report.watchdogExpired=true;void browser.close();},config.timeoutMs);
    const request={url:url+'/root',byteLength:block.byteLength,storedByteLength:block.storedByteLength,sha256:block.sha256,crc32:block.crc32},unsupportedRequest={url:url+'/unsupported',byteLength:unsupported.byteLength,storedByteLength:unsupported.storedByteLength,sha256:unsupported.sha256,crc32:unsupported.crc32};
    for(const oracle of [false,true]){
      const page=await browser.newPage({viewport:{width:config.width,height:config.height},deviceScaleFactor:1});page.on('pageerror',error=>report.errors.push(error.message));await page.goto(url);
      const result=await page.evaluate(async ({url,request,unsupportedRequest,oracle})=>{
        document.querySelector('#label').textContent=(oracle?'INDEPENDENT FALLBACK ORACLE':'NATIVE GPU ROOT CANDIDATE')+' / mesh93 / HDR Off / AA Off / 2560x1440';
        const w=new Worker(url+'/sceneWorker.js',{type:'module'}),pending=new Map();let id=0;window.worker=w;
        window.command=(type,options={})=>new Promise((resolve,reject)=>{const current=++id;pending.set(current,{resolve,reject});const transfer=options.canvas?[options.canvas]:[];w.postMessage({type,id:current,...options},transfer);});
        w.onmessage=event=>{const m=event.data,p= pending.get(m.id);pending.delete(m.id);if(m.type==='failure')p.reject(new Error(m.message));else p.resolve(m.result);};w.onerror=event=>{for(const p of pending.values())p.reject(new Error(event.message));};
        return await window.command('start',{canvas:document.querySelector('canvas').transferControlToOffscreen(),url,request,unsupported:unsupportedRequest,oracle});
      },{url,request,unsupportedRequest,oracle});
      report.runs.push({oracle,...result});await writeFile(resolve(out,'partial.json'),JSON.stringify(report,null,2));
      assert.equal(/swiftshader|software|warp/i.test(JSON.stringify(result.adapter)),false);assert.equal(result.after.serial-result.before.serial,32);assert.equal(result.after.bufferCreates,result.before.bufferCreates);assert.equal(result.after.computes,result.before.computes);assert.equal(result.after.completions,0);assert.deepEqual(result.errors,[]);
      if(!oracle){assert.equal(result.after.computes,1);report.numeric=_numeric(result.decoded,positions,tangents,indices);assert.match(result.decoded.rejected[0],/integrity mismatch/);assert.match(result.decoded.rejected[1],/encoded length mismatch/);assert.match(result.decoded.rejected[2],/Only one independent root cluster/);assert.equal(result.decoded.cancelled,'AbortError');}
      // Keep a labelled presentation for human inspection. Numeric PNG comparisons contain only canvas pixels:
      // Playwright element screenshots otherwise include overlapping DOM labels with different candidate/oracle text.
      await page.screenshot({path:resolve(out,oracle?'oracle-labelled.png':'native-labelled.png')});
      await page.locator('canvas').screenshot({style:'#label{visibility:hidden !important}',path:resolve(out,oracle?'oracle-front.png':'native-front.png')});
      await page.evaluate(()=>window.command('move',{side:true}));await page.locator('canvas').screenshot({style:'#label{visibility:hidden !important}',path:resolve(out,oracle?'oracle-side.png':'native-side.png')});
      await page.evaluate(()=>window.command('move',{side:false}));await page.locator('canvas').screenshot({style:'#label{visibility:hidden !important}',path:resolve(out,oracle?'oracle-restored.png':'native-restored.png')});
      const remaining=await page.evaluate(()=>window.command('destroy'));report.runs.at(-1).remaining=remaining;assert.deepEqual(remaining,{buffers:0,textures:0,registry:0,requests:0,resourceClosed:true,errors:[]});await page.close();
    }
    const comparison=await browser.newPage();report.pixels=[];
    for(const pose of ['front','side','restored']){
      const a=(await readFile(resolve(out,`native-${pose}.png`))).toString('base64'),b=(await readFile(resolve(out,`oracle-${pose}.png`))).toString('base64');
      const pixels=await comparison.evaluate(async ({a,b})=>{
        /** Decode actual compositor screenshots; this is an oracle, not a substitute renderer. */
        async function rgba(base64){const image=new Image();image.src='data:image/png;base64,'+base64;await image.decode();const c=document.createElement('canvas');c.width=image.width;c.height=image.height;const ctx=c.getContext('2d');ctx.drawImage(image,0,0);return {width:c.width,height:c.height,bytes:ctx.getImageData(0,0,c.width,c.height).data};}
        const x=await rgba(a),y=await rgba(b);let maximum=0,different=0,foreground=0;
        for(let i=0;i<x.bytes.length;i++){const delta=Math.abs(x.bytes[i]-y.bytes[i]);maximum=Math.max(maximum,delta);if(delta>2)different++;if(i%4===0&&x.bytes[i]>70&&x.bytes[i+1]>70&&x.bytes[i+2]>70)foreground++;}
        return {width:x.width,height:x.height,maximum,different,foreground};
      },{a,b});report.pixels.push({pose,...pixels});assert.equal(pixels.width,config.width);assert.equal(pixels.height,config.height);assert.ok(pixels.foreground>1000,JSON.stringify(pixels));assert.ok(pixels.maximum<=2,JSON.stringify(pixels));
    }
    await comparison.close();assert.deepEqual(report.errors,[]);assert.equal(report.counts['/oracle/positions'],1);assert.equal(report.counts['/oracle/indices'],1);report.status='passed';
  }catch(error){report.status='failed';report.failure=error.stack;throw error;}
  finally {clearTimeout(watchdog);await browser?.close();await new Promise(resolve=>server?server.close(resolve):resolve());await writeFile(resolve(out,'results.json'),JSON.stringify(report,null,2));process.stdout.write(JSON.stringify({status:report.status,output:out,numeric:report.numeric,failure:report.failure})+'\n');}
}
if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url)await main(resolve(process.argv[2]??'tools/nanite/interop/webNativeRootConfig.json'));
