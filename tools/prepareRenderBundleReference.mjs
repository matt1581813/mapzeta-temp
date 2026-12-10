import assert from 'node:assert/strict';
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {dirname} from 'node:path';
import {fileURLToPath} from 'node:url';

/** Extract the exact pre-cache direct encoding body as a test-only native oracle.
 * @param {string} configPath Frozen baselineManifest,sourcePath and exact test/evidence output paths.
 * @returns {Promise<void>} Generated this-bound reference and source/body/output SHA;no current product is changed.
 * @throws {Error} Source identity/unique method/output boundary mismatch;never extracts the candidate implementation.
 */
export async function main(configPath){
  const c=JSON.parse(await readFile(configPath,'utf8'));assert.equal(c.sourcePath,'src/render/gpu/WebGPUBackend.ts');assert.equal(c.outputPath,'tests/browser/renderBundleCache/encodeDirectReference.ts');assert.equal(c.evidencePath,'artifacts/migration/renderBundleCache/reference/directEncoding.json');
  const manifest=JSON.parse(await readFile(c.baselineManifest,'utf8')),row=manifest.files.find(row=>row.path===c.sourcePath),source=await readFile(row.snapshot,'utf8');assert.equal(_sha(source),row.sha256);
  const lines=source.split(/\r?\n/).filter(line=>line.includes('private readonly _encodeSurfacePass='));assert.equal(lines.length,1);const line=lines[0],body=line.slice(line.indexOf('=>')+2,line.lastIndexOf(';'));assert.ok(body.startsWith('{')&&body.endsWith('}'));assert.ok(body.includes('pass.drawIndexed(draw.indexCount)'));
  const output=`// Generated test-only reference;regenerate with tools/prepareRenderBundleReference.mjs.\n// Native encoding body copied byte-for-byte from frozen pre-cache Backend SHA ${row.sha256}.\nimport type {SceneFrameInputs} from '../../../src/render/pipeline/contracts/FrameView.js';\nimport type {TemporalGeometry} from '../../../src/render/features/temporalReconstruction/TemporalGeometry.js';\nexport interface DirectReferenceContext {readonly _pass:GPURenderPassDescriptor;readonly _temporalGeometry:TemporalGeometry|undefined;readonly _frameInputs:{depthEncoded:boolean};}\n/** Encode the frozen direct baseline on the actual candidate's borrowed draws/bindings.\n * @this DirectReferenceContext Only independent diagnostic attachments differ;no second device or scene is created.\n * @param encoder Actual current Scene encoder.\n * @param inputs Actual same-frame Scene loans.\n * @returns No value;no upload,finish,submit,history advance or frame driver.\n * @throws The original native encoding/binding error.\n */\nexport function encodeDirectReference(this:DirectReferenceContext,encoder:GPUCommandEncoder,inputs:SceneFrameInputs):void ${body}\n`;
  await mkdir(dirname(c.outputPath),{recursive:true});await writeFile(c.outputPath,output);await writeFile(c.evidencePath,JSON.stringify({qualification:'Exact pre-cache MapZeta body,not a newly implemented mirror or legacy Cesium execution',source:row,bodySha256:_sha(body),generated:c.outputPath,generatedSha256:_sha(output)},null,2)+'\n');console.log(JSON.stringify({generated:c.outputPath,bodySha256:_sha(body)}));
}
/** @private Hash exact source/body/output UTF8 bytes. */
function _sha(value){return createHash('sha256').update(value).digest('hex');}
if(process.argv[1]===fileURLToPath(import.meta.url))await main(process.argv[2]??'tools/renderBundleReferenceConfig.json');
