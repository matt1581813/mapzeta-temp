import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { compareNativeGeometry } from './compareNativeGeometry.mjs';
import { assertNativeSharedWorkingSetReport } from './assertNativeSharedWorkingSetReport.mjs';

const executeFile = promisify(execFile);
/** @private Exact identity of saved data and audit implementation. */
function _sha(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}
/** @private Compare saved actual same-device streams with bounded failure text. */
function _exact(actual, expected) {
  const rows = {};
  for (const key of ['positions', 'normals', 'indices']) {
    assert.equal(actual[key].length, expected[key].length, key);
    for (let index = 0; index < actual[key].length; index++) {
      assert.equal(actual[key][index], expected[key][index], key + ' at ' + index);
    }
    rows[key] = { compared: actual[key].length, different: 0 };
  }
  return rows;
}
/** Independently audit complete saved native evidence without a browser, GPU work or rewriting the failed run.
 * @param {string} configPath Explicit saved report/identity/output paths and physical dimensions.
 * @returns {Promise<void>} Writes a separately identified acceptance or failure record; original evidence is read-only.
 * @throws {Error} Changed source/input, numerical/pixel/ownership failure or incomplete native capture.
 */
export async function main(configPath) {
  const configBytes = await readFile(configPath);
  const config = JSON.parse(configBytes);
  const directory = resolve(config.evidenceDirectory);
  const prepared = JSON.parse(await readFile(resolve(config.taskDirectory, 'nativePrepared.json'), 'utf8'));
  const reportPath = resolve(directory, 'results.json');
  const reportBytes = await readFile(reportPath);
  const report = JSON.parse(reportBytes);
  const identity = JSON.parse(
    await readFile(resolve(config.taskDirectory, 'postRunFrozenIdentity.json'), 'utf8')
  );
  const audit = {
    status: 'running',
    newBrowserLaunches: 0,
    originalRunStatus: report.status,
    reportSha256: _sha(reportBytes),
    configSha256: _sha(configBytes),
    sourceIdentity: [],
    inputsVerified: 0,
    numeric: [],
    pixels: [],
  };
  try {
    assert.equal(audit.reportSha256, identity.reportSha256, 'Original failed report must stay unchanged');
    assert.equal(report.status, 'failed');
    assert.match(report.failure, /assertNativeSharedWorkingSetReport/);
    assert.match(report.failure, /0 !== 1/);
    assert.equal(prepared.expectedBytes, config.expectedPhysicalBytes);
    for (const file of prepared.files) {
      const frozen = await readFile(resolve(directory, 'source', file.path));
      assert.equal(_sha(frozen), file.sha256, 'Frozen source ' + file.path);
      const currentSha256 = _sha(await readFile(file.path));
      const changed = currentSha256 !== file.sha256;
      // Only the observed host callback-order assertion changes after this native run.
      if (changed) {
        assert.equal(file.path, 'tools/nanite/interop/assertNativeSharedWorkingSetReport.mjs');
      }
      audit.sourceIdentity.push({ path: file.path, frozenSha256: file.sha256, currentSha256, changed });
    }
    for (const file of prepared.inputs) {
      assert.equal(_sha(await readFile(file.path)), file.sha256, 'Saved input/build ' + file.path);
      audit.inputsVerified++;
    }
    for (const control of report.runs[0].started.controls) {
      const exact = _exact(control.pooled, control.fixed);
      const base = resolve(directory, 'assets', control.id);
      const numeric = compareNativeGeometry(
        control.pooled,
        await readFile(resolve(base, 'positions')),
        await readFile(resolve(base, 'tangents')),
        await readFile(resolve(base, 'indices'))
      );
      assert.deepEqual(numeric, control.numeric);
      audit.numeric.push({ id: control.id, exact, numeric });
    }
    // Pillow independently decodes the saved compositor PNGs. No browser or substitute renderer is used.
    const python = `import sys,json,pathlib,hashlib
from PIL import Image,ImageChops
root=pathlib.Path(sys.argv[1]); rows=[]
for pose in ['front','side','restored']:
    paths=[root/(prefix+'-'+pose+'.png') for prefix in ['native','oracle']]
    images=[Image.open(path).convert('RGBA') for path in paths]
    assert images[0].size==images[1].size
    diff=ImageChops.difference(*images); histogram=diff.histogram()
    masks=[band.point([0]*41+[255]*215) for band in images[0].split()[:3]]
    mask=ImageChops.darker(ImageChops.darker(masks[0],masks[1]),masks[2])
    rows.append(dict(pose=pose,width=images[0].width,height=images[0].height,maximum=max(high for low,high in diff.getextrema()),different=sum(sum(histogram[band*256+3:(band+1)*256]) for band in range(4)),foreground=mask.histogram()[255],sha256=[hashlib.sha256(path.read_bytes()).hexdigest() for path in paths]))
print(json.dumps(rows))`;
    const { stdout } = await executeFile('python', ['-c', python, directory], {
      windowsHide: true,
      timeout: 30000,
      maxBuffer: 32768,
    });
    audit.pixels = JSON.parse(stdout);
    for (let index = 0; index < audit.pixels.length; index++) {
      const row = audit.pixels[index];
      assert.deepEqual([row.width, row.height], config.expectedDimensions);
      assert.equal(row.maximum, 0);
      assert.equal(row.different, 0);
      assert.ok(row.foreground > 1000);
      for (const key of ['pose', 'width', 'height', 'maximum', 'different', 'foreground']) {
        assert.equal(row[key], report.pixels[index][key]);
      }
    }
    audit.accounting = assertNativeSharedWorkingSetReport(report, config.expectedPhysicalBytes);
    assert.equal(_sha(await readFile(reportPath)), audit.reportSha256);
    audit.auditSources = [];
    for (const path of [
      'tools/nanite/interop/auditNativeSharedWorkingSetEvidence.mjs',
      'tools/nanite/interop/assertNativeSharedWorkingSetReport.mjs',
      'tools/nanite/interop/assertNativeSharedWorkingSetReport.test.mjs',
    ]) {
      audit.auditSources.push({ path, sha256: _sha(await readFile(path)) });
    }
    audit.status = 'passed';
  } catch (error) {
    audit.status = 'failed';
    audit.failure = String(error.stack ?? error);
    throw error;
  } finally {
    await writeFile(config.outputFile, JSON.stringify(audit, null, 2) + '\n', { flag: 'wx' });
    console.log(
      JSON.stringify({
        status: audit.status,
        originalRunStatus: audit.originalRunStatus,
        newBrowserLaunches: 0,
        numeric: audit.numeric.map((row) => row.id),
        pixels: audit.pixels.map((row) => ({ pose: row.pose, maximum: row.maximum })),
        accounting: audit.accounting,
      })
    );
  }
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    await main(process.argv[2]);
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}
