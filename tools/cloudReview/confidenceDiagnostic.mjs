import { build } from 'esbuild';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import path from 'node:path';
import { sha256 } from '../cloudAlphaHistory/archives.mjs';

async function main() {
  const config = JSON.parse(await readFile(process.argv[2] ?? 'tools/cloudReview/confidenceConfig.json','utf8'));
  const baseline = JSON.parse(await readFile(config.baselineReport,'utf8'));
  const sources = new Map(baseline.inputs.map(row=>[row.path,row]));
  const pointer = JSON.parse(await readFile(config.assetPointer,'utf8'));
  const manifest = JSON.parse(await readFile(pointer.path,'utf8'));
  const stamp = new Date().toISOString().replaceAll(':','-');
  const evidence = config.evidence + '/' + stamp;
  await mkdir(evidence,{recursive:true});
  const inputs = [];
  const width = config.extent?.width ?? 160, height = config.extent?.height ?? 90;
  const camera = config.camera ?? { view: { destination: { x: 6378537, y: 0, z: 0 }, orientation: { direction: { x: .2, y: .97, z: 0 }, up: { x: 1, y: 0, z: 0 } } } };
  const compiled = await build({
    entryPoints: {mapzeta:'src/index.ts','workers/sceneWorker':'src/render/sceneWorker.ts','workers/resourceWorker':'src/resource/resourceWorker.ts'},
    outdir:config.output,bundle:true,splitting:true,format:'esm',platform:'browser',target:'es2022',loader:{'.wgsl':'text'},metafile:true,
    plugins:[{name:'frozen-confidence-review',setup(plugin){
      plugin.onLoad({filter:/\.(ts|mjs|js|wgsl|json)$/,namespace:'file'},async args=>{
        const file=path.relative(process.cwd(),args.path).replaceAll('\\','/');
        const old=sources.get(file);
        const selected=config.sourceFiles?.[file];
        const override=config.overrides.includes(file)||selected!==undefined;
        if (!old && !file.startsWith('tests/')) throw new Error('Unknown product input: '+file);
        const bytes=await readFile(selected ?? (override||!old?file:old.archive));
        if(old&&!override&&sha256(bytes)!==old.sha256)throw new Error('Archive changed: '+file);
        inputs.push({path:file,sha256:sha256(bytes),baselineSHA:old?.sha256});
        const contents=(file==='src/render/sceneWorker.ts'?'import '+JSON.stringify(path.resolve('tests/browser/cloudTemporal/denoising/confidenceProbe.mjs'))+';\n':'')+bytes.toString();
        const ext=path.extname(file);
        return {contents,loader:ext==='.wgsl'?'text':ext==='.ts'?'ts':ext==='.json'?'json':'js'};
      });
    }}],
  });
  await writeFile(evidence+'/inputs.json',JSON.stringify(inputs,null,2));
  if(config.prepareOnly){console.log(JSON.stringify({prepared:true,evidence,inputs:inputs.length,nativeRun:false}));return;}
  const routes=new Map(manifest.assets.map(row=>[row.route,{path:row.path}]));
  for(const file of Object.keys(compiled.metafile.outputs))routes.set('/dist/'+file.slice(config.output.length+1),{path:file});
  const html=`<!doctype html><meta charset="utf-8"><title>Cloud history convergence diagnostic</title><div id="viewer" style="width:${width}px;height:${height}px"></div><pre id="status">Preparing actual Scene…</pre><script type="module">
import {Viewer} from '/dist/mapzeta.js';
const status=document.getElementById('status');let viewer;
async function run(){
viewer=await Viewer.create('viewer',{width:${width},height:${height},pixelRatio:1,globe:{baseColor:[.4,.48,.32,1],maximumScreenSpaceError:100000},camera:${JSON.stringify(camera)},clock:{shouldAnimate:false},environment:{atmosphere:{enabled:true,quality:'low'},naturalLighting:{exposureEV100:15,moonEnabled:false},light:{kind:'directional',direction:[-1,-.3,-.5],illuminanceLux:100000},sky:true,sunBloom:false,clouds:{enabled:true,coverage:.25,assets:{weather:'/dist/assets/local_weather.png',turbulence:'/dist/assets/turbulence.png',shape:'/dist/assets/shape.bin',detail:'/dist/assets/shape_detail.bin',stbn:'/dist/assets/stbn.bin'}}},hdrConfiguration:{enabled:true,pipeline:'cesium'},antiAliasingConfiguration:{mode:'taa'}});
await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(new Error('Scene preparation deadline: '+JSON.stringify({visibility:document.visibilityState,state:viewer.scene.getSnapshot()}))),60000);function check(){const s=viewer.scene.getSnapshot();status.textContent=JSON.stringify({visibility:document.visibilityState,environment:s.environment?.status,hdr:s.hdr?.status,aa:s.antiAliasing?.status});if(s.environment?.status==='failed'){clearTimeout(timer);reject(new Error(s.environment.error));}if(s.environment?.status==='ready'&&s.hdr?.status==='ready'&&s.antiAliasing?.status==='ready'){clearTimeout(timer);viewer.removeEventListener('environmentState',check);viewer.removeEventListener('hdrState',check);viewer.removeEventListener('antiAliasingState',check);resolve();}}viewer.addEventListener('environmentState',check);viewer.addEventListener('hdrState',check);viewer.addEventListener('antiAliasingState',check);check();});
await viewer.configureRenderLoop({enabled:false,targetFrameRate:240});status.textContent='Running bounded cloud diagnostic…';
const channel=new MessageChannel();const result=await new Promise((resolve,reject)=>{const timeout=setTimeout(()=>reject(new Error('Diagnostic deadline')),60000);channel.port1.onmessage=e=>{clearTimeout(timeout);e.data.error?reject(new Error(e.data.error)):resolve(e.data.result);};viewer._bridge._worker.postMessage({type:'cloudConfidenceReview',action:${JSON.stringify(config.action ?? 'controls')},sequenceOptions:${JSON.stringify(config.sequenceOptions ?? null)},port:channel.port2},[channel.port2]);});
channel.port1.close();if(result.data){await fetch('/sequence',{method:'POST',body:result.data});delete result.data;await fetch('/result',{method:'POST',body:JSON.stringify(result)});status.textContent='Saved '+result.metadata.frames.length+' actual cloud frames with matching full-kernel reference.';}else{await fetch('/result',{method:'POST',body:JSON.stringify(result)});const last=result.rows.slice(-16);status.textContent=JSON.stringify({adapter:result.adapter,statistics:result.statistics.status,controls:result.controls.status,first:result.rows[0],lastFreshCounts:last.map(x=>x.fresh.count),lastNonfreshCounts:last.map(x=>x.target.count)},null,2);}
}
run().catch(async error=>{status.textContent=String(error);await fetch('/result',{method:'POST',body:JSON.stringify({error:String(error)})});}).finally(()=>viewer?.destroy());
</script>`;
  const server=createServer(async(request,response)=>{
    try{
      if(request.url==='/'&&request.method==='GET'){response.writeHead(200,{'Content-Type':'text/html;charset=utf-8'});response.end(html);return;}
      if(request.url==='/sequence'&&request.method==='POST'){
        const length=Number(request.headers['content-length']);
        if(!Number.isInteger(length)||length<1||length>64*1024*1024){response.writeHead(413);response.end();return;}
        await pipeline(request,createWriteStream(evidence+'/sequence.bin',{flags:'wx'}));response.end('saved');return;
      }
      if(request.url==='/result'&&request.method==='POST'){
        let body='';for await(const chunk of request){body+=chunk;if(body.length>2000000){response.writeHead(413);response.end();return;}}
        JSON.parse(body);
        const retained=evidence+'/result-'+Date.now()+'.json';
        await writeFile(retained,body,{flag:'wx'});
        try { await writeFile(evidence+'/result.json',body,{flag:'wx'}); }
        catch(error) { if(error.code!=='EEXIST')throw error; }
        response.end('saved');console.log('Saved '+retained);return;
      }
      const row=routes.get(new URL(request.url,'http://127.0.0.1').pathname);if(!row){response.writeHead(404);response.end();return;}
      response.writeHead(200,{'Content-Type':request.url.endsWith('.js')?'text/javascript':request.url.endsWith('.png')?'image/png':'application/octet-stream'});response.end(await readFile(row.path));
    }catch(error){console.error(error);response.writeHead(500);response.end();}
  });
  server.listen(config.port,'127.0.0.1',()=>console.log(JSON.stringify({url:'http://127.0.0.1:'+config.port+'/',evidence,inputs:inputs.length})));
}
await main();
