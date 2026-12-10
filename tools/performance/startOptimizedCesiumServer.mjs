import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {resolve,relative,sep,extname} from 'node:path';
import {createHash} from 'node:crypto';
import {projectRoot} from '../projectTools.mjs';

const reference='artifacts/migration/optimizedCesiumComparison/reference';

/** Serve the archived optimized engine and the current MapZeta fixture in one isolated host.
 * Modification: Codex,2026-11-01;verify frozen auxiliary CPU TaskProcessor files before starting the isolated server.
 * @param {string} output Run directory receiving exact requested source/asset identities.
 * @returns {Promise<{server:import('node:http').Server,url:string,records:Map<string,{path:string,sha256:string,count:number}>}>} Caller-owned server and host-only unique-request accounting.
 * @throws {Error} Reference SHA mismatch,read or native listen failure;never falls back to legacy Source.
 */
export async function startOptimizedCesiumServer(output){
  const formal=JSON.parse(await readFile(resolve(projectRoot,reference,'provenance.json'),'utf8'));
  for(const row of formal.outputs)assert.equal(_sha(await readFile(resolve(projectRoot,row.snapshot))),row.sha256,row.snapshot);
  const helpers=JSON.parse(await readFile(resolve(projectRoot,reference,'taskWorkerManifest.json'),'utf8'));
  for(const row of helpers.rows)assert.equal(_sha(await readFile(resolve(projectRoot,row.path))),row.sha256,row.path);
  const records=new Map(),server=createServer((request,response)=>{void _serve(request,response,records);});
  await new Promise((done,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',done);});
  return {server,url:'http://127.0.0.1:'+server.address().port,records,output};
}

/** @private Hash exact retained response bytes outside either render realm. */
function _sha(bytes){return createHash('sha256').update(bytes).digest('hex');}

/** Route only fixture,archived runtime/assets and current explicit built paths.
 * @private
 * @param {import('node:http').IncomingMessage} request Owned test request.
 * @param {import('node:http').ServerResponse} response Owned HTTP response.
 * @param {Map<string,{path:string,sha256:string,count:number}>} records Unique requested files and repeats;no frame RPC or request interception.
 * @returns {Promise<void>} Real file bytes or an explicit HTTP error.
 * @throws {never} Request-boundary file/URL errors become failed HTTP responses and remain visible to the runner.
 */
async function _serve(request,response,records){
  try{
    const path=decodeURIComponent(new URL(request.url,'http://fixture').pathname);let root,tail;
    if(path.startsWith('/Build/CesiumUnminified/')){root=reference+'/runtime/Build/CesiumUnminified';tail=path.slice('/Build/CesiumUnminified/'.length);}
    else if(path.startsWith('/packages/')){root=reference+'/runtime/packages';tail=path.slice('/packages/'.length);}
    else if(path.startsWith('/legacyFixture/')){root=reference+'/tools';tail=path.slice('/legacyFixture/'.length);}
    else if(path.startsWith('/sharedImagery/')){root=reference+'/assets/NaturalEarthII';tail=path.slice('/sharedImagery/'.length);}
    else if(path.startsWith('/tests/browser/')){root='tests/browser';tail=path.slice('/tests/browser/'.length);}
    else if(path.startsWith('/dist/')){root='dist';tail=path.slice('/dist/'.length);}
    else if(path.startsWith('/testAssets/')){root='.tmp/.build/browserTests';tail=path.slice('/testAssets/'.length);}
    else{response.writeHead(404).end();return;}
    const absoluteRoot=resolve(projectRoot,root),file=resolve(absoluteRoot,tail),child=relative(absoluteRoot,file);
    if(child==='..'||child.startsWith('..'+sep)||resolve(absoluteRoot,child)!==file){response.writeHead(403).end();return;}
    const bytes=await readFile(file),record=records.get(path);
    if(record===undefined)records.set(path,{path:relative(projectRoot,file).replaceAll('\\','/'),sha256:_sha(bytes),count:1});else record.count++;
    const suffix=extname(file),type=suffix==='.js'||suffix==='.mjs'?'text/javascript':suffix==='.html'?'text/html; charset=utf-8':suffix==='.css'?'text/css':suffix==='.json'?'application/json':suffix==='.jpg'?'image/jpeg':suffix==='.png'?'image/png':suffix==='.svg'?'image/svg+xml':'application/octet-stream';
    response.writeHead(200,{'Content-Type':type,'Cache-Control':'no-store'}).end(bytes);
  }catch(error){response.writeHead(error.code==='ENOENT'?404:400).end('Matched engine fixture request failed');}
}
