import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {dirname,resolve} from 'node:path';
import {spawn} from 'node:child_process';
import {createRequire} from 'node:module';

const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');

/** Generate external-module declarations from the frozen upstream ambient wrapper,then compile the real strict astronomy sources.
 * @param {string} configPath Package-local declaration and compiler paths.
 * @returns {Promise<void>} Rebuildable ESM and declarations; no source,upstream algorithm or installed dependency is patched.
 * @throws {Error} Unexpected upstream declaration envelope,IO failure or strict compiler failure.
 */
export async function main(configPath){
  const config=JSON.parse(await readFile(resolve(root,configPath),'utf8'));
  const declaration=await readFile(resolve(root,config.declarationSource),'utf8');
  const opening='declare module "@cesium/core" {';
  assert.ok(declaration.startsWith(opening)&&declaration.trimEnd().endsWith('}'),'Unexpected original core declaration wrapper');
  // Only the ambient package envelope changes; the original class/type bodies remain byte-for-byte.
  await writeFile(resolve(root,config.declarationOutput),declaration.slice(opening.length,declaration.lastIndexOf('}'))+'\n');
  const compiler=resolve(dirname(createRequire(import.meta.url).resolve('typescript/package.json')),'bin/tsc');
  await new Promise((resolveRun,rejectRun)=>{
    const child=spawn(process.execPath,[compiler,'--project',resolve(root,config.compilerProject)],{cwd:root,stdio:'inherit',windowsHide:true});
    child.once('error',rejectRun);
    /** Settle the compiler at its actual process boundary. */
    child.once('exit',(code,signal)=>code===0?resolveRun():rejectRun(new Error('Core compilation failed: '+(code??signal))));
  });
  console.log('Built local @cesium/core astronomy extension from frozen 0.1.0 upstream.');
}
try{await main(process.argv[2]??'buildConfig.json');}catch(error){console.error(error);process.exitCode=1;}
