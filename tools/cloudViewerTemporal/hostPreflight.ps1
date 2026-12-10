param([int]$TaskPid)
$ErrorActionPreference = 'Stop'
$record = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File tools/cloudSpatialCurrent/hostPreflight.ps1 -TaskPid $TaskPid | ConvertFrom-Json
if ($LASTEXITCODE -ne 0) { throw 'Retained host preflight failed' }
$record.PSObject.Properties.Remove('spatialScope')
$record.fixtureExtent = @{ numeric = '2x2 exact composition / 160x90 same-raster reference'; visual = 'actual primary physical extent'; scope = 'Ordinary Viewer; short visible main-screen observations' }
$other = @(Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $TaskPid -and $_.Name -eq 'node.exe' -and $_.CommandLine -match '(cloudViewerTemporal[\\/]native\.mjs.+run|runAcceptance|run\w*Performance)' } | Select-Object ProcessId,Name,CommandLine)
if ($other.Count) { throw 'Another bounded native/performance process exists' }
Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class ViewerDisplayMode { [DllImport("user32.dll",CharSet=CharSet.Unicode)] public static extern bool EnumDisplaySettingsEx(string name,int mode,IntPtr value,int flags); }'
$mode = [Runtime.InteropServices.Marshal]::AllocHGlobal(220)
try {
  for ($i = 0; $i -lt 220; $i++) { [Runtime.InteropServices.Marshal]::WriteByte($mode, $i, 0) }
  [Runtime.InteropServices.Marshal]::WriteInt16($mode, 68, 220)
  if (-not [ViewerDisplayMode]::EnumDisplaySettingsEx($record.primaryScreen.deviceName, -1, $mode, 0)) { throw 'Primary current display mode is unavailable' }
  $width = [Runtime.InteropServices.Marshal]::ReadInt32($mode, 172)
  $height = [Runtime.InteropServices.Marshal]::ReadInt32($mode, 176)
  $hz = [Runtime.InteropServices.Marshal]::ReadInt32($mode, 184)
  if ($width -ne $record.primaryScreen.width -or $height -ne $record.primaryScreen.height -or $hz -le 1) { throw 'Physical primary display/refresh identity mismatch' }
  $record.primaryScreen | Add-Member -NotePropertyName refreshRateHz -NotePropertyValue $hz
} finally { [Runtime.InteropServices.Marshal]::FreeHGlobal($mode) }
$record | Add-Member -NotePropertyName viewerTemporalScope -NotePropertyValue 'One ordinary Viewer Scene/Resource worker pair; physical canvas extent; finite interval/CPU observations; small numerical controls are separate'
$record | ConvertTo-Json -Depth 8 -Compress
