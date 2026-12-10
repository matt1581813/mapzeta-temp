#include "NaniteBenchmarkDriver.h"

#include "Components/StaticMeshComponent.h"
#include "Engine/StaticMeshActor.h"
#include "Engine/StaticMesh.h"
#include "Engine/World.h"
#include "EngineUtils.h"
#include "GameFramework/PlayerController.h"
#include "HAL/PlatformFileManager.h"
#include "HAL/PlatformMisc.h"
#include "HAL/PlatformTime.h"
#include "HAL/IConsoleManager.h"
#include "Misc/CommandLine.h"
#include "Misc/CoreDelegates.h"
#include "Misc/FileHelper.h"
#include "Misc/Parse.h"
#include "Misc/Paths.h"
#include "Materials/MaterialInterface.h"
#include "ProfilingDebugging/CsvProfiler.h"
#include "PrimitiveSceneProxy.h"

ANaniteBenchmarkDriver::ANaniteBenchmarkDriver()
{
	PrimaryActorTick.bCanEverTick = true;
}

void ANaniteBenchmarkDriver::BeginPlay()
{
	Super::BeginPlay();
	// Serialized test-map properties and launch arguments enter here, once.
	FParse::Value(FCommandLine::Get(), TEXT("NaniteRunDir="), RunDirectory);
	FParse::Value(FCommandLine::Get(), TEXT("NaniteWarmup="), WarmupSeconds);
	FParse::Value(FCommandLine::Get(), TEXT("NaniteSample="), SampleSeconds);
	CsvEnabled = !FParse::Param(FCommandLine::Get(), TEXT("NaniteLightTiming"));
	AdditionalViews = FParse::Param(FCommandLine::Get(), TEXT("NaniteAdditionalViews"));
	APlayerController* Controller = GetWorld()->GetFirstPlayerController();
	if (!Camera || !Controller || RunDirectory.IsEmpty() || WarmupSeconds <= 0.0 || SampleSeconds <= 0.0 || OrbitPeriodSeconds <= 0.0)
	{
		UE_LOG(LogTemp, Error, TEXT("Nanite benchmark map or launch settings are invalid."));
		Stage = EStage::Finished;
		FPlatformMisc::RequestExitWithStatus(false, 2, TEXT("NaniteBenchmarkInvalidInput"));
		return;
	}
	Controller->SetViewTarget(Camera);
	if (FParse::Param(FCommandLine::Get(), TEXT("NaniteHideGlass")))
	{
		// Diagnostic exclusion, never a complete-scene performance result.
		// ShowFlag.Translucency skips drawing but still prepares mesh commands;
		// hiding the components also excludes that upstream CPU work.
		int32 HiddenComponents = 0;
		// Imported geometry consists of StaticMeshActors with prepared material
		// slots. Camera/pawn helper components are outside this input contract.
		for (TActorIterator<AStaticMeshActor> Actor(GetWorld()); Actor; ++Actor)
		{
			UStaticMeshComponent* Component = Actor->GetStaticMeshComponent();
			if (Component->GetMaterial(0)->GetBlendMode() == BLEND_Translucent)
			{
				Component->SetHiddenInGame(true);
				++HiddenComponents;
			}
		}
		UE_LOG(LogTemp, Display, TEXT("NaniteBenchmark DIAGNOSTIC glass excluded: %d components"), HiddenComponents);
	}
	InitialCameraTransform = Camera->GetActorTransform();
	FPlatformFileManager::Get().GetPlatformFile().CreateDirectoryTree(*RunDirectory);
	FVector const Offset = Camera->GetActorLocation() - Focus;
	OrbitRadius = FMath::Sqrt(Offset.X * Offset.X + Offset.Y * Offset.Y);
	OrbitAngle = FMath::Atan2(Offset.Y, Offset.X);
	CameraHeight = Camera->GetActorLocation().Z;
	StageStart = FPlatformTime::Seconds();
	TickIntervals.Reserve(MaximumTickSamples);
	PreviousBeginFrame = StageStart;
	BeginFrameHandle = FCoreDelegates::OnBeginFrame.AddUObject(this, &ANaniteBenchmarkDriver::RecordBeginFrame);
	UE_LOG(LogTemp, Display, TEXT("NaniteBenchmark warmup started: %s"), *RunDirectory);
}

