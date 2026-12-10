import {mkdir,writeFile,stat} from 'node:fs/promises';
import {dirname,join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {NativePerformanceObserver} from './NativePerformanceObserver.mjs';

/** Split diagnostic tracing into finite independent files. This host never drives or polls rendering.
 * Each restart creates an explicit trace hole; attribution must use a gap contained in one complete segment.
 * Modification: Codex,2026-11-09 — avoid the observed large Tracing.end export failure.
 */
export class SegmentedNativePerformanceObserver extends NativePerformanceObserver {
  _segments=[];
  _stop=new AbortController();
  _sequence=0;
  _bytes=0;

  /** Start bounded presentation/GC observation on the owned browser.
   * @param {{send:(method:string,params?:object)=>Promise<object>}} session Owned root CDP session.
   * @param {string} directory Existing run evidence directory; segments are retained under traceSegments.
   * @param {number} intervalMs Segment duration admitted once by the runner configuration.
   * @returns {Promise<SegmentedNativePerformanceObserver>} Observer retaining its export loop and all segment outcomes.
   * @throws Actual native startup or file error; no replacement browser or retry is started.
   */
  static async startSegments(session,directory,intervalMs){
    const observer=await super.start(session,true,true,true,65536);
    observer._directory=join(directory,'traceSegments');observer._intervalMs=intervalMs;
    observer._parameters={transferMode:'ReturnAsStream',traceConfig:{recordMode:'recordContinuously',traceBufferSizeInKb:65536,includedCategories:observer.categories,excludedCategories:['*']}};
    await mkdir(observer._directory,{recursive:true});
    observer._loop=observer._rotate();return observer;
  }

  /** @private Export/restart serially; failure is retained for finish, never converted to a successful empty trace.
   * @returns {Promise<void>} Settles when stopped or the actual segment operation fails.
   */
  async _rotate(){
    try{
      while(!this._stop.signal.aborted){
        try{await delay(this._intervalMs,undefined,{signal:this._stop.signal});}
        catch(error){if(this._stop.signal.aborted)break;throw error;}
        await this._segment();
        // finish owns the final segment after this serial operation settles.
        if(!this._stop.signal.aborted)await this.connection.send('Tracing.start',this._parameters);
        else this._alreadyEnded=true;
      }
    }catch(error){this._segmentError=error;}
  }

  /** @private Write one native trace with a deadline and retain its actual completion/loss state.
   * @returns {Promise<void>} Appends its file receipt; does not query a Worker.
   * @throws Native/file/loss/budget failure, retained by the loop owner and final index.
   */
  async _segment(){
    const path=join(this._directory,String(this._sequence++).padStart(4,'0')+'.json');
    const row={path,requestedAt:new Date().toISOString()};this._segments.push(row);
    const timer=setTimeout(()=>this.connection.close(),15000);
    try{
      Object.assign(row,await super.finish(path),{finishedAt:new Date().toISOString()});
      row.bytes=(await stat(path)).size;this._bytes+=row.bytes;
      if(row.dataLossOccurred)throw new Error('Native segment reports data loss: '+path);
      if(this._bytes>4*1024**3)throw new Error('Segmented trace reached its4GiB evidence budget');
    }catch(error){row.error=String(error);row.exportState=this.exportState;throw error;}
    finally{clearTimeout(timer);await this._saveIndex();}
  }

  /** @private Persist successes and failures after each host segment, rather than only at final shutdown.
   * @returns {Promise<void>} Updates the task-owned segment index; no trace file is overwritten.
   * @throws Actual filesystem failure.
   */
  async _saveIndex(){await writeFile(join(this._directory,'index.json'),JSON.stringify({kind:'segmented-native-trace',untracedRestartGaps:true,totalBytes:this._bytes,segments:this._segments},null,2)+'\n');}

  /** Reject a failed static preflight before starting system sampling or the motion workload.
   * @returns {{segments:number,bytes:number}} Completed host exports; does not inspect a Worker.
   * @throws The actual earlier segment error.
   */
  assertHealthy(){if(this._segmentError!==undefined)throw this._segmentError;return {segments:this._segments.length,bytes:this._bytes};}

  /** Stop the serial rotation, export its final trace, and return an explicit segmented receipt.
   * @param {string} requestedPath Original runner trace destination; an index is written beside it.
   * @returns {Promise<{kind:string,indexPath:string,dataLossOccurred:boolean,segments:object[],bytesWritten:number}>} Complete segment receipts, not one contiguous trace.
   * @throws Any actual segment/export failure after its index is saved.
   */
  async finish(requestedPath){
    this._stop.abort();await this._loop;
    try{this.assertHealthy();if(!this._alreadyEnded)await this._segment();}
    finally{await this._saveIndex();}
    const indexPath=join(dirname(requestedPath),'native-trace-index.json');
    const result={kind:'segmented-native-trace',indexPath,dataLossOccurred:this._segments.some(row=>row.dataLossOccurred),untracedRestartGaps:true,segments:this._segments,bytesWritten:this._bytes};
    await writeFile(indexPath,JSON.stringify(result,null,2)+'\n',{flag:'wx'});return result;
  }

  /** Close only this host transport and stop its timer; the Scene still owns rendering.
   * @returns {void} No value; pending exports reject through the original transport.
   */
  close(){this._stop.abort();super.close();}
}
