import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {sha256} from '../cloudAlphaHistory/archives.mjs';

function replaceOne(source,before,after){
  if(source.split(before).length!==2)throw new Error('Frozen diagnostic patch target changed: '+before);
  return source.replace(before,after);
}

/** Isolate stable-grid transport on the UV baseline; no confidence or sampling changes. */
async function main(){
  const base=JSON.parse(await readFile('.ai/subagents_tasks/2026-11-16/cloud-noise-decorrelation/runs/2026-11-16T15-54-43-788Z-build/results.json','utf8'));
  const rows=new Map(base.inputs.map(row=>[row.path,row]));
  const root='.ai/subagents_tasks/2026-11-17/cloud-history-convergence/gridOnlySource';
  await mkdir(root,{recursive:true});
  const patches=[
    ['src/render/features/temporalReconstruction/clouds/CloudTemporalHistory.ts',[
      ["/** Numeric camera storage", "const zeroJitter = new Float64Array(2);\n\n/** Numeric camera storage"],
      ['export class CloudTemporalCamera {','export class CloudTemporalCamera {\n  readonly jitter = new Float64Array(2);'],
      ['capture(view: FrameView): void {','capture(view: FrameView, jitter: Float64Array = zeroJitter): void {\n    this.jitter.set(jitter);'],
      ['copy(source: CloudTemporalCamera): void {','copy(source: CloudTemporalCamera): void {\n    this.jitter.set(source.jitter);'],
      ['beginFrame(view: FrameView): void {','beginFrame(view: FrameView, jitter: Float64Array = zeroJitter): void {'],
      ['this.currentCamera.capture(view);','this.currentCamera.capture(view, jitter);'],
    ]],
    ['src/render/features/temporalReconstruction/clouds/CloudTemporalParameters.ts',[
      ["{ name: 'currentProjection', type: 'mat4x4<f32>' },","{ name: 'currentProjection', type: 'mat4x4<f32>' },\n    { name: 'jitter', type: 'vec4<f32>' },"],
      ['currentProjection: new Float64Array(16),','currentProjection: new Float64Array(16),\n    jitter: new Float64Array(4),'],
      ['v.currentProjection.set(c.projection);','v.currentProjection.set(c.projection);\n    v.jitter.set(c.jitter,0);\n    v.jitter.set(p.jitter,2);'],
    ]],
    ['src/render/features/temporalReconstruction/clouds/CloudTemporalResolve.ts',[
      ['beginFrame(view: FrameView): void {','beginFrame(view: FrameView, jitter?: Float64Array): void {'],
      ['this.history.beginFrame(view);','this.history.beginFrame(view,jitter);'],
    ]],
    ['src/render/features/postProcess/hdr/HdrScenePasses.ts',[
      ['this._cloudTemporal.beginFrame(this._raster!);','this._cloudTemporal.beginFrame(this._raster!, this.options.temporal!.geometry.jitter.uv);'],
    ]],
    ['src/render/features/temporalReconstruction/clouds/shaders/cloudTemporalResolve.wgsl',[
      ['shell:vec4f,currentProjection:mat4x4f','shell:vec4f,currentProjection:mat4x4f,jitter:vec4f'],
      ['(clip.xy/clip.w*vec2f(.5,-.5)+.5)*temporal.extentPhase.xy,true','(clip.xy/clip.w*vec2f(.5,-.5)+.5-temporal.jitter.xy)*temporal.extentPhase.xy,true'],
      ['let ray=resolveRay(p.xy);','let ray=resolveRay(p.xy+temporal.jitter.xy*temporal.extentPhase.xy);'],
      ['let uv=clip.xy/clip.w*vec2f(.5,-.5)+.5;','let uv=clip.xy/clip.w*vec2f(.5,-.5)+.5-temporal.jitter.zw;'],
    ]],
  ];
  const sourceFiles={};
  for(const [file,changes] of patches){
    const row=rows.get(file);const bytes=await readFile(row.archive);
    if(sha256(bytes)!==row.sha256)throw new Error('Baseline archive drift');
    let source=bytes.toString();for(const [before,after] of changes)source=replaceOne(source,before,after);
    const destination=root+'/'+file.replaceAll('/','__');
    await writeFile(destination,source,{flag:'wx'});sourceFiles[file]=destination;
  }
  const config=JSON.parse(await readFile('tools/cloudReview/confidenceSequenceBaseline.json','utf8'));
  config.output='.tmp/.build/cloudGridSequence';config.evidence='.ai/subagents_tasks/2026-11-17/cloud-history-convergence/sequenceGridOnly';config.sourceFiles=sourceFiles;
  await writeFile('tools/cloudReview/gridSequenceConfig.json',JSON.stringify(config,null,2),{flag:'wx'});
  console.log(JSON.stringify({files:patches.length,config:'tools/cloudReview/gridSequenceConfig.json'}));
}
await main();
