import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/**
 * Run the unchanged upstream tests with explicit local dependency versions and resolution-only barrels.
 * @param {string} configPath Absolute JSON file containing dependencyRoot, dependencies, barrels and tests.
 * @param {string} runPath Absolute evidence directory below the assigned task runs directory.
 * @returns {Promise<number>} The real Vitest process exit code; writes raw output and machine-readable results.
 * @throws {Error} If paths leave the task, a package version differs, or preparation/child startup fails.
 */
export async function main(configPath, runPath) {
  const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
  const allowedRuns = path.join(projectRoot, '.ai/subagents_tasks/2026-11-12/cloud-fork-reference/runs');
  if (!runPath.startsWith(`${allowedRuns}${path.sep}`)) throw new Error('Evidence must remain in the assigned task runs directory.');
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  const identities = [];
  const adapterIdentities = [];
  for (const dependency of config.dependencies) {
    const packagePath = path.join(config.dependencyRoot, dependency.name, 'package.json');
    const bytes = await readFile(packagePath);
    const installed = JSON.parse(bytes.toString('utf8'));
    if (installed.version !== dependency.version) throw new Error(`Dependency version mismatch: ${dependency.name}`);
    identities.push({ name: dependency.name, version: installed.version, packagePath, packageSha256: createHash('sha256').update(bytes).digest('hex') });
  }
  const stageRoot = path.join(projectRoot, '.tmp/.build/cloudForkReference');
  await mkdir(stageRoot, { recursive: true });
  await mkdir(runPath, { recursive: true });
  for (const barrel of config.barrels) {
    let content = '// Resolution-only exports; every implementation stays in the unchanged pinned reference.\n';
    for (const source of barrel.sources) {
      const relative = path.relative(stageRoot, path.join(projectRoot, 'artifacts/migration/cloudForkReference/reference', source)).replaceAll('\\', '/');
      content += `export * from '${relative}';\n`;
    }
    await writeFile(path.join(stageRoot, barrel.file), content);
    adapterIdentities.push({ path: path.join(stageRoot, barrel.file), sha256: createHash('sha256').update(content).digest('hex') });
  }
  for (const adapterPath of [fileURLToPath(import.meta.url), configPath, path.join(projectRoot, 'tools/cloudForkReference/vitestConfig.mjs'), path.join(projectRoot, 'artifacts/migration/cloudForkReference/sourceManifest.json')]) {
    adapterIdentities.push({ path: adapterPath, sha256: createHash('sha256').update(await readFile(adapterPath)).digest('hex') });
  }
  const command = process.execPath;
  const args = ['--max-old-space-size=2048', path.join(config.dependencyRoot, 'vitest/vitest.mjs'), 'run', '--config', path.join(projectRoot, 'tools/cloudForkReference/vitestConfig.mjs'), '--reporter=default', '--reporter=json', '--outputFile', path.join(runPath, 'vitestResults.json')];
  const start = new Date().toISOString();
  const result = spawnSync(command, args, { cwd: projectRoot, encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: '--max-old-space-size=2048', CLOUD_FORK_RUNTIME_CONFIG: configPath }, maxBuffer: 16 * 1024 * 1024, windowsHide: true });
  await writeFile(path.join(runPath, 'vitestStdout.log'), result.stdout ?? '');
  await writeFile(path.join(runPath, 'vitestStderr.log'), result.stderr ?? '');
  await writeFile(path.join(runPath, 'execution.json'), `${JSON.stringify({ command, args, cwd: projectRoot, start, end: new Date().toISOString(), exitCode: result.status, signal: result.signal, node: process.version, dependencies: identities, configPath, adapterIdentities, adaptation: 'Unchanged test bodies; narrow package resolution barrels only; original jsdom environment; one fork.', tests: config.tests }, null, 2)}\n`);
  if (result.error) throw result.error;
  console.log(JSON.stringify({ exitCode: result.status, runPath }));
  return result.status ?? 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  if (process.argv.length !== 4) throw new Error('Usage: node --max-old-space-size=2048 runUpstreamTests.mjs <runtimeConfig.json> <runDirectory>');
  process.exitCode = await main(path.resolve(process.argv[2]), path.resolve(process.argv[3]));
}
