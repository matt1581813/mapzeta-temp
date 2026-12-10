import { readFile, readdir } from 'node:fs/promises';
import { dirname, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { findWgslReservedWords } from './findWgslReservedWords.mjs';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

/**
 * Check maintained WGSL files before type checking, test bundling or distribution generation.
 * Frozen reference fixtures, generated output and historical evidence are outside the configured roots.
 * @param {string} [configPath] Project-relative or absolute JSON file listing maintained roots.
 * @returns {Promise<{filesScanned:number}>} Successful source-file count; creates no GPU objects or build output.
 * @throws {Error} Filesystem/JSON errors or reserved tokens, with every offending file and location.
 */
export async function main(configPath = 'tools/shaders/wgslConfig.json') {
  const config = JSON.parse(await readFile(resolve(projectRoot, configPath), 'utf8'));
  const files = [];
  for (const root of config.roots) {
    await _collectWgsl(resolve(projectRoot, root), files);
  }
  files.sort();
  const errors = [];
  for (const file of files) {
    const code = await readFile(file, 'utf8');
    const path = relative(projectRoot, file).split(sep).join('/');
    for (const issue of findWgslReservedWords(code)) {
      errors.push(`${path}:${issue.line}:${issue.column}: WGSL reserved word '${issue.word}'`);
    }
  }
  if (errors.length > 0) {
    throw new Error(`WGSL reserved-word check failed (${errors.length}):\n${errors.join('\n')}`);
  }
  process.stdout.write(
    `WGSL reserved-word check passed: ${files.length} files. Native compilation still required.\n`
  );
  return { filesScanned: files.length };
}

/** @private Visit only configured maintained roots; symlinks do not expand the source scope. */
async function _collectWgsl(directory, files) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) {
      await _collectWgsl(path, files);
    } else if (entry.isFile() && entry.name.endsWith('.wgsl')) {
      files.push(path);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    await main(process.argv[2]);
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}
