import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

/** Sample WDDM dedicated memory for the GPU process of the owned test browser, across adapters. */
export function startBrowserGpuMemory(gpuPid) {
  if (!Number.isSafeInteger(gpuPid) || gpuPid <= 0) {
    throw new TypeError('Expected the GPU process ID of the test browser.');
  }
  const child = spawn('typeperf.exe', [
    `\\GPU Process Memory(pid_${gpuPid}_*)\\Dedicated Usage`, '-si', '1',
  ], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
  const lines = createInterface({ input: child.stdout });
  let latest;
  let columns = 0;
  lines.on('line', (line) => {
    const fields = line.slice(1, -1).split('","');
    if (fields[0]?.startsWith('(PDH-CSV')) {
      columns = fields.length - 1;
      return;
    }
    if (columns && line.startsWith('"') && line.endsWith('"') && fields.length === columns + 1) {
      const values = fields.slice(1).map(Number);
      latest = values.every(Number.isFinite)
        ? { bytes: values.reduce((a, b) => a + b, 0), at: Date.now() }
        : undefined;
    }
  });
  child.on('error', () => { latest = undefined; });
  child.on('close', () => { latest = undefined; });
  return {
    pid: child.pid,
    get latest() { return latest; },
    stop() { child.kill(); },
  };
}
