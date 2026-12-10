param([int]$TaskPid = 0, [string]$RunId = '')
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class PoolNativeDisplay {
 [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
 public struct Mode {
  [MarshalAs(UnmanagedType.ByValTStr, SizeConst=32)] public string deviceName;
  public short specVersion, driverVersion, size, driverExtra;
  public int fields, positionX, positionY, displayOrientation, displayFixedOutput;
  public short color, duplex, yResolution, ttOption, collate;
  [MarshalAs(UnmanagedType.ByValTStr, SizeConst=32)] public string formName;
  public short logPixels;
  public int bitsPerPel, pelsWidth, pelsHeight, displayFlags, displayFrequency, icmMethod, icmIntent, mediaType, ditherType, reserved1, reserved2, panningWidth, panningHeight;
 }
 [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern bool EnumDisplaySettings(string deviceName, int modeNum, ref Mode mode);
 [DllImport("user32.dll")] public static extern uint GetDpiForSystem();
}
'@
$primary = [System.Windows.Forms.Screen]::PrimaryScreen
$displayMode = New-Object PoolNativeDisplay+Mode
$displayMode.size = [Runtime.InteropServices.Marshal]::SizeOf($displayMode)
if (-not [PoolNativeDisplay]::EnumDisplaySettings($primary.DeviceName, -1, [ref]$displayMode)) { throw 'Physical display mode is unavailable.' }
$physical = @(Get-CimInstance Win32_VideoController | Where-Object { $_.PNPDeviceID -match 'VEN_10DE&DEV_([0-9A-Fa-f]{4})' } | Select-Object Name,PNPDeviceID,DriverVersion)
if ($physical.Count -ne 1) { throw 'Exactly one physical NVIDIA CIM identity is required.' }
$deviceId = [regex]::Match($physical[0].PNPDeviceID, 'VEN_10DE&DEV_([0-9A-Fa-f]{4})').Groups[1].Value.ToLowerInvariant()
$query = @(& nvidia-smi '--query-gpu=uuid,pci.bus_id,pci.device_id,name,utilization.gpu,memory.used,memory.total' '--format=csv,noheader,nounits')
if ($LASTEXITCODE -ne 0) { throw 'nvidia-smi failed.' }
$cards = @($query | ConvertFrom-Csv -Header uuid,pciBusId,pciDeviceId,name,utilizationPercent,memoryUsedMiB,memoryTotalMiB)
if ($cards.Count -ne 1) { throw 'Exactly one nvidia-smi identity is required for PCI association.' }
$card = $cards[0]
$pci = $card.pciDeviceId.Trim().ToLowerInvariant()
if ($pci -notmatch '^0x([0-9a-f]{4})10de$' -or $Matches[1] -ne $deviceId) { throw 'CIM and nvidia-smi PCI device/vendor disagree.' }
$loadText = $card.utilizationPercent.Trim()
if ($loadText -notmatch '^\d+(\.\d+)?$') { throw 'NVIDIA utilization is unavailable; missing is not zero.' }
$load = [double]::Parse($loadText, [Globalization.CultureInfo]::InvariantCulture)
if ($load -lt 0 -or $load -gt 100) { throw 'Invalid NVIDIA utilization sample.' }
$taskProcesses = @(Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $TaskPid -and ($_.Name -eq 'node.exe' -or $_.Name -eq 'chrome.exe') -and $_.CommandLine -match 'runPoolNativeAcceptance\.mjs.*\brun\b|pool-native-run=' } | Select-Object ProcessId,ParentProcessId,Name,CommandLine)
$own = @($taskProcesses | Where-Object { $RunId -ne '' -and $_.CommandLine.Contains('pool-native-run=' + $RunId) })
$other = @($taskProcesses | Where-Object { -not ($RunId -ne '' -and $_.CommandLine.Contains('pool-native-run=' + $RunId)) })
$status = if ($other.Count -ne 0) { 'task-already-running' } elseif ($load -ge 60) { 'waiting-for-gpu' } else { 'ready' }
@{capturedAt=[DateTime]::UtcNow.ToString('o');status=$status;monitor=@{width=$displayMode.pelsWidth;height=$displayMode.pelsHeight;refreshHz=$displayMode.displayFrequency;device=$primary.DeviceName;logicalWidth=$primary.Bounds.Width;logicalHeight=$primary.Bounds.Height;systemDpi=[PoolNativeDisplay]::GetDpiForSystem();testDeviceScaleFactor=1;pixelConvention='viewport CSS pixels and canvas backing pixels both equal physical primary mode; browser DPR forced to 1'};physicalNvidia=$physical;gpu=@{uuid=$card.uuid.Trim();pciBusId=$card.pciBusId.Trim();pciDeviceId=$pci;deviceId=$deviceId;name=$card.name.Trim();utilizationPercent=$load;memoryUsedMiB=$card.memoryUsedMiB.Trim();memoryTotalMiB=$card.memoryTotalMiB.Trim()};metric='Whole NVIDIA device sample, not frame time, FPS or per-process VRAM';otherTaskProcesses=$other;ownBrowserProcesses=$own} | ConvertTo-Json -Depth 7 -Compress
