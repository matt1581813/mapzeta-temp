import {readFile,writeFile} from 'node:fs/promises';
import {resolve,dirname,basename,relative} from 'node:path';
import {SourceMap} from 'node:module';
import {createHash} from 'node:crypto';

/** Attribute a retained native allocation profile to the exact source-built application.
 * @param {string} configPath JSON with profilePath,resultsPath,metadataPath,buildRoot and outputPath;
 * buildRoot contains the matching metadata output paths,including original source maps.
 * @returns {Promise<void>} Source-mapped estimated bytes and approximate bytes per observed moving submit.
 * @throws {Error} Missing files,changed build/map bytes or an incomplete source run;never manufactures object/GC counts.
 */
export async function main(configPath){
 const c=JSON.parse(await readFile(configPath,'utf8'));
 const profileBytes=await readFile(c.profilePath),profile=JSON.parse(profileBytes),result=JSON.parse(await readFile(c.resultsPath,'utf8')),metadata=JSON.parse(await readFile(c.metadataPath,'utf8')),root=resolve(c.buildRoot),maps=new Map();
 if(result.status!=='completed')throw new Error('Only complete allocation windows can be normalized.');
 for(const file of metadata.outputs){
  if(!file.path.endsWith('.map'))continue;
  const path=resolve(root,file.path),bytes=await readFile(path);
  if(createHash('sha256').update(bytes).digest('hex')!==file.sha256)throw new Error('Changed source map: '+path);
  const name=basename(file.path.slice(0,-4));
  if(maps.has(name))throw new Error('Ambiguous source-map filename: '+name);
  maps.set(name,{map:new SourceMap(JSON.parse(bytes)),directory:dirname(path)});
 }
 const rows=[];_visit(profile.head,[],rows,maps,root);rows.sort(_compareBytes);
 const frames=result.moving.frames,totalEstimatedBytes=rows.reduce(_sumBytes,0),byFunction=new Map();
 for(const row of rows){
  const leaf=row.stack.at(-1),key=JSON.stringify([leaf.functionName,leaf.original?.path,leaf.original?.line]);
  let summary=byFunction.get(key);
  if(summary===undefined){summary={frame:leaf,estimatedBytes:0};byFunction.set(key,summary);}
  summary.estimatedBytes+=row.estimatedBytes;
 }
 const functions=[...byFunction.values()];functions.sort(_compareBytes);
 const summary={profilePath:c.profilePath,profileSha256:createHash('sha256').update(profileBytes).digest('hex'),observedMovingSubmits:frames,samplingInterval:result.allocations.samplingInterval,sampledAllocations:profile.samples.length,totalEstimatedBytes,approximateBytesPerObservedSubmit:totalEstimatedBytes/frames,qualification:'Statistical allocation attribution,including surrounding motion setup and boundary queries;not exact object counts,reclaimed types,CppGC CPU attribution or an ordinary performance result.',functions:functions.slice(0,40),topStacks:rows.slice(0,40)};
 await writeFile(c.outputPath,JSON.stringify(summary,null,2)+'\n',{flag:'wx'});
 console.log(JSON.stringify({output:c.outputPath,frames,totalEstimatedBytes,approximateBytesPerObservedSubmit:summary.approximateBytesPerObservedSubmit,top:functions.slice(0,6)}));
}

/** @private Visit the actual finite sampling tree once;each child contributes its own self size only. */
function _visit(node,parents,rows,maps,root){
 const frame=node.callFrame,source=frame.url?maps.get(basename(new URL(frame.url).pathname)):undefined,entry=source?.map.findEntry(frame.lineNumber,frame.columnNumber);
 const mapped=entry?.originalSource?{...frame,original:{path:relative(root,resolve(source.directory,entry.originalSource)).replaceAll('\\','/'),line:entry.originalLine+1,column:entry.originalColumn+1}}:frame;
 const stack=[...parents,mapped];if(node.selfSize>0)rows.push({id:node.id,estimatedBytes:node.selfSize,stack});
 for(const child of node.children??[])_visit(child,stack,rows,maps,root);
}
/** @private Order diagnostic allocations from the original self-byte estimates. */
function _compareBytes(left,right){return right.estimatedBytes-left.estimatedBytes;}
/** @private Sum self bytes exactly once,without inclusive-parent double counting. */
function _sumBytes(total,row){return total+row.estimatedBytes;}

try{await main(process.argv[2]);}catch(error){console.error(error);process.exitCode=1;}
