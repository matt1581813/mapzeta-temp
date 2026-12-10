param(
    [Parameter(Mandatory=$true)][string]$Configuration,
    [Parameter(Mandatory=$true)][ValidateSet('export','import')][string]$Mode,
    [Parameter(Mandatory=$true)][string]$RunDirectory
)
$ErrorActionPreference='Stop'
$config=Get-Content -LiteralPath $Configuration -Raw | ConvertFrom-Json
if(Get-Process UnrealEditor -ErrorAction SilentlyContinue){throw 'Another Unreal process is active'}
$gpu=[double]((& nvidia-smi --query-gpu=utilization.gpu --format=csv,noheader,nounits).Trim())
if($gpu -ge 60){throw 'GPU entry load is at least 60 percent'}
$display=@(Get-CimInstance Win32_VideoController | Where-Object {$_.CurrentHorizontalResolution -gt 0})
if($display.Count -ne 1 -or $display[0].CurrentHorizontalResolution -ne 2560 -or $display[0].CurrentVerticalResolution -ne 1440){throw 'Actual physical resolution no longer matches the frozen gate'}
$baseline=Get-Content -LiteralPath $config.baselineRunRecord -Raw | ConvertFrom-Json
$arguments=@($baseline.arguments | Where-Object {$_ -notlike '-trace=*' -and $_ -notlike '-tracefile=*' -and $_ -ne '-NaniteAdditionalViews' -and $_ -ne '-NaniteAuditRouting' -and $_ -notlike '-NaniteRunDir=*'} | ForEach-Object {
    if($_ -like '*.uproject'){$config.project}
    elseif($_ -eq '/Game/Bench/NineDefault20261112Sequential'){if($Mode -eq 'import'){'/Engine/Maps/Entry'}else{$_}}
    elseif($_ -like '-abslog=*'){"-abslog=$RunDirectory/engine.log"}
    else{$_}
})+@("-InteropMode=$Mode","-InteropConfig=$Configuration")
& "$PSScriptRoot/../runBoundedNaniteProcess.ps1" -Executable $baseline.executable -ProcessArguments $arguments -OutputDirectory $RunDirectory -MaximumSeconds 180 -MaximumWorkingSetGiB 12 -MinimumFreeAtStartGiB 16 -MinimumFreeMemoryGiB 8
if($LASTEXITCODE -ne 0){throw 'Native interop run failed; preserve evidence and do not repeat automatically'}
