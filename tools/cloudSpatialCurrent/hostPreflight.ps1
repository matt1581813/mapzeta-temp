param([int]$TaskPid)
$ErrorActionPreference = 'Stop'
$record = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File tools/cloudTemporalQuality/hostPreflight.ps1 -TaskPid $TaskPid | ConvertFrom-Json
if ($LASTEXITCODE -ne 0) { throw 'Retained NVIDIA host preflight failed' }
$other = @(Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $TaskPid -and $_.Name -eq 'node.exe' -and $_.CommandLine -match '(cloudAlphaHistory|cloudSpatialCurrent)[\\/]native\.mjs.+run' } | Select-Object ProcessId,Name,CommandLine)
if ($other.Count) { throw 'Another cloud Alpha/spatial native process exists' }
$record | Add-Member -NotePropertyName spatialScope -NotePropertyValue '44 retained numeric frames;16 production spatial controls; visual attachments at accepted20/29/30/31; no primary-screen performance'
$record | ConvertTo-Json -Depth 8 -Compress
