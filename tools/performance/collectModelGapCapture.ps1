[CmdletBinding()]
param([Parameter(Mandatory=$true)][string]$ConfigPath)
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'

# Adapted from collectNativeSweep.ps1. This independent capture uses a128MiB memory ring,
# not an unbounded file session; it never stops another task's WPR instance.
$projectRoot=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
$config=Get-Content -LiteralPath $ConfigPath -Raw | ConvertFrom-Json
if(($config.PSObject.Properties.Name -contains 'profile') -and $config.profile -notin @('cadence','wait-stacks')){throw 'Unknown declared native capture profile'}
$output=[IO.Path]::GetFullPath((Join-Path $projectRoot $config.outputDirectory))
$waitStacks=($config.PSObject.Properties.Name -contains 'profile') -and $config.profile -eq 'wait-stacks'
$relativeRoot=if($waitStacks){'artifacts\migration\performance\nativeSweep\presentWaitCapture'}else{'artifacts\migration\performance\nativeSweep\modelGapCapture'}
$allowed=[IO.Path]::GetFullPath((Join-Path $projectRoot $relativeRoot))+'\'
if(-not $output.StartsWith($allowed,[StringComparison]::OrdinalIgnoreCase)){throw 'Capture output is outside the declared model-gap boundary'}
if($config.instanceName -notmatch '^MapZetaModelGap_[a-zA-Z0-9]+$'){throw 'Invalid owned WPR instance'}
$trace=Join-Path $output 'native.etl'
if(Test-Path -LiteralPath $trace){throw 'Existing native evidence must not be overwritten'}
$mergeSeconds=if($waitStacks){240}else{120}
$ringBytes=if($waitStacks){268435456}else{134217728}
$state=[ordered]@{status='starting';pid=$PID;instanceName=$config.instanceName;administrator=([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator);stopwatchTicks=[Diagnostics.Stopwatch]::GetTimestamp();stopwatchFrequency=[Diagnostics.Stopwatch]::Frequency;trace=$trace;ringBytes=$ringBytes;maximumSeconds=60;maximumMergeSeconds=$mergeSeconds}
$started=$false
try{
  if(-not $state.administrator){throw 'Native CPU/CSwitch sampling requires an administrator token'}
  # The follow-up captures the real outgoing wait and wake stacks,with its own budget and memory ring.
  $profile=if($waitStacks){(Join-Path $PSScriptRoot 'presentWaitCapture.wprp')+'!MapZetaPresentWait'}else{(Join-Path $PSScriptRoot 'modelGapCapture.wprp')+'!MapZetaModelGap'}
  & "$env:SystemRoot\System32\wpr.exe" -start $profile -instancename $config.instanceName *> (Join-Path $output 'wpr-start.log')
  if($LASTEXITCODE -ne 0){throw ('Owned WPR start failed: '+$LASTEXITCODE)}
  $started=$true;$state.status='recording';$state['startedUtc']=[DateTime]::UtcNow.ToString('o');$state['startedTicks']=[Diagnostics.Stopwatch]::GetTimestamp()
  $state | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $output 'collector-ready.json') -Encoding utf8
  $until=[DateTime]::UtcNow.AddSeconds(60)
  while([DateTime]::UtcNow -lt $until -and -not(Test-Path -LiteralPath (Join-Path $output 'stop.signal'))){Start-Sleep -Milliseconds 100}
  $state['deadlineReached']=[DateTime]::UtcNow -ge $until
}catch{$state.status='failed';$state['error']=$_.Exception.ToString()}
finally{
  if($started){
    $state['stoppingUtc']=[DateTime]::UtcNow.ToString('o');$state['stoppingTicks']=[Diagnostics.Stopwatch]::GetTimestamp()
    $merge=[Diagnostics.Process]::new();$merge.StartInfo=[Diagnostics.ProcessStartInfo]::new()
    $merge.StartInfo.FileName="$env:SystemRoot\System32\wpr.exe"
    $merge.StartInfo.Arguments='-stop "'+$trace+'" "MapZeta single model gap" -skipPdbGen -instancename '+$config.instanceName
    $merge.StartInfo.UseShellExecute=$false;$merge.StartInfo.CreateNoWindow=$true
    $merge.StartInfo.RedirectStandardOutput=$true;$merge.StartInfo.RedirectStandardError=$true
    $null=$merge.Start();$stdout=$merge.StandardOutput.ReadToEndAsync();$stderr=$merge.StandardError.ReadToEndAsync()
    $mergeUntil=[DateTime]::UtcNow.AddSeconds($mergeSeconds)
    while(-not $merge.HasExited){
      if([DateTime]::UtcNow -ge $mergeUntil -or ((Test-Path -LiteralPath $trace) -and (Get-Item -LiteralPath $trace).Length -gt 1GB)){
        $state.status='failed';$state['mergeAborted']=$true;$state['error']='Owned merge exceeded its declared deadline or1GiB output';$merge.Kill();$null=$merge.WaitForExit(5000);break
      }
      Start-Sleep -Milliseconds 100
    }
    if($merge.HasExited){$merge.WaitForExit();$merge.Refresh()}
    if($stdout.Wait(5000)){[IO.File]::WriteAllText((Join-Path $output 'wpr-stop.log'),$stdout.Result)}
    if($stderr.Wait(5000)){[IO.File]::WriteAllText((Join-Path $output 'wpr-stop.stderr.log'),$stderr.Result)}
    $state['stopExitCode']=if($merge.HasExited){$merge.ExitCode}else{-1}
    if(Test-Path -LiteralPath $trace){$state['traceBytes']=(Get-Item -LiteralPath $trace).Length}else{$state['traceMissing']=$true}
    if($state.stopExitCode -eq 0 -and -not $state.Contains('traceMissing')){if($state.status -ne 'failed'){$state.status='completed'}}else{$state.status='failed'}
  }
  $state['finishedUtc']=[DateTime]::UtcNow.ToString('o')
  $state | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $output 'collector-result.json') -Encoding utf8
}
