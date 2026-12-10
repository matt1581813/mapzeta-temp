import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {build} from 'esbuild';
/** Build only the isolated real Scene Worker candidate and record its actual source/output closure.
 * @param {string} configPath Explicit stage/dependency/native budget configuration.
 * @returns {Promise<void>} Candidate bundle and identity metadata;no native GPU is started.
 * @throws {Error} Actual build or file identity failure.
 */
export async function main(configPath){const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../..'),config=JSON.parse(await readFile(configPath,'utf8')),stage=path.resolve(root,config.stage);await mkdir(stage,{recursive:true});const result=await build({absWorkingDir:root,entryPoints:{sceneWorker:'tests/browser/cloudWgslFoundation/sceneWorker.mjs'},outdir:stage,bundle:true,format:'esm',platform:'browser',target:'es2022',loader:{'.wgsl':'text'},metafile:true,legalComments:'eof'});const sources=[];for(const file of [...Object.keys(result.metafile.inputs),...Object.keys(result.metafile.outputs)]){if(file.includes('three-geospatial')||file.includes('cloudForkReference'))throw new Error('Reference code entered candidate execution graph:'+file);const bytes=await readFile(path.resolve(root,file));sources.push({path:file,bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')});}await writeFile(path.join(root,'artifacts/migration/cloudWgslFoundation/candidateBuild.json'),JSON.stringify({builtAt:new Date().toISOString(),sources,metafile:result.metafile},null,2)+'\n');console.log(JSON.stringify({status:'built',inputs:Object.keys(result.metafile.inputs).length,output:path.join(stage,'sceneWorker.js')}));}
if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href)await main(path.resolve(process.argv[2]));
