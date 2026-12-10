param([int]$TaskPid)
$ErrorActionPreference = 'Stop'
$record = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File tools/cloudNvidiaTemporal/hostPreflight.ps1 -TaskPid $TaskPid | ConvertFrom-Json
if ($LASTEXITCODE -ne 0) { throw 'Existing NVIDIA host identity/load preflight failed' }
Add-Type -TypeDefinition 'using System.Runtime.InteropServices; public static class QualityDpi { [DllImport("user32.dll")] public static extern bool SetProcessDPIAware(); }'
[QualityDpi]::SetProcessDPIAware() | Out-Null
Add-Type -AssemblyName System.Windows.Forms
$screen = [System.Windows.Forms.Screen]::PrimaryScreen
$other = @(Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $TaskPid -and ($_.Name -eq 'node.exe' -or $_.Name -eq 'chrome.exe') -and $_.CommandLine -match 'cloud-temporal-quality-native=|cloudTemporalQuality[\\/]native\.mjs.+run' } | Select-Object ProcessId,Name,CommandLine)
if ($other.Count) { throw 'Another cloud quality native process exists' }
$record | Add-Member -NotePropertyName primaryScreen -NotePropertyValue @{width=$screen.Bounds.Width;height=$screen.Bounds.Height;deviceName=$screen.DeviceName;physicalPixels=$true}
$record | Add-Member -NotePropertyName fixtureExtent -NotePropertyValue @{numeric='16x16 / 17x13 / 3x2';visual='512x288';scope='Private component; no primary-screen performance claim'}
$record | ConvertTo-Json -Depth 8 -Compress
