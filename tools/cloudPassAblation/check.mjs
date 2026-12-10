import {readFile,writeFile,readdir,mkdir} from 'node:fs/promises';
import {spawnSync} from 'node:child_process';

/** Parse every owned module and the real HTML module before a native launch.
 * @param {string} configPath Owned JSON config path.
 * @returns {Promise<void>} Writes actual commands/exit codes to staticChecks.json.
 * @throws {Error} Parse or filesystem failure.
 */
export async function main(configPath){const config=JSON.parse(await readFile(configPath,'utf8')),checks=[];for(const folder of ['tools/cloudPassAblation','tests/browser/cloudPassAblation'])for(const entry of await readdir(folder)){if(!entry.endsWith('.mjs'))continue;const file=folder+'/'+entry,result=spawnSync(process.execPath,['--max-old-space-size=2048','--check',file],{encoding:'utf8',windowsHide:true});checks.push({file,command:['node','--max-old-space-size=2048','--check',file],exitCode:result.status,stderr:result.stderr});}const html=await readFile('tests/browser/cloudPassAblation/index.html','utf8'),script=html.split('<script type="module">')[1].split('</script>')[0],parsed=spawnSync(process.execPath,['--max-old-space-size=2048','--input-type=module','--check'],{input:script,encoding:'utf8',windowsHide:true});checks.push({file:'tests/browser/cloudPassAblation/index.html inline module',exitCode:parsed.status,stderr:parsed.stderr});await mkdir(config.artifacts,{recursive:true});const status=checks.every(check=>check.exitCode===0)?'passed':'failed';await writeFile(config.artifacts+'/staticChecks.json',JSON.stringify({status,checks},null,2)+'\n');if(status!=='passed')throw new Error('Static parse checks failed');console.log(JSON.stringify({status,checks:checks.length}));}
try{await main(process.argv[2]??'tools/cloudPassAblation/config.json');}catch(error){console.error(error);process.exitCode=1;}
