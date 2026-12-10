import assert from 'node:assert/strict';
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {chromium} from 'playwright-core';
import {readProjectConfig,projectRoot} from './projectTools.mjs';
import {SegmentedNativePerformanceObserver} from './performance/SegmentedNativePerformanceObserver.mjs';
import {NativeSweepCapture} from './performance/NativeSweepCapture.mjs';

/** Verify only the native capture/export plumbing on an owned blank browser before a real-scene diagnostic.
 * @param {string} configPath Explicit JSON with outputDirectory and nativeCaptureConfig inside this project's evidence tree.
 * @returns {Promise<void>} Retained result for segmented CDP export and the bounded CPU-only WPR profile.
 * @throws Actual startup/export/loss/finalization failure; no workload or capture is retried.
 */
export async function main(configPath){
  const config=JSON.parse(await readFile(configPath,'utf8')),project=await readProjectConfig('tools/projectConfig.json'),output=resolve(projectRoot,config.outputDirectory);
  await mkdir(output,{recursive:true});await writeFile(resolve(output,'launch.json'),JSON.stringify({pid:process.pid,at:new Date().toISOString()},null,2)+'\n',{flag:'wx'});
  const report={status:'running',scope:'Capture/export plumbing only;no map rendering or performance acceptance'};
  let browser,observer,native;
  try{
    browser=await chromium.launch({executablePath:project.tests.browserExecutable,headless:true,args:['--enable-automation','--remote-debugging-port=0','--remote-debugging-address=127.0.0.1']});
    const session=await browser.newBrowserCDPSession(),page=await browser.newPage();
    observer=await SegmentedNativePerformanceObserver.startSegments(session,output,2000);
    await page.evaluate(()=>performance.mark('mapzeta.capturePreflight.start'));
    native=await NativeSweepCapture.start(config.nativeCaptureConfig);
    await delay(5000);
    const capture=native,trace=observer;native=undefined;observer=undefined;
    const results=await Promise.allSettled([capture.stop(),trace.finish(resolve(output,'native-trace.json'))]);trace.close();
    report.native=results[0].status==='fulfilled'?results[0].value:{error:String(results[0].reason)};
    report.trace=results[1].status==='fulfilled'?results[1].value:{error:String(results[1].reason)};
    assert.ok(results.every(value=>value.status==='fulfilled'),'Both original capture receipts must succeed');
    assert.equal(report.trace.dataLossOccurred,false);assert.ok(report.trace.segments.length>=2);
    assert.equal(report.native.status,'completed');assert.ok(report.native.traceBytes>0&&report.native.traceBytes<256*1024**2,'Small-profile export byte budget');
    report.status='completed';
  }catch(error){report.status='failed';report.failure=error.stack??String(error);throw error;}
  finally{
    if(native!==undefined){try{report.cleanupNative=await native.stop();}catch(error){report.cleanupNativeError=String(error);}}
    if(observer!==undefined)observer.close();
    if(browser!==undefined)await browser.close();
    await writeFile(resolve(output,'results.json'),JSON.stringify(report,null,2)+'\n');
    console.log(JSON.stringify({status:report.status,native:report.native,segments:report.trace?.segments?.length,failure:report.failure}));
  }
}
if(process.argv[1]===fileURLToPath(import.meta.url))await main(process.argv[2]);
