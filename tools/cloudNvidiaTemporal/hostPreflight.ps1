param([int]$TaskPid)
$ErrorActionPreference = 'Stop'
# Native-only preflight: exactly one physical NVIDIA device must agree across CIM and nvidia-smi.
$physical = @(Get-CimInstance Win32_VideoController | Where-Object { $_.PNPDeviceID -match 'VEN_10DE&DEV_([0-9A-Fa-f]{4})' } | Select-Object Name,PNPDeviceID,DriverVersion)
if ($physical.Count -ne 1) { throw 'NVIDIA physical-device identity is missing or ambiguous' }
$deviceMatch = [regex]::Match($physical[0].PNPDeviceID, 'VEN_10DE&DEV_([0-9A-Fa-f]{4})')
$deviceId = $deviceMatch.Groups[1].Value.ToLowerInvariant()
$query = @(& nvidia-smi '--query-gpu=uuid,pci.bus_id,pci.device_id,name,utilization.gpu,memory.used,memory.total' '--format=csv,noheader,nounits')
if ($LASTEXITCODE -ne 0) { throw 'nvidia-smi preflight failed' }
$cards = @($query | ConvertFrom-Csv -Header uuid,pciBusId,pciDeviceId,name,utilizationPercent,memoryUsedMiB,memoryTotalMiB)
if ($cards.Count -ne 1) { throw 'nvidia-smi device association is missing or ambiguous' }
$card = $cards[0]
$pci = $card.pciDeviceId.Trim().ToLowerInvariant()
if ($pci -notmatch '^0x([0-9a-f]{4})10de$' -or $Matches[1] -ne $deviceId) { throw 'CIM and nvidia-smi PCI device/vendor disagree' }
if ($card.utilizationPercent.Trim() -notmatch '^\d+(\.\d+)?$') { throw 'NVIDIA load is unavailable; missing is not zero' }
$load = [double]::Parse($card.utilizationPercent.Trim(), [Globalization.CultureInfo]::InvariantCulture)
if ($load -lt 0 -or $load -ge 60) { throw 'Matched NVIDIA whole-device utilization must be below 60 percent' }
$other = @(Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $TaskPid -and ($_.Name -eq 'node.exe' -or $_.Name -eq 'chrome.exe') -and ($_.CommandLine -match 'cloud-nvidia-temporal-run=|cloud-temporal-run=|tools[\\/]cloudNvidiaTemporal[\\/]native\.mjs.+run|tools[\\/]cloudTemporal[\\/].*(acceptanceNative|native)\.mjs.+run') } | Select-Object ProcessId,ParentProcessId,Name,CommandLine)
if ($other.Count) { throw 'Another cloud native task process exists' }
@{capturedAt=[DateTime]::UtcNow.ToString('o');physicalNvidia=$physical;gpu=@{uuid=$card.uuid.Trim();pciBusId=$card.pciBusId.Trim();pciDeviceId=$pci;deviceId=$deviceId;name=$card.name.Trim();utilizationPercent=$load;memoryUsedMiB=$card.memoryUsedMiB.Trim();memoryTotalMiB=$card.memoryTotalMiB.Trim()};associationRule='Exactly one NVIDIA CIM device and one nvidia-smi UUID; PCI device/vendor agree. Worker must independently confirm NVIDIA Lovelace and any disclosed device ID.';metric='nvidia-smi utilization.gpu whole NVIDIA device sample; not AMD load, frame time or FPS';otherTaskProcesses=$other} | ConvertTo-Json -Depth 6 -Compress
