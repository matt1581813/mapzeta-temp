import {readFile,writeFile,mkdir,readdir} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import path from 'node:path';

/** Freeze pre-edit source bytes without changing the accepted first-stage store.
 * @param {string} configPath Stage-two paths and offline-only gate.
 * @returns {Promise<void>} Writes a content-addressed baseline once.
 * @throws {Error} Existing manifest or filesystem failure.
 */
export async function main(configPath){
 const c=JSON.parse(await readFile(configPath,'utf8')),root=c.artifacts+'/baseline',rows=[];
 await mkdir(root+'/sourceStore',{recursive:true});
 for(const directory of ['src','tests/browser/cloudTemporal','tests/render/volume/cloudTemporal','tests/fixtures/cloudTemporal','tools/cloudTemporal'])await _visit(directory,rows,root);
 await writeFile(root+'/manifest.json',JSON.stringify({createdAt:new Date().toISOString(),rows},null,2)+'\n',{flag:'wx'});
 console.log(JSON.stringify({files:rows.length,bytes:rows.reduce((sum,row)=>sum+row.bytes,0)}));
}
/** @private Archive exact files, excluding only this new temporal tool subtree.
 * @param {string} directory Source directory. @param {object[]} rows Identity rows.
 * @param {string} root Destination owner. @returns {Promise<void>} Appends byte identities.
 * @throws {Error} Filesystem failure.
 */
async function _visit(directory,rows,root){
 for(const entry of await readdir(directory,{withFileTypes:true})){
  const file=directory+'/'+entry.name;if(entry.isDirectory()){if(file==='tools/cloudTemporal/temporal')continue;await _visit(file,rows,root);continue;}
  const bytes=await readFile(file),sha256=createHash('sha256').update(bytes).digest('hex');
  try{await writeFile(root+'/sourceStore/'+sha256,bytes,{flag:'wx'});}catch(error){if(error.code!=='EEXIST')throw error;}
  rows.push({path:file.replaceAll(path.sep,'/'),sha256,bytes:bytes.length});
 }
}
if(process.argv[1]?.endsWith('freeze.mjs'))await main(process.argv[2]??'tools/cloudTemporal/temporal/config.json');
