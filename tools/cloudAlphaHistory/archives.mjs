import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';

export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

/** Reuse immutable cloud evidence by content; archive only bytes not already retained. */
export async function archiveWriter(config, directory) {
  const byHash = new Map();
  for (const file of [config.priorExecution, config.priorCpu, config.priorBuild]) {
    const record = JSON.parse(await readFile(file, 'utf8'));
    for (const row of [...(record.inputs ?? []), ...(record.sources ?? []), ...(record.outputs ?? [])]) if (row.archive) byHash.set(row.sha256, row.archive);
  }
  const oldRoot = config.priorTaskDirectory + '/baseline';
  const old = JSON.parse(await readFile(oldRoot + '/manifest.json', 'utf8'));
  for (const row of old.sourceRows) byHash.set(row.sha256, oldRoot + '/sourceStore/' + row.sha256);
  const baseline = JSON.parse(await readFile(config.taskDirectory + '/baseline.json', 'utf8'));
  for (const row of [...baseline.products, ...baseline.mutable]) byHash.set(row.sha256, row.archive);
  let currentOffline;
  try {
    const pointer = JSON.parse(await readFile(config.taskDirectory + '/latestOffline.json', 'utf8'));
    const bytes = await readFile(pointer.path);
    if (sha256(bytes) !== pointer.sha256) throw new Error('Current offline archive index changed');
    currentOffline = JSON.parse(bytes);
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (currentOffline) for (const row of [...currentOffline.inputs, ...currentOffline.outputs]) byHash.set(row.sha256, row.archive);
  await mkdir(directory + '/sourceStore', { recursive: true });
  return async (file, bytes, namespace = 'file') => {
    const hash = sha256(bytes);
    let archive = byHash.get(hash), reused = archive !== undefined;
    if (archive) {
      if (sha256(await readFile(archive)) !== hash) throw new Error('Retained source archive changed: ' + archive);
    } else {
      archive = directory + '/sourceStore/' + hash;
      try { await writeFile(archive, bytes, { flag: 'wx' }); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
      byHash.set(hash, archive);
    }
    return { path: file.replaceAll('\\', '/'), sha256: hash, bytes: bytes.length, archive, namespace, reused };
  };
}
