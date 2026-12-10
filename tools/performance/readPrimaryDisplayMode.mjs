import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** Reads the current primary display and the sole active physical video mode.
 * Modification: Codex, 2026-10-26 — extract the existing Windows boundary for
 * both installed-product drivers; preserve ambiguity failure without guessing.
 * @returns {Promise<{deviceName:string,logicalWidth:number,logicalHeight:number,physicalWidth:number,physicalHeight:number,refreshHz:number}>} OS display evidence before browser creation.
 * @throws {Error} Ambiguous video mode or failed OS query; no guessed resolution.
 */
export async function readPrimaryDisplayMode() {
  const command = String.raw`
Add-Type -AssemblyName System.Windows.Forms;
$activeModes = @(Get-CimInstance Win32_VideoController | Where-Object { $_.CurrentHorizontalResolution -gt 0 -and $_.CurrentVerticalResolution -gt 0 });
if ($activeModes.Count -ne 1) { throw 'Physical primary mode needs an explicit display mapping.' };
$primaryScreen = [System.Windows.Forms.Screen]::PrimaryScreen;
[PSCustomObject]@{deviceName=$primaryScreen.DeviceName;logicalWidth=$primaryScreen.Bounds.Width;logicalHeight=$primaryScreen.Bounds.Height;physicalWidth=$activeModes[0].CurrentHorizontalResolution;physicalHeight=$activeModes[0].CurrentVerticalResolution;refreshHz=$activeModes[0].CurrentRefreshRate} | ConvertTo-Json -Compress;
`;
  const { stdout } = await execFileAsync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", command],
    { windowsHide: true },
  );
  return JSON.parse(stdout.trim());
}