void ANaniteBenchmarkDriver::StartCapture(bool Moving, double Now)
{
	if (!Moving && FParse::Param(FCommandLine::Get(), TEXT("NaniteAuditRouting")))
	{
		SaveRoutingAudit();
		// Audit traversal/file work is completed before the measured boundary.
		Now = FPlatformTime::Seconds();
		PreviousBeginFrame = Now;
	}
	if (CsvEnabled)
	{
		FCsvProfiler::Get()->BeginCapture(-1, RunDirectory, Moving ? TEXT("moving.csv") : TEXT("static.csv"));
	}
	TickIntervals.Reset();
	Stage = Moving ? EStage::Motion : EStage::Static;
	StageStart = Now;
	UE_LOG(LogTemp, Display, TEXT("NaniteBenchmark capture started: %s"), Moving ? TEXT("moving") : TEXT("static"));
}

void ANaniteBenchmarkDriver::SaveRoutingAudit()
{
	FString Rows;
	int32 GlassCount = 0;
	int32 NaniteGlassCount = 0;
	for (TActorIterator<AStaticMeshActor> Actor(GetWorld()); Actor; ++Actor)
	{
		UStaticMeshComponent* Component = Actor->GetStaticMeshComponent();
		if (Component->GetMaterial(0)->GetBlendMode() != BLEND_Translucent)
		{
			continue;
		}
		FPrimitiveSceneProxy const* Proxy = Component->GetSceneProxy();
		bool const NaniteProxy = Proxy && Proxy->IsNaniteMesh();
		bool const ValidNaniteData = Component->GetStaticMesh()->HasValidNaniteData();
		if (GlassCount != 0)
		{
			Rows += TEXT(",");
		}
		Rows += FString::Printf(TEXT("{\"mesh\":\"%s\",\"material\":\"%s\",\"proxyExists\":%s,\"naniteProxy\":%s,\"validNaniteData\":%s}"),
			*Component->GetStaticMesh()->GetPathName(), *Component->GetMaterial(0)->GetPathName(),
			Proxy ? TEXT("true") : TEXT("false"), NaniteProxy ? TEXT("true") : TEXT("false"), ValidNaniteData ? TEXT("true") : TEXT("false"));
		++GlassCount;
		NaniteGlassCount += NaniteProxy ? 1 : 0;
	}
	int32 const AllowTranslucency = IConsoleManager::Get().FindConsoleVariable(TEXT("r.Nanite.AllowTranslucency"))->GetInt();
	FString const Report = FString::Printf(TEXT("{\"allowTranslucency\":%d,\"glassComponents\":%d,\"naniteGlassProxies\":%d,\"meshes\":[%s]}"), AllowTranslucency, GlassCount, NaniteGlassCount, *Rows);
	FFileHelper::SaveStringToFile(Report, *(RunDirectory / TEXT("routing-audit.json")));
	UE_LOG(LogTemp, Display, TEXT("NaniteBenchmark routing audit: allow=%d glass=%d naniteProxies=%d"), AllowTranslucency, GlassCount, NaniteGlassCount);
}

void ANaniteBenchmarkDriver::SaveTickSamples(TCHAR const* Name)
{
	// File formatting occurs after the measured window. The hot path writes
	// only one scalar into the buffer reserved during initialization.
	FString Lines(TEXT("frameIntervalMs\n"));
	Lines.Reserve(TickIntervals.Num() * 16 + 32);
	for (double const Interval : TickIntervals)
	{
		Lines += FString::Printf(TEXT("%.6f\n"), Interval);
	}
	FFileHelper::SaveStringToFile(Lines, *(RunDirectory / Name));
}

void ANaniteBenchmarkDriver::EndPlay(EEndPlayReason::Type Reason)
{
	FCoreDelegates::OnBeginFrame.Remove(BeginFrameHandle);
	Super::EndPlay(Reason);
}

void ANaniteBenchmarkDriver::RecordBeginFrame()
{
	double const Now = FPlatformTime::Seconds();
	if (Stage == EStage::Static || Stage == EStage::Motion)
	{
		// A bounded telemetry overflow is a failed measurement, never a dropped
		// sample or an unbounded allocation in the render workload.
		if (TickIntervals.Num() == MaximumTickSamples)
		{
			UE_LOG(LogTemp, Error, TEXT("NaniteBenchmark sample capacity exceeded."));
			Stage = EStage::Finished;
			FPlatformMisc::RequestExitWithStatus(false, 3, TEXT("NaniteBenchmarkOverflow"));
			return;
		}
		TickIntervals.Add((Now - PreviousBeginFrame) * 1000.0);
	}
	PreviousBeginFrame = Now;
}

