[CmdletBinding()]
param([Parameter(Mandatory=$true)][string]$ConfigPath)
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'

# Only this helper is elevated. Its write boundary is the task's declared artifact directory.
$projectRoot=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
$config=Get-Content -LiteralPath $ConfigPath -Raw | ConvertFrom-Json
$output=[IO.Path]::GetFullPath((Join-Path $projectRoot $config.outputDirectory))
$allowed=[IO.Path]::GetFullPath((Join-Path $projectRoot 'artifacts\migration\performance\nativeSweep'))+'\'
if(-not $output.StartsWith($allowed,[StringComparison]::OrdinalIgnoreCase)){throw 'Native capture output is outside the declared task boundary'}
if($config.maximumSeconds -lt 30 -or $config.maximumSeconds -gt 300){throw 'Native capture must remain bounded to30..300seconds'}
if($config.instanceName -notmatch '^MapZetaCppSweep_[a-zA-Z0-9]+$'){throw 'Invalid owned WPR instance identity'}
$profile=(Join-Path $PSScriptRoot 'nativeSweep.wprp')+'!MapZetaNativeSweep'
if($config.PSObject.Properties.Name -contains 'profile'){
 if($config.profile -ne 'cadence'){throw 'Unknown bounded native capture profile'}
 $profile=(Join-Path $PSScriptRoot 'nativeCadence.wprp')+'!MapZetaNativeCadence'
}
$disk=[IO.DriveInfo]::new([IO.Path]::GetPathRoot($output))
$mergeSeconds=240
if($config.PSObject.Properties.Name -contains 'maximumMergeSeconds'){$mergeSeconds=[int]$config.maximumMergeSeconds}
if($mergeSeconds -lt 30 -or $mergeSeconds -gt 240){throw 'Native merge must remain bounded to30..240seconds'}
$trace=Join-Path $output 'native.etl'
if(Test-Path -LiteralPath $trace){throw 'Existing native evidence must not be overwritten'}
$state=[ordered]@{status='starting';pid=$PID;instanceName=$config.instanceName;administrator=([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator);utc=(Get-Date).ToUniversalTime().ToString('o');stopwatchTicks=[Diagnostics.Stopwatch]::GetTimestamp();stopwatchFrequency=[Diagnostics.Stopwatch]::Frequency;trace=$trace}
$started=$false
try{
 if(-not $state.administrator){throw 'Native CPU/CSwitch sampling requires the already-authorized administrator token'}
 & "$env:SystemRoot\System32\wpr.exe" -start $profile -filemode -instancename $config.instanceName *> (Join-Path $output 'wpr-start.log')
 if($LASTEXITCODE -ne 0){throw ('Owned WPR start failed: '+$LASTEXITCODE)}
 $started=$true;$state.status='recording';$state['startedUtc']=(Get-Date).ToUniversalTime().ToString('o');$state['startedTicks']=[Diagnostics.Stopwatch]::GetTimestamp()
 $state | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $output 'collector-ready.json') -Encoding utf8
 $until=[DateTime]::UtcNow.AddSeconds($config.maximumSeconds)
 while([DateTime]::UtcNow -lt $until -and -not(Test-Path -LiteralPath (Join-Path $output 'stop.signal'))){
  # Codex,2026-11-08: this capture actually exhausted C: during merge. Keep host-only disk checks outside all measured Workers.
  if($disk.AvailableFreeSpace -lt 8GB){$state['recordingStoppedForDisk']=$true;break}
  Start-Sleep -Milliseconds 250
 }
 $state['deadlineReached']=[DateTime]::UtcNow -ge $until
}catch{$state.status='failed';$state['error']=$_.Exception.ToString()}
finally{
 if($started){
  $state['stoppingUtc']=(Get-Date).ToUniversalTime().ToString('o');$state['stoppingTicks']=[Diagnostics.Stopwatch]::GetTimestamp()
  # Stop only the unique instance created successfully above;never cancel another task's WPR session.
  # Retain the actual process handle: Start-Process returned a null exit status in the failed preflight.
  $merge=[Diagnostics.Process]::new();$merge.StartInfo=[Diagnostics.ProcessStartInfo]::new()
  $merge.StartInfo.FileName="$env:SystemRoot\System32\wpr.exe"
  $merge.StartInfo.Arguments='-stop "'+$trace+'" "MapZeta CppGC native finalizer CPU" -skipPdbGen -instancename '+$config.instanceName
  $merge.StartInfo.UseShellExecute=$false;$merge.StartInfo.CreateNoWindow=$true
  $merge.StartInfo.RedirectStandardOutput=$true;$merge.StartInfo.RedirectStandardError=$true
  $null=$merge.Start();$stdout=$merge.StandardOutput.ReadToEndAsync();$stderr=$merge.StandardError.ReadToEndAsync()
  $mergeUntil=[DateTime]::UtcNow.AddSeconds($mergeSeconds)
  while(-not $merge.HasExited){
   if($disk.AvailableFreeSpace -lt 4GB -or [DateTime]::UtcNow -ge $mergeUntil){
    $state.status='failed';$state['mergeAborted']=$true;$state['mergeFreeBytes']=$disk.AvailableFreeSpace
    $state['error']='Owned WPR merge exceeded its time or disk budget; no product performance conclusion.'
    # This Process object belongs to the single -stop command above. Never kill another WPR instance or delete trace files.
    $merge.Kill();$null=$merge.WaitForExit(5000);break
   }
   Start-Sleep -Milliseconds 250
  }
  if($merge.HasExited){$merge.WaitForExit();$merge.Refresh()}
  if($stdout.Wait(5000)){[IO.File]::WriteAllText((Join-Path $output 'wpr-stop.log'),$stdout.Result)}else{$state['stdoutIncomplete']=$true}
  if($stderr.Wait(5000)){[IO.File]::WriteAllText((Join-Path $output 'wpr-stop.stderr.log'),$stderr.Result)}else{$state['stderrIncomplete']=$true}
  $state['stopExitCode']=if($merge.HasExited){$merge.ExitCode}else{-1}
  # A failed/aborted WPR merge can remove its own unfinished output, as this incident demonstrated.
  if(Test-Path -LiteralPath $trace){$state['traceBytes']=(Get-Item -LiteralPath $trace).Length}else{$state['traceMissing']=$true}
  if($state.stopExitCode -eq 0 -and -not $state.Contains('traceMissing')){if($state.status -ne 'failed'){$state.status='completed'}}else{$state.status='failed'}
 }
 $state['finishedUtc']=(Get-Date).ToUniversalTime().ToString('o');$state | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $output 'collector-result.json') -Encoding utf8
}
