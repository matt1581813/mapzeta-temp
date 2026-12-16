import { spawn } from 'node:child_process';
import { copyFile, mkdir, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { projectRoot } from './projectTools.mjs';

export const RIGID_BODY_WASM_FILENAME = 'mapzeta_rigid_body_wasm.wasm';
export const RIGID_BODY_WASM_RELATIVE_ASSET = `assets/wasm/${RIGID_BODY_WASM_FILENAME}`;

const CARGO_TARGET_DIR = resolve(projectRoot, '.tmp/.build/cargo-rigid-body');
const CARGO_MANIFEST = resolve(projectRoot, 'packages/rigidBodyWasm/Cargo.toml');
const CARGO_WASM_OUTPUT = resolve(
  CARGO_TARGET_DIR,
  'wasm32-unknown-unknown/release',
  RIGID_BODY_WASM_FILENAME
);

/**
 * Compile `packages/rigidBodyWasm` into `.tmp/.build/cargo-rigid-body` using Cargo.
 * @returns {Promise<void>}
 */
export async function compileRigidBodyWasm() {
  await mkdir(CARGO_TARGET_DIR, { recursive: true });
  await new Promise((resolveDone, rejectDone) => {
    const child = spawn(
      'cargo',
      ['build', '--manifest-path', CARGO_MANIFEST, '--target', 'wasm32-unknown-unknown', '--release'],
      {
        cwd: projectRoot,
        env: { ...process.env, CARGO_TARGET_DIR },
        stdio: 'inherit',
      }
    );
    child.on('error', rejectDone);
    child.on('exit', (code) => {
      if (code === 0) {
        resolveDone();
      } else {
        rejectDone(new Error(`cargo build for rigidBodyWasm exited with code ${code ?? -1}.`));
      }
    });
  });
}

/**
 * Ensure `mapzeta_rigid_body_wasm.wasm` exists in `.tmp/.build/cargo-rigid-body` and copy it into
 * `<outputDirectory>/assets/wasm/`.
 * @param {string} outputDirectory Build output directory (e.g. `dist`).
 * @param {{ readonly rebuild?: boolean }} [options]
 * @returns {Promise<{ readonly path: string; readonly bytes: number }>}
 */
export async function ensureRigidBodyWasm(outputDirectory, options = {}) {
  let exists = false;
  if (!options.rebuild) {
    try {
      const info = await stat(CARGO_WASM_OUTPUT);
      exists = info.isFile() && info.size > 0;
    } catch {
      exists = false;
    }
  }
  if (!exists) {
    await compileRigidBodyWasm();
  }
  const targetDir = resolve(projectRoot, outputDirectory, 'assets/wasm');
  const targetPath = resolve(targetDir, RIGID_BODY_WASM_FILENAME);
  await mkdir(targetDir, { recursive: true });
  await copyFile(CARGO_WASM_OUTPUT, targetPath);
  const copied = await stat(targetPath);
  return {
    path: `${outputDirectory}/${RIGID_BODY_WASM_RELATIVE_ASSET}`,
    bytes: copied.size,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const rebuild = process.argv.includes('--rebuild');
  const outDirArg = process.argv.find((arg, index) => index >= 2 && !arg.startsWith('--'));
  const outputDirectory = outDirArg ?? 'dist';
  try {
    const out = await ensureRigidBodyWasm(outputDirectory, { rebuild });
    process.stdout.write(`Prepared ${out.path} (${(out.bytes / 1024).toFixed(1)} KiB).\n`);
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}
