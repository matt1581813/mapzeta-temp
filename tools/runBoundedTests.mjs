// Bounded unit-test runner: a hung or runaway test cannot exhaust machine memory or run forever.
// Each run gets a V8 heap cap and an external wall-clock deadline that kills the whole process tree;
// the node:test --test-timeout alone cannot stop a synchronous loop.
import {spawn,spawnSync} from "node:child_process";
import {build} from "esbuild";

const args=process.argv.slice(2);
const option=(name,fallback)=>{const index=args.indexOf(name);if(index<0)return fallback;const value=args[index+1];args.splice(index,2);return value;};
const rssMB=Number(option("--rss-mb","1280"));
const heapMB=Number(option("--heap-mb","1024")),wallSeconds=Number(option("--wall-seconds","120")),pattern=option("--name",undefined);
const entries=args.length!==0?args:["tests/render/globe/ImagerySurfaceDraw.test.ts"];
await build({absWorkingDir:process.cwd(),entryPoints:entries,outdir:".tmp/.build/tests",outbase:"tests",bundle:true,platform:"node",format:"esm",target:"node22",packages:"external",loader:{".wgsl":"text"},logLevel:"error"});
const outputs=entries.map(entry=>".tmp/.build/"+entry.replace(/\.ts$/,".js"));
const nodeArgs=["--max-old-space-size="+heapMB,"--test","--test-isolation=none","--test-timeout=20000","--test-reporter=tap",...(pattern===undefined?[]:["--test-name-pattern="+pattern]),...outputs];
const child=spawn(process.execPath,nodeArgs,{stdio:"inherit"});
// External RSS watchdog: off-heap ArrayBuffers are not bounded by --max-old-space-size and a synchronous
// loop blocks any in-process timer, so the parent samples the child's working set and kills the tree.
const killTree=reason=>{console.error("[bounded] "+reason+"; killing process tree "+child.pid);if(process.platform==="win32")spawnSync("taskkill",["/PID",String(child.pid),"/T","/F"]);else child.kill("SIGKILL");};
const watchdog=setInterval(()=>{const row=spawnSync("tasklist",["/FI","PID eq "+child.pid,"/FO","CSV","/NH"],{encoding:"utf8"}).stdout;const match=/"([\d,.]+) K"/.exec(row);if(match!==null&&Number(match[1].replace(/[,.]/g,""))/1024>rssMB)killTree("memory above "+rssMB+" MB");},300);
const deadline=setTimeout(()=>killTree("wall limit "+wallSeconds+" s reached"),wallSeconds*1000);
child.on("exit",(code,signal)=>{clearTimeout(deadline);clearInterval(watchdog);if(signal!==null||code===134)console.error("[bounded] test process ended by "+(signal??"heap limit "+heapMB+" MB"));process.exitCode=code??1;});
