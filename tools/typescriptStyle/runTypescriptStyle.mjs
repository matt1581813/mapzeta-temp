import assert from 'node:assert/strict';
import { readFile, readdir, writeFile, mkdir } from 'node:fs/promises';
import { resolve, extname, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import * as prettier from 'prettier';
import { assertFormattingEquivalent } from './sourceAnalysis.mjs';

export const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

/** Expand only the explicit maintained roots; format/lint share this exact protected scope. */
export async function collectScope(config) {
  const files = [];
  const excluded = [];
  const protectedRoots = config.protectedRoots;
  const excludedFiles = new Map(config.excludedFiles.map((entry) => [entry.path, entry.reason]));
  /** Visit maintained directories only; do not recurse into dependencies, historical evidence or generated code. */
  async function visit(path) {
    if (protectedRoots.some((root) => path === root || path.startsWith(`${root}/`))) {
      return;
    }
    for (const entry of await readdir(resolve(projectRoot, path), { withFileTypes: true })) {
      const child = `${path}/${entry.name}`;
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules') {
          await visit(child);
        }
      } else if (entry.isFile() && config.extensions.includes(extname(child))) {
        if (excludedFiles.has(child)) {
          excluded.push({ path: child, reason: excludedFiles.get(child) });
        } else {
          files.push(child);
        }
      }
    }
  }
  for (const root of config.managedRoots) {
    await visit(root);
  }
  files.sort();
  excluded.sort((a, b) => a.path.localeCompare(b.path));
  return { files, excluded };
}

/** Run bounded sequential scope/format operations; writes prove equality and recheck the just-read SHA before replacement. */
export async function main(configPath, mode, reportPath) {
  assert.ok(
    ['scope', 'format', 'format-check', 'lint'].includes(mode),
    'Expected scope|format|format-check|lint.'
  );
  const config = JSON.parse(await readFile(resolve(projectRoot, configPath), 'utf8'));
  const scope = await collectScope(config);
  const results = [];
  const equivalenceFailures = [];
  if (mode === 'lint') {
    const { ESLint } = await import('eslint');
    const eslint = new ESLint({ cwd: projectRoot });
    for (const path of scope.files) {
      const [result] = await eslint.lintFiles([path]);
      results.push({
        path,
        errors: result.errorCount,
        warnings: result.warningCount,
        messages: result.messages,
      });
    }
  } else if (mode !== 'scope') {
    const options = JSON.parse(await readFile(resolve(projectRoot, '.prettierrc.json'), 'utf8'));
    const pending = [];
    for (const path of scope.files) {
      const absolute = resolve(projectRoot, path);
      const source = await readFile(absolute, 'utf8');
      const formatted = await prettier.format(source, { ...options, filepath: absolute });
      const changed = formatted !== source;
      const record = {
        path,
        changed,
        wrote: false,
        sha256: createHash('sha256').update(source).digest('hex'),
        proposedSha256: createHash('sha256').update(formatted).digest('hex'),
      };
      if (mode === 'format' && changed) {
        try {
          record.equivalence = assertFormattingEquivalent(path, source, formatted);
          pending.push({ path, absolute, source, formatted, record });
        } catch (error) {
          equivalenceFailures.push({ path, message: error.message });
        }
      }
      results.push(record);
    }
    // Write only each individually proven file; rejected files keep their original bytes and actual source identity.
    for (const entry of pending) {
      assert.equal(
        await readFile(entry.absolute, 'utf8'),
        entry.source,
        `Concurrent source modification: ${entry.path}`
      );
      await writeFile(entry.absolute, entry.formatted);
      entry.record.sha256 = entry.record.proposedSha256;
      entry.record.wrote = true;
    }
  }
  const report = {
    mode,
    equivalenceFailures,
    includedCount: scope.files.length,
    excluded: scope.excluded,
    results,
    changedCount: results.filter((entry) => entry.changed).length,
    writtenCount: results.filter((entry) => entry.wrote).length,
    errorCount: results.reduce((sum, entry) => sum + (entry.errors ?? 0), 0),
    warningCount: results.reduce((sum, entry) => sum + (entry.warnings ?? 0), 0),
  };
  if (reportPath !== undefined) {
    const target = resolve(projectRoot, reportPath);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, `${JSON.stringify(report, null, 2)}\n`);
  }
  process.stdout.write(
    `${mode}: ${report.includedCount} maintained TS files, ${scope.excluded.length} exclusions, ${report.changedCount} differences, ${report.errorCount} lint errors.\n`
  );
  if (mode === 'format-check') {
    assert.equal(report.changedCount, 0, 'Formatting differences remain.');
  }
  if (mode === 'lint') {
    assert.equal(report.errorCount, 0, 'Syntax lint errors remain.');
  }
  assert.equal(
    equivalenceFailures.length,
    0,
    'Some source files retained their original text because equality needs review.'
  );
  return report;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    assert.ok(
      process.argv.length >= 4 && process.argv.length <= 5,
      'Usage: node tools/typescriptStyle/runTypescriptStyle.mjs config mode [report]'
    );
    await main(process.argv[2], process.argv[3], process.argv[4]);
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}
