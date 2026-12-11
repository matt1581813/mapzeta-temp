import { spawn } from "node:child_process";

/** Starts an owned one-second whole-card telemetry process outside the browser.
 * Modification: Codex, 2026-10-25 — share the same host-only sampler with paired short runs.
 * Modification: Codex, 2026-10-26 — extract without changing process, sampling
 * interval, records or startup/exit Promise semantics; keep the legacy re-export.
 * @param {{gpuIndex?:number,onSample?:(sample:{at:number,gpuPercent:number,usedMiB:number})=>void}} [options] A live consumer receives records directly without retaining a growing history.
 * @returns {{child:import('node:child_process').ChildProcess,rows:Array<{at:number,gpuPercent:number,usedMiB:number}>,ready:Promise<void>,done:Promise<{code?:number|null,stderr?:string,error?:string}>}} Owned sampler, timestamped whole-card GPU/VRAM records, first-sample and exit completion. The caller must kill child and await done when observation ends.
 * @throws {Error} Spawn failure rejects ready; original process error is retained.
 */
export function startWholeCardTelemetry({ gpuIndex, onSample } = {}) {
  const child = spawn(
    "C:/Windows/System32/nvidia-smi.exe",
    [
      ...(gpuIndex === undefined ? [] : ["--id=" + gpuIndex]),
      "--query-gpu=utilization.gpu,memory.used",
      "--format=csv,noheader,nounits",
      "--loop=1",
    ],
    { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
  );
  const rows = [];
  let received = false;
  let pending = "",
    stderr = "",
    readyResolve,
    readyReject;
  const ready = new Promise((done, reject) => {
    readyResolve = done;
    readyReject = reject;
  });
  // Only the host allocates telemetry records. No messages enter the Scene Worker.
  child.stdout.on("data", (bytes) => {
    pending += bytes.toString("utf8");
    const lines = pending.split(/\r?\n/u);
    pending = lines.pop();
    for (const line of lines) {
      if (!line) {
        continue;
      }
      const values = line.split(",").map(Number);
      const sample = { at: Date.now(), gpuPercent: values[0], usedMiB: values[1] };
      if (onSample) onSample(sample);
      else rows.push(sample);
      received = true;
      readyResolve();
    }
  });
  child.stderr.on("data", (bytes) => {
    stderr += bytes.toString("utf8");
  });
  const done = new Promise((complete) => {
    child.once("error", (error) => {
      readyReject(error);
      complete({ error: error.message });
    });
    child.once("exit", (code) => {
      if (!received) {
        readyReject(
          new Error(`GPU sampler exited before its first sample: ${code}`),
        );
      }
      complete({ code, stderr });
    });
  });
  return { child, rows, ready, done };
}
