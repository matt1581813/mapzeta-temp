[CmdletBinding()]
param([Parameter(Mandatory=$true)][string]$ConfigPath)
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
$projectRoot=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
$config=Get-Content -LiteralPath $ConfigPath -Raw | ConvertFrom-Json
$output=[IO.Path]::GetFullPath((Join-Path $projectRoot $config.outputDirectory))
$allowed=[IO.Path]::GetFullPath((Join-Path $projectRoot 'artifacts\migration\performance\nativeSweep'))+'\'
if(-not $output.StartsWith($allowed,[StringComparison]::OrdinalIgnoreCase)){throw 'Native capture output is outside the declared task boundary'}
[IO.Directory]::CreateDirectory($output) | Out-Null
if(Test-Path -LiteralPath (Join-Path $output 'launch.json')){throw 'This finite capture was already launched;inspect its actual process/progress instead of duplicating it'}
$launch=[ordered]@{status='requesting-elevation';hostPid=$PID;configPath=[IO.Path]::GetFullPath($ConfigPath);requestedUtc=(Get-Date).ToUniversalTime().ToString('o');browserConfig=$config.browserConfig}
$launch | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $output 'launch.json') -Encoding utf8
$helper=$null
try{
 $script=Join-Path $PSScriptRoot 'collectNativeSweep.ps1'
 $helper=Start-Process -FilePath "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -Verb RunAs -WindowStyle Hidden -PassThru -ArgumentList @('-NoProfile','-ExecutionPolicy','Bypass','-File',('"'+$script+'"'),'-ConfigPath',('"'+$launch.configPath+'"'))
 $launch.status='waiting-for-collector';$launch['collectorPid']=$helper.Id;$launch | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $output 'launch.json') -Encoding utf8
 $until=[DateTime]::UtcNow.AddSeconds(30)
 while(-not(Test-Path -LiteralPath (Join-Path $output 'collector-ready.json'))){
  if(Test-Path -LiteralPath (Join-Path $output 'collector-result.json')){throw 'Native collector ended before readiness;retained collector-result.json has the cause'}
  if([DateTime]::UtcNow -ge $until){throw 'Native collector did not become ready within30seconds'}
  Start-Sleep -Milliseconds 200
 }
 $launch.status='measuring';$launch['browserStartedUtc']=(Get-Date).ToUniversalTime().ToString('o');$launch | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $output 'launch.json') -Encoding utf8
 Push-Location -LiteralPath $projectRoot
 try{& node tools/runPerformanceSmoke.mjs $config.browserConfig *> (Join-Path $output 'browser-host.log');$launch['browserExitCode']=$LASTEXITCODE}finally{Pop-Location}
 $launch.status='stopping-collector'
}catch{$launch.status='failed';$launch['error']=$_.Exception.ToString()}
finally{
 # This file only ends this owned finite capture;it does not interact with a Scene frame.
 [IO.File]::WriteAllText((Join-Path $output 'stop.signal'),(Get-Date).ToUniversalTime().ToString('o'))
 $launch['finishedUtc']=(Get-Date).ToUniversalTime().ToString('o');$launch | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $output 'launch.json') -Encoding utf8
}
