#pragma once

#include "CoreMinimal.h"
#include "Async/Future.h"
#include "Camera/CameraActor.h"
#include "GameFramework/Actor.h"
#include "NaniteBenchmarkDriver.generated.h"

/** Test-only native game driver: real-time windows, actual camera motion and CSV capture.
 * It does not alter the renderer, LOD, resolution, frame pacing or GPU submission.
 */
UCLASS()
class MAPZETANANITEBENCH_API ANaniteBenchmarkDriver : public AActor
{
	GENERATED_BODY()

public:
	ANaniteBenchmarkDriver();
	virtual void Tick(float DeltaSeconds) override;

	UPROPERTY(EditAnywhere, BlueprintReadWrite, Category="Benchmark")
	TObjectPtr<ACameraActor> Camera;
	UPROPERTY(EditAnywhere, BlueprintReadWrite, Category="Benchmark")
	FString RunDirectory;
	/** Real seconds outside both measured windows; never fixed simulation delta. */
	UPROPERTY(EditAnywhere, BlueprintReadWrite, Category="Benchmark")
	double WarmupSeconds = 10.0;
	UPROPERTY(EditAnywhere, BlueprintReadWrite, Category="Benchmark")
	double SampleSeconds = 30.0;
	UPROPERTY(EditAnywhere, BlueprintReadWrite, Category="Benchmark")
	FVector Focus = FVector(0.0, 0.0, 17800.0);
	UPROPERTY(EditAnywhere, BlueprintReadWrite, Category="Benchmark")
	double OrbitPeriodSeconds = 60.0;

protected:
	virtual void BeginPlay() override;
	virtual void EndPlay(EEndPlayReason::Type Reason) override;

private:
	enum class EStage { WarmStatic, Static, FlushStatic, WarmMotion, Motion, FlushMotion, RestoreView, Screenshot, Finished };
	EStage Stage = EStage::WarmStatic;
	double StageStart = 0.0;
	double MotionStart = 0.0;
	double OrbitRadius = 0.0;
	double OrbitAngle = 0.0;
	double CameraHeight = 0.0;
	FTransform InitialCameraTransform;
	TSharedFuture<FString> CaptureCompletion;
	FString StaticCsv;
	FString MotionCsv;
	bool CsvEnabled = true;
	bool AdditionalViews = false;
	uint8 ScreenshotViewIndex = 0;
	TArray<double> TickIntervals;
	double PreviousBeginFrame = 0.0;
	FDelegateHandle BeginFrameHandle;
	static constexpr int32 MaximumTickSamples = 250000;
	void StartCapture(bool Moving, double Now);
	void SaveTickSamples(TCHAR const* Name);
	void RecordBeginFrame();
	/** One-shot audit before timing, proving experimental meshes did not fall back. */
	void SaveRoutingAudit();
};
