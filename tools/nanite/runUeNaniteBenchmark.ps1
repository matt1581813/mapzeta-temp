param([Parameter(Mandatory=$true)][string]$Configuration,[switch]$CorrectnessFixture)
$ErrorActionPreference='Stop'
$config=Get-Content -LiteralPath $Configuration -Raw | ConvertFrom-Json
$engineExecutable=if($null -eq $config.engineExecutable){'D:/UE_5.8/Engine/Binaries/Win64/UnrealEditor.exe'}else{$config.engineExecutable}
$engineBinary=Get-Item -LiteralPath $engineExecutable
$engineBuild=Get-Content -LiteralPath (Join-Path $engineBinary.Directory.Parent.Parent.FullName 'Build/Build.version') -Raw | ConvertFrom-Json
$prepared=Get-Content -LiteralPath $config.preparationReport -Raw | ConvertFrom-Json
$expectedPreparation=if($CorrectnessFixture){'prepared-awaiting-native-render-validation'}else{'prepared-not-visually-accepted'}
if ($prepared.status -ne $expectedPreparation) { throw 'The native scene preparation has not completed.' }
if (Get-Process UnrealEditor -ErrorAction SilentlyContinue) { throw 'Another UE process is active; do not overlap measurements.' }
$display=node --max-old-space-size=2048 --input-type=module -e 'import {readPrimaryDisplayMode} from "./tools/performance/readPrimaryDisplayMode.mjs"; console.log(JSON.stringify(await readPrimaryDisplayMode()));' | ConvertFrom-Json
if ($display.physicalWidth -ne $config.width -or $display.physicalHeight -ne $config.height) { throw 'The physical display changed; prepare matching camera/viewport settings first.' }
$entryGpu=[double]((& 'C:/Windows/System32/nvidia-smi.exe' --query-gpu=utilization.gpu --format=csv,noheader,nounits).Trim())
if ($entryGpu -ge 60) { throw 'Whole-card GPU is busy before measurement.' }
$capture=[IO.Path]::GetFullPath($config.captureDirectory)
if (Test-Path -LiteralPath $capture) { throw 'Use a new capture directory; never overwrite a prior run.' }
New-Item -ItemType Directory -Path $capture | Out-Null
$scope=if($CorrectnessFixture){'Native transparent correctness fixture; short driver intervals are not performance acceptance'}else{'Development offscreen model-only real game frames, not final HDR/TAA or physical scanout acceptance'}
$environment=[ordered]@{startedUtc=[DateTime]::UtcNow.ToString('o'); display=$display; entryWholeGpuPercent=$entryGpu; logicalProcessors=[Environment]::ProcessorCount; telemetryLocalUtcOffsetMinutes=[DateTimeOffset]::Now.Offset.TotalMinutes; scope=$scope; engineExecutable=$engineBinary.FullName;engineExecutableSha256=(Get-FileHash -LiteralPath $engineBinary.FullName -Algorithm SHA256).Hash;engineBuild=$engineBuild;configuration=$config}
$environment | ConvertTo-Json -Depth 7 | Set-Content -LiteralPath "$capture/environment.json" -Encoding utf8
$commands=@(
    'r.VSync 0','t.MaxFPS 0','t.IdleWhenNotForeground 0','Slate.bAllowThrottling 0',
    'r.Nanite 1','r.Nanite.MaxPixelsPerEdge 1','r.Nanite.Culling.HZB 1',
    'r.Nanite.ViewMeshLODBias.Enable 0','r.Nanite.ViewMeshLODBias.Offset 0',
    'r.Nanite.Streaming.QualityScale.MinQuality 1','r.Nanite.Streaming.StreamingPoolSize 512',
    'r.Nanite.PrimaryRaster.PixelsPerEdgeScaling 100','r.Nanite.PrimaryRaster.TimeBudgetMs -1',
    'r.ScreenPercentage 100','r.SecondaryScreenPercentage.GameViewport 100','r.DynamicRes.OperationMode 0',
    'r.AntiAliasingMethod 0','r.ShadowQuality 0','r.Shadow.Virtual.Enable 0',
    'ShowFlag.Lighting 0','ShowFlag.Tonemapper 0','ShowFlag.EyeAdaptation 0','r.UsePreExposure 0',
    'r.MotionBlurQuality 0','r.DepthOfFieldQuality 0','r.AmbientOcclusionLevels 0','r.SSR.Quality 0',
    'r.EyeAdaptationQuality 0','r.BloomQuality 0','r.LensFlareQuality 0','r.LightShaftQuality 0',
    'r.GPUCsvStatsEnabled 1','csv.CompressionMode 0'
)
if ($config.diagnostic -eq 'disable-translucency') { $commands += 'ShowFlag.Translucency 0' }
if ($config.diagnostic -eq 'light-timing') { $commands += 'r.GPUCsvStatsEnabled 0' }
if ($config.disableUnlitRichView) {
    # Explicit Unlit materials already define model-only shading. UE's rich
    # debug view otherwise routes ordinary static meshes through dynamic gather.
    $commands += 'ShowFlag.UnlitRichView 0'
}
if($null -ne $config.oitMethod){
    # Keep one ExecCmds argument; effective values are logged before timing.
    $commands += @('r.Nanite.AllowTranslucentMaterials','r.OIT.Method','r.AVBOIT.Support','r.AVBOIT.Nanite','r.AVBOIT.NonNanite','r.AVBOIT.PixelSize','r.AVBOIT.PhysicalSlices','r.AVBOIT.VirtualSlices','r.AVBOIT.Adaptive','r.AVBOIT.RGB','r.AVBOIT.MaxDistance','r.AVBOIT.NaniteSWExtinction')
}
$arguments=@($config.project,$config.map,'-game','-unattended','-nop4','-nosplash','-nosound','-RenderOffscreen','-windowed',"-ResX=$($config.width)","-ResY=$($config.height)",'-ForceRes','-NoVSync',"-NaniteRunDir=$capture","-NaniteWarmup=$($config.warmupSeconds)","-NaniteSample=$($config.sampleSeconds)","-ExecCmds=`"$($commands -join ',')`"","-abslog=$capture/engine.log")
if ($config.diagnostic -eq 'light-timing') { $arguments += '-NaniteLightTiming' }
if ($config.hideGlassComponents) { $arguments += '-NaniteHideGlass' }
if ($config.additionalViews) { $arguments += '-NaniteAdditionalViews' }
if ($config.naniteTranslucencyExperiment) {
    # This read-only variable is cached during engine startup. ExecCmds is too
    # late; the override is process-local and leaves the project ini unchanged.
    # 5.9 separately rejects translucent material audits unless this runtime
    # switch is enabled before the component proxy is constructed.
    $arguments += @('-ini:Engine:[SystemSettings]:r.Nanite.AllowTranslucency=1,[SystemSettings]:r.Nanite.AllowTranslucentMaterials=1','-NaniteAuditRouting')
}
if($null -ne $config.oitMethod){
    if($config.oitMethod -notin @(0,1)){throw 'This frozen comparison supports only conventional translucency (0) and AVBOIT (1).'}
    # On this 32-thread benchmark host, reserve all but two shader workers.
    # The threshold prevents UE's percentage rule from overriding that budget.
    $unusedShaderThreads=[Environment]::ProcessorCount-2
    $arguments += "-ini:Engine:[DevOptions.Shaders]:NumUnusedShaderCompilingThreads=$unusedShaderThreads,[DevOptions.Shaders]:NumUnusedShaderCompilingThreadsDuringGame=$unusedShaderThreads,[DevOptions.Shaders]:ShaderCompilerCoreCountThreshold=2147483647"
    # Method and non-Nanite relevance affect proxy construction; admit both geometry
    # paths before loading the map, not through late ExecCmds or a timed transition.
    $arguments += '-ini:Engine:[SystemSettings]:r.AVBOIT.Support=1,[SystemSettings]:r.AVBOIT.Nanite=1,[SystemSettings]:r.AVBOIT.NonNanite=1,[SystemSettings]:r.OIT.Method='+$config.oitMethod+',[SystemSettings]:r.OIT.SortedTriangles=1,[SystemSettings]:r.AVBOIT.PixelSize=8,[SystemSettings]:r.AVBOIT.PhysicalSlices=128,[SystemSettings]:r.AVBOIT.VirtualSlices=2048,[SystemSettings]:r.AVBOIT.Adaptive=1,[SystemSettings]:r.AVBOIT.RGB=1,[SystemSettings]:r.AVBOIT.MaxDistance=20000,[SystemSettings]:r.AVBOIT.NaniteSWExtinction=2'
}
if ($config.gpuRoutingTrace) {
    $arguments += @('-trace=gpu,frame', "-tracefile=$capture/gpu-routing.utrace")
}
if ($config.cpuTrace) {
    # Diagnostic timing is intrusive. Keep it separate from throughput captures.
    $arguments += @('-trace=cpu,frame,bookmark,task,contextswitch', "-tracefile=$capture/cpu.utrace")
}
$telemetry=Start-Process -FilePath 'C:/Windows/System32/nvidia-smi.exe' -ArgumentList @('--query-gpu=timestamp,utilization.gpu,utilization.memory,memory.used,memory.total,power.draw,temperature.gpu,clocks.sm,clocks.mem','--format=csv,noheader,nounits','--loop=1') -WindowStyle Hidden -PassThru -RedirectStandardOutput "$capture/gpu.csv" -RedirectStandardError "$capture/gpu-stderr.log"
try {
    & "$PSScriptRoot/runBoundedNaniteProcess.ps1" -Executable $engineExecutable -ProcessArguments $arguments -OutputDirectory $config.runDirectory -MaximumSeconds 300 -MaximumWorkingSetGiB 12 -MinimumFreeAtStartGiB 16 -MinimumFreeMemoryGiB 8
} finally {
    if (-not $telemetry.HasExited) { Stop-Process -InputObject $telemetry -Force }
}
if (-not (Test-Path -LiteralPath "$capture/capture-complete.json")) { throw 'Native timing driver did not complete both windows.' }
Write-Output "Saved actual native windows: $capture"
