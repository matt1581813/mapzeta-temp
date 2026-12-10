param(
    [Parameter(Mandatory=$true)][string]$Executable,
    [Parameter(Mandatory=$true)][string[]]$ProcessArguments,
    [Parameter(Mandatory=$true)][string]$OutputDirectory,
    [int]$MaximumSeconds = 300,
    [double]$MaximumWorkingSetGiB = 2,
    [double]$MinimumFreeAtStartGiB = 8,
    [double]$MinimumFreeMemoryGiB = 8,
    [string]$DiskBudgetRoot = '',
    [double]$MinimumFreeDiskGiB = 0
)
$ErrorActionPreference = 'Stop'
$output = [IO.Path]::GetFullPath($OutputDirectory)
if (Test-Path -LiteralPath $output) { throw 'Use a new, immutable run directory.' }
$before = Get-CimInstance Win32_OperatingSystem
if ($before.FreePhysicalMemory * 1KB -lt $MinimumFreeAtStartGiB * 1GB) { throw 'Insufficient free physical memory before launch.' }
# Native engine builds write substantial object/PDB data; this optional host-only
# two-second budget also covers the previously observed disk-full write failure.
$budgetDrive=$null
$minimumFreeDiskBytes=$null
if($MinimumFreeDiskGiB -gt 0){
    $budgetDrive=[IO.DriveInfo]::new([IO.Path]::GetPathRoot([IO.Path]::GetFullPath($DiskBudgetRoot)))
    $minimumFreeDiskBytes=$budgetDrive.AvailableFreeSpace
    if($minimumFreeDiskBytes -lt $MinimumFreeDiskGiB * 1GB){throw 'Insufficient free disk space before launch.'}
}
New-Item -ItemType Directory -Path $output -Force | Out-Null
$env:OPENBLAS_NUM_THREADS = '1'
$env:OMP_NUM_THREADS = '1'
$started = [DateTime]::UtcNow
$record = [ordered]@{status='starting'; executable=$Executable; arguments=$ProcessArguments; startedUtc=$started.ToString('o'); maximumSeconds=$MaximumSeconds; maximumWorkingSetGiB=$MaximumWorkingSetGiB; minimumFreeAtStartGiB=$MinimumFreeAtStartGiB; minimumFreeMemoryGiB=$MinimumFreeMemoryGiB; privateBytesAlsoBounded=$true}
if($null -ne $budgetDrive){$record.diskBudgetRoot=$budgetDrive.RootDirectory.FullName;$record.minimumFreeDiskGiB=$MinimumFreeDiskGiB}
$record | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath "$output/run.json" -Encoding utf8
$process = Start-Process -FilePath $Executable -ArgumentList $ProcessArguments -WindowStyle Hidden -PassThru -RedirectStandardOutput "$output/stdout.log" -RedirectStandardError "$output/stderr.log"
$record.pid = $process.Id
$record.status = 'running'
$record | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath "$output/run.json" -Encoding utf8
Write-Output "Started PID $($process.Id): $output"
$peakBytes = 0L
$peakPrivateBytes = 0L
$minimumFreeBytes = [long]$before.FreePhysicalMemory * 1KB
$stopReason = $null
while (-not $process.WaitForExit(2000)) {
    $process.Refresh()
    $os = Get-CimInstance Win32_OperatingSystem
    $freeBytes = [long]$os.FreePhysicalMemory * 1KB
    $peakBytes = [math]::Max($peakBytes, $process.WorkingSet64)
    $peakPrivateBytes = [math]::Max($peakPrivateBytes, $process.PrivateMemorySize64)
    $minimumFreeBytes = [math]::Min($minimumFreeBytes, $freeBytes)
    if($null -ne $budgetDrive){$minimumFreeDiskBytes=[math]::Min($minimumFreeDiskBytes,$budgetDrive.AvailableFreeSpace)}
    $elapsed = ([DateTime]::UtcNow - $started).TotalSeconds
    @{utc=[DateTime]::UtcNow.ToString('o'); elapsedSeconds=$elapsed; workingSetBytes=$process.WorkingSet64; privateBytes=$process.PrivateMemorySize64; freePhysicalBytes=$freeBytes; cpuTotalSeconds=$process.TotalProcessorTime.TotalSeconds} | ConvertTo-Json -Compress | Add-Content -LiteralPath "$output/memory.jsonl" -Encoding utf8
    if ($elapsed -gt $MaximumSeconds) { $stopReason = 'timeout' }
    elseif ($process.WorkingSet64 -gt $MaximumWorkingSetGiB * 1GB -or $process.PrivateMemorySize64 -gt $MaximumWorkingSetGiB * 1GB) { $stopReason = 'process-memory-limit' }
    elseif ($freeBytes -lt $MinimumFreeMemoryGiB * 1GB) { $stopReason = 'host-memory-limit' }
    elseif ($null -ne $budgetDrive -and $minimumFreeDiskBytes -lt $MinimumFreeDiskGiB * 1GB) { $stopReason = 'disk-space-limit' }
    if ($stopReason) {
        # Prior UE/Node runs exhausted host memory. Stop only this run's root and
        # current descendants; never stop an unrelated editor or browser.
        $inventory = @(Get-CimInstance Win32_Process)
        $owned = [Collections.Generic.HashSet[int]]::new()
        [void]$owned.Add($process.Id)
        do {
            $added = $false
            foreach ($item in $inventory) {
                if ($owned.Contains([int]$item.ParentProcessId) -and $item.CreationDate.ToUniversalTime() -ge $started -and $owned.Add([int]$item.ProcessId)) { $added = $true }
            }
        } while ($added)
        foreach ($ownedPid in $owned) {
            $target = Get-Process -Id $ownedPid -ErrorAction SilentlyContinue
            if ($target -and $target.StartTime.ToUniversalTime() -ge $started) { Stop-Process -InputObject $target -Force }
        }
        $process.WaitForExit()
        break
    }
}
$process.Refresh()
$record.status = if ($stopReason) {'stopped-by-budget'} elseif ($process.ExitCode -eq 0) {'completed'} else {'failed'}
$record.exitCode = $process.ExitCode
$record.stopReason = $stopReason
$record.finishedUtc = [DateTime]::UtcNow.ToString('o')
$record.peakObservedWorkingSetBytes = $peakBytes
$record.peakObservedPrivateBytes = $peakPrivateBytes
$record.minimumObservedFreePhysicalBytes = $minimumFreeBytes
if($null -ne $budgetDrive){$record.minimumObservedFreeDiskBytes=$minimumFreeDiskBytes}
$record | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath "$output/run.json" -Encoding utf8
Write-Output ($record | ConvertTo-Json -Depth 5 -Compress)
if ($record.status -ne 'completed') { exit 1 }
