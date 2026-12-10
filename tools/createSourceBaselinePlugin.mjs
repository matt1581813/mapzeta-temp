import {readFile} from 'node:fs/promises';
import {relative,resolve} from 'node:path';
import {projectRoot} from './projectTools.mjs';

/** Select an explicit frozen src tree for a functional control without replacing product source or dist.
 * @param {string|undefined} directory Full frozen src-parent directory;undefined means actual working source.
 * @returns {import('esbuild').Plugin[]} A preparation-only override;all external dependencies and test code retain their actual build inputs.
 * @throws A missing frozen source fails the build rather than falling back to a mixed candidate.
 */
export function createSourceBaselinePlugins(directory){
  if(directory===undefined)return [];
  return [{name:'frozen-product-source',setup(context){
    /** Load the exact frozen product input,retaining its real import resolution directory. */
    context.onLoad({filter:/\.(ts|wgsl)$/},async args=>{
      const name=relative(projectRoot,args.path).replaceAll('\\','/');
      if(!name.startsWith('src/'))return;
      return {contents:await readFile(resolve(directory,name),'utf8'),loader:name.endsWith('.wgsl')?'text':'ts'};
    });
  }}];
}

/** Resolve the bytes actually compiled by the source-baseline plugin for retained identity evidence.
 * @param {string} file Esbuild input/output or tool path relative to projectRoot.
 * @param {string|undefined} directory Frozen source-parent,or undefined for the candidate.
 * @returns {Promise<Buffer>} Actual effective input bytes;outputs/tools are never substituted.
 * @throws A real missing/unreadable source error.
 */
export async function readEffectiveBuildSource(file,directory){return await readFile(resolve(projectRoot,directory!==undefined&&file.startsWith('src/')?resolve(directory,file):file));}