void ANaniteBenchmarkDriver::Tick(float DeltaSeconds)
{
	Super::Tick(DeltaSeconds);
	double const Now = FPlatformTime::Seconds();
	if (Stage == EStage::WarmMotion || Stage == EStage::Motion)
	{
		double const Angle = OrbitAngle + (Now - MotionStart) * (2.0 * UE_PI / OrbitPeriodSeconds);
		FVector const Position(Focus.X + OrbitRadius * FMath::Cos(Angle), Focus.Y + OrbitRadius * FMath::Sin(Angle), CameraHeight);
		Camera->SetActorLocationAndRotation(Position, (Focus - Position).Rotation());
	}
	switch (Stage)
	{
	case EStage::WarmStatic:
		if (Now - StageStart >= WarmupSeconds) { StartCapture(false, Now); }
		break;
	case EStage::Static:
	case EStage::Motion:
		if (Now - StageStart >= SampleSeconds)
		{
			if (CsvEnabled) { CaptureCompletion = FCsvProfiler::Get()->EndCapture(); }
			Stage = Stage == EStage::Static ? EStage::FlushStatic : EStage::FlushMotion;
		}
		break;
	case EStage::FlushStatic:
		if (!CsvEnabled || CaptureCompletion.IsReady())
		{
			if (CsvEnabled) { StaticCsv = CaptureCompletion.Get(); }
			SaveTickSamples(TEXT("static-ticks.csv"));
			StageStart = MotionStart = Now;
			Stage = EStage::WarmMotion;
		}
		break;
	case EStage::WarmMotion:
		if (Now - StageStart >= WarmupSeconds) { StartCapture(true, Now); }
		break;
	case EStage::FlushMotion:
		if (!CsvEnabled || CaptureCompletion.IsReady())
		{
			if (CsvEnabled) { MotionCsv = CaptureCompletion.Get(); }
			SaveTickSamples(TEXT("moving-ticks.csv"));
			Camera->SetActorTransform(InitialCameraTransform);
			StageStart = Now;
			Stage = EStage::RestoreView;
		}
		break;
	case EStage::RestoreView:
		if (Now - StageStart >= 1.0)
		{
			TCHAR const* ViewName = ScreenshotViewIndex == 0 ? TEXT("view") : (ScreenshotViewIndex == 1 ? TEXT("side") : TEXT("back"));
			GetWorld()->GetFirstPlayerController()->ConsoleCommand(FString::Printf(TEXT("shot filename=%s/%s.png"), *RunDirectory, ViewName), true);
			StageStart = Now;
			Stage = EStage::Screenshot;
		}
		break;
	case EStage::Screenshot:
		// Screenshot/file work stays outside timing. The host additionally checks
		// PNG dimensions, CSV coverage and errors; this marker alone is not a pass.
		if (Now - StageStart >= 3.0)
		{
			if (AdditionalViews && ScreenshotViewIndex < 2)
			{
				// Side/back image work happens after both measured windows. The
				// original camera radius, height and focus are shared by both maps.
				++ScreenshotViewIndex;
				double const QuarterOrbitRadians = UE_PI / 2.0;
				double const Angle = OrbitAngle + ScreenshotViewIndex * QuarterOrbitRadians;
				FVector const Position(Focus.X + OrbitRadius * FMath::Cos(Angle), Focus.Y + OrbitRadius * FMath::Sin(Angle), CameraHeight);
				Camera->SetActorLocationAndRotation(Position, (Focus - Position).Rotation());
				StageStart = Now;
				Stage = EStage::RestoreView;
				break;
			}
			FString const Complete = FString::Printf(TEXT("{\"status\":\"capture-completed-not-accepted\",\"sampleSeconds\":%.3f,\"csvEnabled\":%s,\"screenshotViews\":%u}"), SampleSeconds, CsvEnabled ? TEXT("true") : TEXT("false"), static_cast<uint32>(ScreenshotViewIndex + 1));
			FFileHelper::SaveStringToFile(Complete, *(RunDirectory / TEXT("capture-complete.json")));
			Stage = EStage::Finished;
			FPlatformMisc::RequestExit(false, TEXT("NaniteBenchmarkCompleted"));
		}
		break;
	case EStage::Finished:
		break;
	}
}
