param([int]$TaskPid)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
$primary = [System.Windows.Forms.Screen]::PrimaryScreen
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class CloudPassAblationDisplay {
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
}
'@
$mode = New-Object CloudPassAblationDisplay+Mode
$mode.size = [Runtime.InteropServices.Marshal]::SizeOf($mode)
if (-not [CloudPassAblationDisplay]::EnumDisplaySettings($primary.DeviceName, -1, [ref]$mode)) { throw 'Cannot query physical primary display mode' }
$processes = @(Get-CimInstance Win32_Process | Where-Object { ($_.Name -eq 'node.exe' -or $_.Name -eq 'chrome.exe') -and $_.ProcessId -ne $TaskPid -and ($_.CommandLine -match 'tools[\\/]cloudPassAblation[\\/]native\.mjs|cloud-pass-ablation-run=') } | Select-Object ProcessId,ParentProcessId,Name,CommandLine)
@{capturedAt=[DateTime]::UtcNow.ToString('o');monitor=@{width=$mode.pelsWidth;height=$mode.pelsHeight;refreshHz=$mode.displayFrequency;device=$primary.DeviceName;logicalWidth=$primary.Bounds.Width;logicalHeight=$primary.Bounds.Height};oldTaskProcesses=$processes} | ConvertTo-Json -Depth 6 -Compress
