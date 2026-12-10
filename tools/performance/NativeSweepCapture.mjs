import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {resolve,relative,isAbsolute} from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {setTimeout as delay} from 'node:timers/promises';
import {projectRoot} from '../projectTools.mjs';

const exec=promisify(execFile);

/** Own one finite elevated WPR capture,started only after the ordinary scene is ready.
 * The helper has an independent deadline if the browser/Node host exits. All polling
 * reads host files;none queries or schedules the measured Worker.
 */
export class NativeSweepCapture {
  /** @param {string} configPath Explicit host capture configuration inside this project.
   * @returns {Promise<NativeSweepCapture>} A recording collector whose PID and QPC anchors are retained.
   * @throws Actual elevation/start failure or a bounded startup timeout;no failed capture is retried.
   */
  static async start(configPath){
    const path=resolve(projectRoot,configPath),config=JSON.parse(await readFile(path,'utf8'));
    const output=resolve(projectRoot,config.outputDirectory),within=relative(resolve(projectRoot,'artifacts/migration/performance/nativeSweep'),output);
    if(within.startsWith('..')||isAbsolute(within))throw new Error('Native capture must stay in its evidence directory');
    await mkdir(output,{recursive:true});
    const capture=new NativeSweepCapture(output);
    await writeFile(resolve(output,'launch.json'),JSON.stringify({configPath:path,hostPid:process.pid,startedAt:new Date().toISOString()},null,2)+'\n',{flag:'wx'});
    const helper=resolve(projectRoot,'tools/performance/collectNativeSweep.ps1');
    // Paths are data in single-quoted PowerShell literals;ArgumentList separately quotes native argv.
    const quote=value=>"'"+value.replaceAll("'","''")+"'";
    const command=`$p=Start-Process -FilePath "$env:SystemRoot\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -Verb RunAs -WindowStyle Hidden -PassThru -ArgumentList @('-NoProfile','-ExecutionPolicy','Bypass','-File',${quote('"'+helper+'"')},'-ConfigPath',${quote('"'+path+'"')});$p.Id`;
    try{
      const launched=await exec('powershell.exe',['-NoProfile','-Command',command],{windowsHide:true,timeout:45000,maxBuffer:65536});
      capture.collectorPid=Number(launched.stdout.trim());
      await writeFile(resolve(output,'host-collector.json'),JSON.stringify({collectorPid:capture.collectorPid})+'\n',{flag:'wx'});
      const deadline=Date.now()+30000;
      while(Date.now()<deadline){
        const ready=await capture._read('collector-ready.json');
        if(ready!==undefined){capture.ready=ready;return capture;}
        const result=await capture._read('collector-result.json');
        if(result!==undefined)throw new Error('Native collector failed before readiness: '+JSON.stringify(result));
        await delay(250);
      }
      throw new Error('Native collector startup exceeded30seconds');
    }catch(error){await writeFile(resolve(output,'stop.signal'),new Date().toISOString());throw error;}
  }
  /** @private @param {string} output Task-owned retained evidence directory. */
  constructor(output){this.output=output;}
  /** @private Windows PowerShell5 emits UTF-8 BOM;remove it once at this file-input boundary.
   * Missing files mean the owned collector has not published that boundary yet.
   */
  async _read(name){try{return JSON.parse((await readFile(resolve(this.output,name),'utf8')).replace(/^\uFEFF/,''));}catch(error){if(error.code==='ENOENT')return undefined;throw error;}}
  /** Stop only this collector;retain failure/time-limit facts rather than hiding them.
   * @returns {Promise<object>} Actual collector result,including ETL bytes and timing anchors.
   * @throws Actual collector failure or bounded stop/export timeout.
   */
  async stop(){
    await writeFile(resolve(this.output,'stop.signal'),new Date().toISOString());
    // The retained182s ETL stopped recording immediately but needed209s to merge.
    // This bounds export only;the helper's independent capture deadline is unchanged.
    const deadline=Date.now()+300000;
    while(Date.now()<deadline){const result=await this._read('collector-result.json');if(result!==undefined){if(result.status!=='completed')throw new Error('Native collector failed: '+JSON.stringify(result));return result;}await delay(250);}
    throw new Error('Native collector export exceeded300seconds;its own capture deadline remains active');
  }
}
