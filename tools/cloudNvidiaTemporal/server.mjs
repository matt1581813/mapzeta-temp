import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';

/** Reconstruct a route only from reviewed prefix + archived original bytes, or one frozen small file.
 * @param {{archive?:string,original?:{archive:string,sha256:string},prefix?:{archive:string,sha256:string},sha256:string}} row Manifest route.
 * @returns {Promise<Buffer>} Exact served bytes. @throws {Error} Any frozen identity drift.
 */
export async function routeBytes(row){let bytes;if(row.original){const original=await readFile(row.original.archive),prefix=await readFile(row.prefix.archive);if(sha256(original)!==row.original.sha256||sha256(prefix)!==row.prefix.sha256)throw new Error('Frozen Worker constituent changed');bytes=Buffer.concat([prefix,original]);}else bytes=await readFile(row.archive);if(sha256(bytes)!==row.sha256)throw new Error('Frozen HTTP route changed: '+row.route);return bytes;}
/** Start a loopback-only explicit whitelist, with no browser, GPU or arbitrary filesystem routes.
 * @param {{routes:Array<{route:string,contentType:string,sha256:string}>}} manifest Frozen route mapping.
 * @returns {Promise<{url:string,server:import('node:http').Server}>} Listening server; caller must close it.
 * @throws {Error} Listen failure.
 */
export async function startServer(manifest){const routes=new Map(manifest.routes.map(row=>[row.route,row]));const server=createServer(async(request,response)=>{try{const row=routes.get(new URL(request.url,'http://127.0.0.1').pathname);if(!row){response.writeHead(404).end();return;}if(request.method!=='GET'&&request.method!=='HEAD'){response.writeHead(405).end();return;}const bytes=await routeBytes(row);response.writeHead(200,{'Content-Type':row.contentType,'Cache-Control':'no-store'}).end(request.method==='HEAD'?undefined:bytes);}catch{response.writeHead(500).end('Frozen route verification failed');}});await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',()=>{server.off('error',reject);resolve();});});return {server,url:'http://127.0.0.1:'+server.address().port};}
/** @param {import('node:http').Server} server Owned loopback server. @returns {Promise<void>} Fully closed listener/connections. @throws {Error} Native close failure. */
export async function closeServer(server){await new Promise((resolve,reject)=>{server.close(error=>error?reject(error):resolve());server.closeAllConnections();});}
/** Verify every real localhost route and close the listener even on failure.
 * @param {{routes:object[]}} manifest SHA-bound route records. @returns {Promise<object[]>} Actual served identities.
 * @throws {Error} Fetch, SHA, byte count, missing-route or shutdown failure.
 */
export async function verifyHttp(manifest){const opened=await startServer(manifest),results=[];try{for(const row of manifest.routes){const response=await fetch(opened.url+row.route,{signal:AbortSignal.timeout(10000)});if(!response.ok)throw new Error('HTTP '+response.status+': '+row.route);const bytes=new Uint8Array(await response.arrayBuffer()),actual=sha256(bytes);if(actual!==row.sha256||bytes.length!==row.bytes)throw new Error('Actual served-byte SHA mismatch');results.push({route:row.route,sha256:actual,bytes:bytes.length});}if((await fetch(opened.url+'/not-allowed')).status!==404)throw new Error('HTTP whitelist bypass');}finally{await closeServer(opened.server);}return results;}
/** @param {Uint8Array|string} bytes Exact source/route bytes. @returns {string} SHA256. */
export function sha256(bytes){return createHash('sha256').update(bytes).digest('hex');}
