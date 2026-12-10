#pragma once

#include "CoreMinimal.h"
#include "GameFramework/Actor.h"
#include "NativeSharedProbe.generated.h"

class ACameraActor;
class AStaticMeshActor;
class FJsonObject;
class FJsonValue;
class UStaticMesh;
class UStaticMeshComponent;
class UMaterial;

/** Isolated export/readback gate. All file validation and mesh installation
 * happen before fixed-view capture; this is not a production frame scheduler.
 */
UCLASS()
class MAPZETANANITEBENCH_API ANativeSharedProbe : public AActor {
	GENERATED_BODY()
public:
	ANativeSharedProbe();
	virtual void Tick(float deltaSeconds) override;
protected:
	virtual void BeginPlay() override;
private:
	UPROPERTY()
	TArray<TObjectPtr<AStaticMeshActor>> _actors;
	UPROPERTY()
	TObjectPtr<ACameraActor> _camera;
	// Source material identity is shared; vertex-factory usage is a separate
	// creation variant. Both maps are loading-only and owned by this probe.
	UPROPERTY()
	TMap<FString, TObjectPtr<UMaterial>> _naniteMaterials;
	UPROPERTY()
	TMap<FString, TObjectPtr<UMaterial>> _ordinaryMaterials;
	TSharedPtr<FJsonObject> _config;
	TSharedPtr<FJsonObject> _manifest;
	TArray<TSharedPtr<FJsonValue>> _blocks;
	TArray<TSharedPtr<FJsonValue>> _meshRows;
	TArray<int32> _actorGeometry;
	TMap<FString, TSharedPtr<FJsonObject>> _blockDirectory;
	// Per imported mesh: sorted uint32 node/child/local-page/cluster records.
	// Retained only until the fixed-view gate verifies actual UE relocation.
	TArray<TArray<uint32>> _rootReferences;
	FString _directory;
	FString _packageDirectory;
	bool _import = false;
	bool _canonical = false;
	bool _chunked = false;
	uint32 _detailChunksRead = 0;
	uint64 _detailEncodedBytesRead = 0;
	bool _failed = false;
	int32 _exportIndex = 0;
	int32 _viewIndex = 0;
	enum class Stage { Prepare, Warm, Capture, Finished };
	Stage _stage = Stage::Prepare;
	double _stageStart = 0;
	uint64 _viewStartFrame = 0;
	bool _warmStarted = false;
	bool exportPlacement(UStaticMeshComponent& component, FJsonObject& row);
	bool exportMesh(UStaticMeshComponent& component, int32 index);
	bool importPackage();
	bool importMesh(const TSharedPtr<FJsonObject>& row);
	UMaterial* importMaterial(const TSharedPtr<FJsonObject>& row, bool nanite);
	void spawnPlacement(UStaticMesh* mesh, UMaterial* material, const TSharedPtr<FJsonObject>& row, int32 geometry);
	FString writeBlock(const FString& id, const void* bytes, int64 size, int32 stride = 4, bool indices = false);
	bool readBlock(const FString& id, TArray<uint8>& bytes);
	bool readChunkedBlock(const TSharedPtr<FJsonObject>& row, TArray<uint8>& bytes);
	void prepareCamera();
	void selectView();
	void fail(const FString& message);
	void complete();
};
