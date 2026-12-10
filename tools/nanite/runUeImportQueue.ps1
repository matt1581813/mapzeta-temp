param([Parameter(Mandatory=$true)][string]$QueuePath)
$ErrorActionPreference='Stop'
$queue=Get-Content -LiteralPath $QueuePath -Raw | ConvertFrom-Json
$progress=[ordered]@{status='running'; completed=@(); active=$null}
foreach ($item in $queue.items) {
    if (Test-Path -LiteralPath $item.report) {
        $prior=Get-Content -LiteralPath $item.report -Raw | ConvertFrom-Json
        if ($prior.status -eq 'prepared-geometry-part') {
            $priorRun=Get-Content -LiteralPath "$($item.run)/run.json" -Raw | ConvertFrom-Json
            # A saved map preceded a real late-shutdown crash in part03. Do not
            # turn that failed producer into success merely by restarting a queue.
            if ($priorRun.status -ne 'completed') { throw "Saved data from a failed process needs an independent reopen verification: $($item.report)" }
            $progress.completed+= $item.config
            continue
        }
        throw "Prior incomplete import needs diagnosis: $($item.report)"
    }
    $progress.active=$item.config
    $progress | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $queue.progress -Encoding utf8
    & "$PSScriptRoot/runBoundedNaniteProcess.ps1" -Executable $queue.engine -ProcessArguments @($queue.project,'-unattended','-nop4','-nosplash','-nosound','-NullRHI',"-ExecutePythonScript=$PSScriptRoot/prepareUeChinaZun.py","-NaniteImportConfig=$($item.config)","-abslog=$($item.log)") -OutputDirectory $item.run -MaximumSeconds 1200 -MaximumWorkingSetGiB 12 -MinimumFreeAtStartGiB 16 -MinimumFreeMemoryGiB 8
    $run=Get-Content -LiteralPath "$($item.run)/run.json" -Raw | ConvertFrom-Json
    $report=if(Test-Path -LiteralPath $item.report){Get-Content -LiteralPath $item.report -Raw | ConvertFrom-Json}else{$null}
    if ($run.status -ne 'completed' -or $report.status -ne 'prepared-geometry-part') {
        $progress.status='failed'
        $progress | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $queue.progress -Encoding utf8
        throw "Import stopped; no automatic retry: $($item.config)"
    }
    $progress.completed+= $item.config
}
$progress.status='completed'
$progress.active=$null
$progress | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $queue.progress -Encoding utf8
