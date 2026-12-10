#include "NativeSharedProbe.h"

#include "Camera/CameraActor.h"
#include "Camera/CameraComponent.h"
#include "Components/StaticMeshComponent.h"
#include "Dom/JsonObject.h"
#include "Engine/StaticMesh.h"
#include "Engine/StaticMeshActor.h"
#include "Engine/World.h"
#include "EngineUtils.h"
#include "GameFramework/PlayerController.h"
#include "HAL/FileManager.h"
#include "HAL/PlatformFileManager.h"
#include "HAL/PlatformMisc.h"
#include "HAL/PlatformTime.h"
#include "Materials/Material.h"
#include "Materials/MaterialExpressionConstant.h"
#include "Materials/MaterialExpressionConstant3Vector.h"
#include "Misc/CommandLine.h"
#include "Misc/Crc.h"
#include "Misc/FileHelper.h"
#include "Misc/Parse.h"
#include "Misc/Paths.h"
#include "PrimitiveSceneProxy.h"
#include "Rendering/NaniteResources.h"
#include "Rendering/NaniteStreamingManager.h"
#include "Serialization/JsonSerializer.h"
#include "Serialization/JsonWriter.h"
#include "ShaderCompiler.h"
#include "StaticMeshResources.h"
#include "meshoptimizer.h"

namespace {
TArray<TSharedPtr<FJsonValue>> vectorJson(FVector const& v) {
	return {MakeShared<FJsonValueNumber>(v.X), MakeShared<FJsonValueNumber>(v.Y), MakeShared<FJsonValueNumber>(v.Z)};
}
FVector readVector(TSharedPtr<FJsonObject> const& row, TCHAR const* key) {
	auto const& a = row->GetArrayField(key);
	return FVector(a[0]->AsNumber(), a[1]->AsNumber(), a[2]->AsNumber());
}
bool saveJson(TSharedPtr<FJsonObject> const& value, FString const& filename) {
	FString text;
	auto writer = TJsonWriterFactory<>::Create(&text);
	return FJsonSerializer::Serialize(value.ToSharedRef(), writer) && FFileHelper::SaveStringToFile(text, *filename);
}
bool loadJson(FString const& filename, TSharedPtr<FJsonObject>& value) {
	FString text;
	return FFileHelper::LoadFileToString(text, *filename) && FJsonSerializer::Deserialize(TJsonReaderFactory<>::Create(text), value);
}
}

ANativeSharedProbe::ANativeSharedProbe() {
	PrimaryActorTick.bCanEverTick = true;
}

void ANativeSharedProbe::fail(FString const& message) {
	_failed = true;
	_stage = Stage::Finished;
	UE_LOG(LogTemp, Error, TEXT("NativeSharedProbe: %s"), *message);
	FPlatformMisc::RequestExitWithStatus(false, 5, TEXT("NativeSharedProbeFailure"));
}

void ANativeSharedProbe::BeginPlay() {
	Super::BeginPlay();
	FString configPath;
	FString mode;
	FParse::Value(FCommandLine::Get(), TEXT("InteropConfig="), configPath);
	FParse::Value(FCommandLine::Get(), TEXT("InteropMode="), mode);
	if (!loadJson(configPath, _config) || (mode != TEXT("export") && mode != TEXT("import"))) {
		fail(TEXT("Invalid probe configuration or mode"));
		return;
	}
	_import = mode == TEXT("import");
	_directory = _config->GetStringField(_import ? TEXT("candidateCapture") : TEXT("sourceCapture"));
	_packageDirectory = _config->GetStringField(_import ? TEXT("encodedDirectory") : TEXT("rawDirectory"));
	IFileManager::Get().MakeDirectory(*_directory, true);
	IFileManager::Get().MakeDirectory(*_packageDirectory, true);
	_camera = GetWorld()->SpawnActor<ACameraActor>();
	_camera->GetCameraComponent()->SetFieldOfView(60.0f);
	GetWorld()->GetFirstPlayerController()->SetViewTarget(_camera);
	if (_import) {
		if (!importPackage()) { return; }
		GShaderCompilingManager->FinishAllCompilation();
		selectView();
		_stageStart = FPlatformTime::Seconds();
		_stage = Stage::Warm;
	} else {
		TSet<FString> selected;
		TSet<FString> found;
		for (auto const& item : _config->GetArrayField(TEXT("sourceMeshes"))) { selected.Add(item->AsString()); }
		for (TActorIterator<AStaticMeshActor> actor(GetWorld()); actor; ++actor) {
			const UStaticMesh* mesh = actor->GetStaticMeshComponent()->GetStaticMesh();
			const FString path = mesh ? mesh->GetPathName() : FString();
			if (mesh && selected.Contains(path)) {
				found.Add(path);
				_actors.Add(*actor);
			} else {
				actor->SetActorHiddenInGame(true);
			}
		}
		if (found.IsEmpty() || found.Num() != selected.Num()) { fail(TEXT("Selected source geometry coverage differs")); return; }
		_actors.Sort([](const AStaticMeshActor& left, const AStaticMeshActor& right) {
			const FString leftMesh = left.GetStaticMeshComponent()->GetStaticMesh()->GetPathName();
			const FString rightMesh = right.GetStaticMeshComponent()->GetStaticMesh()->GetPathName();
			return leftMesh == rightMesh ? left.GetPathName() < right.GetPathName() : leftMesh < rightMesh;
		});
		_manifest = MakeShared<FJsonObject>();
		_manifest->SetNumberField(TEXT("prototypeVersion"), 1);
		_manifest->SetStringField(TEXT("engineCommit"), TEXT("726c6b8ecaf688541ecab4dac2c4829a86afec84"));
		_manifest->SetStringField(TEXT("scope"), TEXT("UE5.9 native-block interoperability reference, not final Web format"));
	}
}

FString ANativeSharedProbe::writeBlock(FString const& id, void const* bytes, int64 size, int32 stride, bool indices) {
	if (size == 0) { return FString(); }
	FString const filename = id + TEXT(".bin");
	if (size > 32 * 1024 * 1024 || !FFileHelper::SaveArrayToFile(TArrayView<uint8 const>(static_cast<uint8 const*>(bytes), size), *(_packageDirectory / filename))) {
		fail(TEXT("Cannot write bounded geometry block: ") + id);
		return FString();
	}
	auto row = MakeShared<FJsonObject>();
	row->SetStringField(TEXT("id"), id);
	row->SetStringField(TEXT("file"), filename);
	row->SetStringField(TEXT("mode"), indices ? TEXT("indexSequence") : TEXT("vertex"));
	row->SetNumberField(TEXT("stride"), stride);
	row->SetNumberField(TEXT("byteLength"), static_cast<double>(size));
	row->SetNumberField(TEXT("crc32"), FCrc::MemCrc32(bytes, size));
	_blocks.Add(MakeShared<FJsonValueObject>(row));
	return id;
}

bool ANativeSharedProbe::exportPlacement(UStaticMeshComponent& component, FJsonObject& row) {
	const UMaterialInterface* sourceMaterial = component.GetMaterial(0);
	const UMaterial* material = sourceMaterial ? sourceMaterial->GetMaterial() : nullptr;
	const UMaterialEditorOnlyData* inputs = material ? material->GetEditorOnlyData() : nullptr;
	const auto* color = inputs ? Cast<UMaterialExpressionConstant3Vector>(inputs->EmissiveColor.Expression) : nullptr;
	const auto* alpha = inputs ? Cast<UMaterialExpressionConstant>(inputs->Opacity.Expression) : nullptr;
	if (!color || (material->GetBlendMode() == BLEND_Translucent && !alpha)) {
		fail(TEXT("Sample material is outside the audited constant-Unlit contract"));
		return false;
	}
	if (material->GetBlendMode() == BLEND_Masked) {
		const auto& input = inputs->OpacityMask;
		const auto* mask = Cast<UMaterialExpressionConstant>(input.Expression);
		// The default unconnected opacity mask is 1. A varying mask cannot be exported as opaque Web geometry.
		const bool constant = input.UseConstant || !input.Expression || mask != nullptr;
		const float maskValue = input.UseConstant ? input.Constant : (mask ? mask->R : 1.0f);
		if (!constant || !(maskValue >= material->GetOpacityMaskClipValue())) {
			fail(TEXT("Sample opacity mask is outside the audited constant-pass contract"));
			return false;
		}
		row.SetBoolField(TEXT("maskConstantPass"), true);
	}
	const FTransform transform = component.GetComponentTransform();
	const FQuat rotation = transform.GetRotation();
	row.SetStringField(TEXT("sourceComponent"), component.GetOwner()->GetPathName());
	row.SetStringField(TEXT("sourceMaterial"), sourceMaterial->GetPathName());
	row.SetArrayField(TEXT("translation"), vectorJson(transform.GetTranslation()));
	row.SetArrayField(TEXT("scale"), vectorJson(transform.GetScale3D()));
	row.SetArrayField(TEXT("rotation"), {
		MakeShared<FJsonValueNumber>(rotation.X), MakeShared<FJsonValueNumber>(rotation.Y),
		MakeShared<FJsonValueNumber>(rotation.Z), MakeShared<FJsonValueNumber>(rotation.W)
	});
	row.SetArrayField(TEXT("color"), vectorJson(FVector(color->Constant.R, color->Constant.G, color->Constant.B)));
	row.SetNumberField(TEXT("alpha"), alpha ? alpha->R : 1.0);
	row.SetNumberField(TEXT("blendMode"), material->GetBlendMode());
	row.SetBoolField(TEXT("twoSided"), material->IsTwoSided());
	return true;
}

bool ANativeSharedProbe::exportMesh(UStaticMeshComponent& component, int32 index) {
	UStaticMesh* mesh = component.GetStaticMesh();
	FStaticMeshRenderData* data = mesh->GetRenderData();
	FStaticMeshLODResources const& lod = data->LODResources[0];
	auto const& vb = lod.VertexBuffers;
	if (vb.ColorVertexBuffer.GetNumVertices()!=0) { fail(TEXT("Sample unexpectedly contains vertex colors")); return false; }
	if (!vb.PositionVertexBuffer.GetVertexData() || !vb.StaticMeshVertexBuffer.GetTangentData() || !vb.StaticMeshVertexBuffer.GetTexCoordData()) {
		fail(TEXT("Source CPU vertex data was discarded; this export must not substitute geometry"));
		return false;
	}
	auto row = MakeShared<FJsonObject>();
	FString const prefix = FString::Printf(TEXT("mesh%d"), index);
	row->SetStringField(TEXT("sourceMesh"), mesh->GetPathName());
	if (!exportPlacement(component, *row)) { return false; }
	row->SetNumberField(TEXT("vertexCount"), vb.PositionVertexBuffer.GetNumVertices());
	row->SetNumberField(TEXT("uvChannels"), vb.StaticMeshVertexBuffer.GetNumTexCoords());
	row->SetBoolField(TEXT("fullPrecisionUvs"), vb.StaticMeshVertexBuffer.GetUseFullPrecisionUVs());
	row->SetBoolField(TEXT("highPrecisionTangents"), vb.StaticMeshVertexBuffer.GetUseHighPrecisionTangentBasis());
	uint32 const count = vb.PositionVertexBuffer.GetNumVertices();
	row->SetStringField(TEXT("positions"), writeBlock(prefix+TEXT(".positions"),vb.PositionVertexBuffer.GetVertexData(),count*12,12));
	row->SetStringField(TEXT("tangents"), writeBlock(prefix+TEXT(".tangents"),vb.StaticMeshVertexBuffer.GetTangentData(),count*(vb.StaticMeshVertexBuffer.GetUseHighPrecisionTangentBasis()?16:8),vb.StaticMeshVertexBuffer.GetUseHighPrecisionTangentBasis()?16:8));
	uint32 const uvStride = vb.StaticMeshVertexBuffer.GetNumTexCoords()*(vb.StaticMeshVertexBuffer.GetUseFullPrecisionUVs()?8:4);
	row->SetStringField(TEXT("uvs"), writeBlock(prefix+TEXT(".uvs"),vb.StaticMeshVertexBuffer.GetTexCoordData(),count*uvStride,uvStride));
	TArray<uint32> indices;
	lod.IndexBuffer.GetCopy(indices);
	row->SetStringField(TEXT("indices"), writeBlock(prefix+TEXT(".indices"),indices.GetData(),indices.Num()*4,4,true));
	TArray<TSharedPtr<FJsonValue>> sections;
	for (auto const& section : lod.Sections) {
		auto s = MakeShared<FJsonObject>();
		s->SetNumberField(TEXT("material"),section.MaterialIndex);
		s->SetNumberField(TEXT("firstIndex"),section.FirstIndex);
		s->SetNumberField(TEXT("triangles"),section.NumTriangles);
		s->SetNumberField(TEXT("minVertex"),section.MinVertexIndex);
		s->SetNumberField(TEXT("maxVertex"),section.MaxVertexIndex);
		sections.Add(MakeShared<FJsonValueObject>(s));
	}
	row->SetArrayField(TEXT("sections"),sections);
	row->SetArrayField(TEXT("boundsOrigin"),vectorJson(FVector(data->Bounds.Origin)));
	row->SetArrayField(TEXT("boundsExtent"),vectorJson(FVector(data->Bounds.BoxExtent)));
	row->SetNumberField(TEXT("boundsRadius"),data->Bounds.SphereRadius);
	bool const nanite = mesh->HasValidNaniteData();
	row->SetBoolField(TEXT("nanite"),nanite);
	if (nanite) {
		Nanite::FResources& n = *data->NaniteResourcesPtr;
		row->SetStringField(TEXT("root"),writeBlock(prefix+TEXT(".root"),n.RootData.GetData(),n.RootData.Num()));
		uint8 const* stream = static_cast<uint8 const*>(n.StreamablePages.LockReadOnly());
		row->SetStringField(TEXT("stream"),writeBlock(prefix+TEXT(".stream"),stream,n.StreamablePages.GetBulkDataSize()));
		n.StreamablePages.Unlock();
#define WRITE_NATIVE_ARRAY(Field) row->SetStringField(TEXT(#Field),writeBlock(prefix+TEXT("." #Field),n.Field.GetData(),n.Field.Num()*sizeof(n.Field[0])))
		WRITE_NATIVE_ARRAY(HierarchyNodes);
		WRITE_NATIVE_ARRAY(HierarchyRootOffsets);
		WRITE_NATIVE_ARRAY(PageStreamingStates);
		WRITE_NATIVE_ARRAY(PageDependencies);
		WRITE_NATIVE_ARRAY(AssemblyTransforms);
		WRITE_NATIVE_ARRAY(AssemblyBoneAttachmentData);
		WRITE_NATIVE_ARRAY(BoneIndices);
		WRITE_NATIVE_ARRAY(PageRangeLookup);
#undef WRITE_NATIVE_ARRAY
		row->SetNumberField(TEXT("numRootPages"),n.NumRootPages);
		row->SetNumberField(TEXT("positionPrecision"),n.PositionPrecision);
		row->SetNumberField(TEXT("normalPrecision"),n.NormalPrecision);
		row->SetNumberField(TEXT("tangentPrecision"),n.TangentPrecision);
		row->SetNumberField(TEXT("inputTriangles"),n.NumInputTriangles);
		row->SetNumberField(TEXT("inputVertices"),n.NumInputVertices);
		row->SetNumberField(TEXT("inputCurves"),n.NumInputCurves);
		row->SetStringField(TEXT("voxelMaterialsMask"),FString::Printf(TEXT("%llu"),n.VoxelMaterialsMask));
		row->SetNumberField(TEXT("clusters"),n.NumClusters);
		row->SetNumberField(TEXT("resourceFlags"),n.ResourceFlags & ~NANITE_RESOURCE_FLAG_STREAMING_DATA_IN_DDC);
		row->SetArrayField(TEXT("naniteBoundsOrigin"),vectorJson(FVector(n.MeshBounds.Origin)));
		row->SetArrayField(TEXT("naniteBoundsExtent"),vectorJson(FVector(n.MeshBounds.BoxExtent)));
		row->SetNumberField(TEXT("naniteBoundsRadius"),n.MeshBounds.SphereRadius);
	}
	_meshRows.Add(MakeShared<FJsonValueObject>(row));
	return !_failed;
}

bool ANativeSharedProbe::readBlock(FString const& id, TArray<uint8>& bytes) {
	if (id.IsEmpty()) { bytes.Reset(); return true; }
	auto const* entry = _blockDirectory.Find(id);
	if (!entry) { fail(TEXT("Missing required geometry block: ")+id); return false; }
	auto const& row = *entry;
	FString const file = row->GetStringField(TEXT("file"));
	int64 const size = row->GetIntegerField(TEXT("byteLength"));
	int64 const paddedSize = row->GetIntegerField(TEXT("paddedByteLength"));
	int32 const stride = row->GetIntegerField(TEXT("stride"));
	FString const mode = row->GetStringField(TEXT("mode"));
	// A package is an external input. Validate allocation and decoder contracts
	// here, once, before trusting the native codec or touching render resources.
	if (FPaths::GetCleanFilename(file)!=file || size<=0 || size>32*1024*1024 || paddedSize<size || paddedSize>32*1024*1024 || stride<4 || stride>256 || stride%4!=0 || paddedSize%stride!=0) {
		fail(TEXT("Invalid bounded block descriptor")); return false;
	}
	if (mode==TEXT("chunks")) { return readChunkedBlock(row,bytes); }
	TArray<uint8> encoded;
	int64 const storedSize=IFileManager::Get().FileSize(*(_packageDirectory/file));
	if (storedSize<=0 || storedSize>32*1024*1024 || !FFileHelper::LoadFileToArray(encoded,*(_packageDirectory/file))) { fail(TEXT("Cannot read bounded encoded block")); return false; }
	bytes.SetNumUninitialized(paddedSize);
	int result = -1;
	if (mode==TEXT("vertex")) { result=meshopt_decodeVertexBuffer(bytes.GetData(),paddedSize/stride,stride,encoded.GetData(),encoded.Num()); }
	else if (mode==TEXT("indexSequence") && stride==4) { result=meshopt_decodeIndexSequence(bytes.GetData(),paddedSize/stride,stride,encoded.GetData(),encoded.Num()); }
	if (result!=0 || FCrc::MemCrc32(bytes.GetData(),size)!=static_cast<uint32>(row->GetNumberField(TEXT("crc32")))) { fail(TEXT("Meshopt decode/CRC mismatch: ")+id); return false; }
	bytes.SetNum(size,EAllowShrinking::No);
	return true;
}

bool ANativeSharedProbe::readChunkedBlock(TSharedPtr<FJsonObject> const& row, TArray<uint8>& bytes) {
	// readBlock already admitted this logical block's path and allocation bound.
	// Each new disk range is admitted here before seeking or decoding; only a
	// single chunk's scratch buffers are retained while reconstructing a stream.
	FString const filename=_packageDirectory/row->GetStringField(TEXT("file"));
	TUniquePtr<IFileHandle> file(FPlatformFileManager::Get().GetPlatformFile().OpenRead(*filename));
	if (!file) { fail(TEXT("Cannot open detail range container")); return false; }
	int64 const fileSize=file->Size();
	int64 const size=row->GetIntegerField(TEXT("byteLength"));
	bytes.SetNumUninitialized(size);
	TArray<uint8> encoded,decoded;
	int64 cursor=0;
	for (auto const& value : row->GetArrayField(TEXT("segments"))) {
		auto chunk=value->AsObject();
		int64 const offset=static_cast<int64>(chunk->GetNumberField(TEXT("storedByteOffset")));
		int64 const stored=chunk->GetIntegerField(TEXT("storedByteLength"));
		int64 const length=chunk->GetIntegerField(TEXT("byteLength"));
		int64 const padded=chunk->GetIntegerField(TEXT("paddedByteLength"));
		if (chunk->GetIntegerField(TEXT("byteOffset"))!=cursor || length<=0 || length>size-cursor || padded!=(length+3)/4*4 || padded>32*1024*1024 || stored<=0 || stored>32*1024*1024 || offset<0 || offset>fileSize-stored) { fail(TEXT("Invalid detail range or stream partition")); return false; }
		encoded.SetNumUninitialized(stored,EAllowShrinking::No);
		decoded.SetNumUninitialized(padded,EAllowShrinking::No);
		if (!file->Seek(offset) || !file->Read(encoded.GetData(),stored)) { fail(TEXT("Detail range read failed")); return false; }
		if (meshopt_decodeVertexBuffer(decoded.GetData(),padded/4,4,encoded.GetData(),stored)!=0 || FCrc::MemCrc32(decoded.GetData(),length)!=static_cast<uint32>(chunk->GetNumberField(TEXT("crc32")))) { fail(TEXT("Detail range decode/CRC mismatch")); return false; }
		FMemory::Memcpy(bytes.GetData()+cursor,decoded.GetData(),length);
		cursor+=length;
		++_detailChunksRead;
		_detailEncodedBytesRead+=stored;
	}
	if (cursor!=size || FCrc::MemCrc32(bytes.GetData(),size)!=static_cast<uint32>(row->GetNumberField(TEXT("crc32")))) { fail(TEXT("Reconstructed detail stream differs")); return false; }
	return true;
}

bool ANativeSharedProbe::importMesh(TSharedPtr<FJsonObject> const& row) {
	if (FindObject<UStaticMesh>(nullptr,*row->GetStringField(TEXT("sourceMesh")))) { fail(TEXT("Candidate source geometry was already loaded")); return false; }
	TArray<uint8> positions,tangents,uvs,indexBytes;
	TArray<uint32> rootReferences;
	if (!readBlock(row->GetStringField(TEXT("positions")),positions) || !readBlock(row->GetStringField(TEXT("tangents")),tangents) || !readBlock(row->GetStringField(TEXT("uvs")),uvs) || !readBlock(row->GetStringField(TEXT("indices")),indexBytes)) { return false; }
	int32 const count=row->GetIntegerField(TEXT("vertexCount"));
	int32 const uvCount=row->GetIntegerField(TEXT("uvChannels"));
	bool const fullUvs=row->GetBoolField(TEXT("fullPrecisionUvs"));
	bool const highTangents=row->GetBoolField(TEXT("highPrecisionTangents"));
	if (count<=0 || uvCount<1 || uvCount>8 || positions.Num()!=count*12 || tangents.Num()!=count*(highTangents?16:8) || uvs.Num()!=count*uvCount*(fullUvs?8:4) || indexBytes.Num()%12!=0) { fail(TEXT("Vertex/index layouts disagree with decoded buffers")); return false; }
	auto mesh=NewObject<UStaticMesh>(GetTransientPackage(),NAME_None,RF_Transient);
	mesh->NeverStream=true;
	auto data=MakeUnique<FStaticMeshRenderData>();
	data->AllocateLODResources(1);
	data->NumInlinedLODs=1;
	data->bReadyForStreaming=true;
	data->Bounds=FBoxSphereBounds(readVector(row,TEXT("boundsOrigin")),readVector(row,TEXT("boundsExtent")),row->GetNumberField(TEXT("boundsRadius")));
	auto& lod=data->LODResources[0];
	lod.bBuffersInlined=true;
	lod.SourceMeshBounds=FBoxSphereBounds(data->Bounds);
	lod.VertexBuffers.PositionVertexBuffer.Init(count,true);
	FMemory::Memcpy(lod.VertexBuffers.PositionVertexBuffer.GetVertexData(),positions.GetData(),positions.Num());
	auto& vb=lod.VertexBuffers.StaticMeshVertexBuffer;
	vb.SetUseFullPrecisionUVs(fullUvs);
	vb.SetUseHighPrecisionTangentBasis(highTangents);
	vb.Init(count,uvCount,true);
	FMemory::Memcpy(vb.GetTangentData(),tangents.GetData(),tangents.Num());
	FMemory::Memcpy(vb.GetTexCoordData(),uvs.GetData(),uvs.Num());
	TArray<uint32> indices;
	indices.SetNumUninitialized(indexBytes.Num()/4);
	FMemory::Memcpy(indices.GetData(),indexBytes.GetData(),indexBytes.Num());
	for (uint32 index : indices) { if (index>=static_cast<uint32>(count)) { fail(TEXT("Decoded index exceeds vertex count")); return false; } }
	lod.IndexBuffer.SetIndices(indices,EIndexBufferStride::Force32Bit);
	for (auto const& value : row->GetArrayField(TEXT("sections"))) {
		auto s=value->AsObject();
		FStaticMeshSection section;
		section.MaterialIndex=s->GetIntegerField(TEXT("material"));
		section.FirstIndex=s->GetIntegerField(TEXT("firstIndex"));
		section.NumTriangles=s->GetIntegerField(TEXT("triangles"));
		section.MinVertexIndex=s->GetIntegerField(TEXT("minVertex"));
		section.MaxVertexIndex=s->GetIntegerField(TEXT("maxVertex"));
		if (section.MaterialIndex!=0 || static_cast<uint64>(section.FirstIndex)+section.NumTriangles*3>static_cast<uint64>(indices.Num()) || section.MaxVertexIndex>=static_cast<uint32>(count)) { fail(TEXT("Sample section is out of bounds")); return false; }
		section.bCastShadow=false;
		section.bEnableCollision=false;
		lod.Sections.Add(section);
	}
	bool const nanite=row->GetBoolField(TEXT("nanite"));
	if (nanite) {
		auto& n=*data->NaniteResourcesPtr;
		if (!readBlock(row->GetStringField(TEXT("root")),n.RootData)) { return false; }
		TArray<uint8> stream;
		if (!readBlock(row->GetStringField(TEXT("stream")),stream)) { return false; }
		n.StreamablePages.Lock(LOCK_READ_WRITE);
		void* target=n.StreamablePages.Realloc(stream.Num());
		FMemory::Memcpy(target,stream.GetData(),stream.Num());
		n.StreamablePages.Unlock();
#define READ_NATIVE_ARRAY(Field) { TArray<uint8> raw; if (!readBlock(row->GetStringField(TEXT(#Field)),raw)) { return false; } if (raw.Num()%sizeof(n.Field[0])!=0) { fail(TEXT("Native array layout mismatch")); return false; } n.Field.SetNumUninitialized(raw.Num()/sizeof(n.Field[0])); if(raw.Num()) { FMemory::Memcpy(n.Field.GetData(),raw.GetData(),raw.Num()); } }
		READ_NATIVE_ARRAY(HierarchyNodes);
		READ_NATIVE_ARRAY(HierarchyRootOffsets);
		READ_NATIVE_ARRAY(PageStreamingStates);
		READ_NATIVE_ARRAY(PageDependencies);
		READ_NATIVE_ARRAY(AssemblyTransforms);
		READ_NATIVE_ARRAY(AssemblyBoneAttachmentData);
		READ_NATIVE_ARRAY(BoneIndices);
		READ_NATIVE_ARRAY(PageRangeLookup);
#undef READ_NATIVE_ARRAY
		n.NumRootPages=row->GetIntegerField(TEXT("numRootPages"));
		n.PositionPrecision=row->GetIntegerField(TEXT("positionPrecision"));
		n.NormalPrecision=row->GetIntegerField(TEXT("normalPrecision"));
		n.TangentPrecision=row->GetIntegerField(TEXT("tangentPrecision"));
		n.NumInputTriangles=row->GetIntegerField(TEXT("inputTriangles"));
		n.NumInputVertices=row->GetIntegerField(TEXT("inputVertices"));
		n.NumInputCurves=row->GetIntegerField(TEXT("inputCurves"));
		LexFromString(n.VoxelMaterialsMask,*row->GetStringField(TEXT("voxelMaterialsMask")));
		n.NumClusters=row->GetIntegerField(TEXT("clusters"));
		n.ResourceFlags=row->GetIntegerField(TEXT("resourceFlags"));
		n.MeshBounds=FBoxSphereBounds3f(FVector3f(readVector(row,TEXT("naniteBoundsOrigin"))),FVector3f(readVector(row,TEXT("naniteBoundsExtent"))),row->GetNumberField(TEXT("naniteBoundsRadius")));
		if (n.RootData.IsEmpty() || n.NumRootPages>static_cast<uint32>(n.PageStreamingStates.Num()) || (n.ResourceFlags & NANITE_RESOURCE_FLAG_STREAMING_DATA_IN_DDC)) { fail(TEXT("Invalid native root/routing contract")); return false; }
		for (int32 page=0;page<n.PageStreamingStates.Num();++page) {
			auto const& p=n.PageStreamingStates[page];
			uint64 const size=static_cast<uint32>(page)<n.NumRootPages?n.RootData.Num():stream.Num();
			if (static_cast<uint64>(p.BulkOffset)+p.BulkSize>size || p.PageSize>p.BulkSize || static_cast<uint64>(p.DependenciesStart)+p.DependenciesNum>static_cast<uint64>(n.PageDependencies.Num())) { fail(TEXT("Native page/dependency bounds failed")); return false; }
		}
		if (_canonical) {
			TArray<uint8> bytes;
			if (!readBlock(row->GetStringField(TEXT("hierarchyRootReferences")),bytes)) { return false; }
			// This disk table is the new trust boundary. Admit its sorted unique
			// locations and local ranges once, before handing resources to UE.
			if (bytes.IsEmpty() || bytes.Num()%16!=0) { fail(TEXT("Invalid canonical root-reference layout")); return false; }
			rootReferences.SetNumUninitialized(bytes.Num()/4);
			FMemory::Memcpy(rootReferences.GetData(),bytes.GetData(),bytes.Num());
			int64 previousKey=-1;
			for (int32 i=0;i<rootReferences.Num();i+=4) {
				uint32 const node=rootReferences[i];
				uint32 const child=rootReferences[i+1];
				int64 const key=static_cast<int64>(node)*4+child;
				if (node>=static_cast<uint32>(n.HierarchyNodes.Num()) || child>=NANITE_MAX_BVH_NODE_FANOUT || key<=previousKey || rootReferences[i+2]>=n.NumRootPages || rootReferences[i+3]>=NANITE_MAX_CLUSTERS_PER_PAGE) { fail(TEXT("Canonical root-reference location/range mismatch")); return false; }
				if (n.HierarchyNodes[node].Misc1[child].ChildStartReference!=MAX_uint32) { fail(TEXT("Canonical root contains a runtime address")); return false; }
				previousKey=key;
			}
			// Keep invalid placeholders until UE installs the roots. Its existing
			// root fixups reconstruct GPU addresses in this receiving process.
		}
		mesh->GetNaniteSettings().bEnabled=true;
		data->bHasNaniteFallbackMesh=true;
	}
	UMaterial* material = importMaterial(row, nanite);
	if (material == nullptr) { return false; }
	mesh->GetStaticMaterials().Add(FStaticMaterial(material));
	mesh->SetRenderData(MoveTemp(data));
	mesh->CalculateExtendedBounds();
	mesh->InitResources();
	const int32 geometry = _rootReferences.Add(MoveTemp(rootReferences));
	spawnPlacement(mesh, material, row, geometry);
	const TArray<TSharedPtr<FJsonValue>>* instances = nullptr;
	if (row->HasField(TEXT("instances"))) {
		if (!row->TryGetArrayField(TEXT("instances"), instances)) {
			fail(TEXT("Shared geometry placements must be an array"));
			return false;
		}
		for (const auto& value : *instances) {
			const auto& placement = value->AsObject();
			if (!placement.IsValid()) {
				fail(TEXT("Shared geometry placement must be an object"));
				return false;
			}
			UMaterial* instanceMaterial = importMaterial(placement, nanite);
			if (instanceMaterial == nullptr) { return false; }
			spawnPlacement(mesh, instanceMaterial, placement, geometry);
		}
	}
	return true;
}

UMaterial* ANativeSharedProbe::importMaterial(const TSharedPtr<FJsonObject>& row, bool nanite) {
	auto& materials = nanite ? _naniteMaterials : _ordinaryMaterials;
	FString const materialId=row->GetStringField(TEXT("sourceMaterial"));
	FVector const c=readVector(row,TEXT("color"));
	FLinearColor const colorValue(c.X,c.Y,c.Z,1);
	EBlendMode const blend=static_cast<EBlendMode>(row->GetIntegerField(TEXT("blendMode")));
	bool const twoSided=row->GetBoolField(TEXT("twoSided"));
	float const opacity=static_cast<float>(row->GetNumberField(TEXT("alpha")));
	UMaterial* material=nullptr;
	if (auto const* cached=materials.Find(materialId)) {
		material=cached->Get();
		// Incoming disk rows sharing an identity must describe the same
		// material. Compare once at admission; never accept first-wins aliasing.
		auto const* color=static_cast<UMaterialExpressionConstant3Vector*>(material->GetEditorOnlyData()->EmissiveColor.Expression);
		if (material->BlendMode!=blend || material->TwoSided!=twoSided || color->Constant!=colorValue) { fail(TEXT("Conflicting shared material descriptor")); return nullptr; }
		if (blend==BLEND_Translucent && static_cast<UMaterialExpressionConstant*>(material->GetEditorOnlyData()->Opacity.Expression)->R!=opacity) { fail(TEXT("Conflicting shared material opacity")); return nullptr; }
	} else {
		material=NewObject<UMaterial>(GetTransientPackage(),NAME_None,RF_Transient);
		material->SetShadingModel(MSM_Unlit);
		material->BlendMode=blend;
		material->TwoSided=twoSided;
		auto color=NewObject<UMaterialExpressionConstant3Vector>(material);
		color->Constant=colorValue;
		material->GetExpressionCollection().AddExpression(color);
		material->GetEditorOnlyData()->EmissiveColor.Connect(0,color);
		if (blend==BLEND_Translucent) {
			auto alpha=NewObject<UMaterialExpressionConstant>(material);
			alpha->R=opacity;
			material->GetExpressionCollection().AddExpression(alpha);
			material->GetEditorOnlyData()->Opacity.Connect(0,alpha);
		}
		// -game does not auto-admit SetMaterialUsage. Establish the vertex
		// factory usage before compiling this actual unique material variant.
		if (nanite) { material->SetUsageByFlag(MATUSAGE_Nanite,true); }
		material->PostEditChange();
		materials.Add(materialId,material);
	}
	return material;
}

void ANativeSharedProbe::spawnPlacement(UStaticMesh* mesh, UMaterial* material, const TSharedPtr<FJsonObject>& row, int32 geometry) {
	auto actor=GetWorld()->SpawnActor<AStaticMeshActor>();
	actor->GetStaticMeshComponent()->SetMobility(EComponentMobility::Movable);
	actor->GetStaticMeshComponent()->SetStaticMesh(mesh);
	actor->GetStaticMeshComponent()->SetMaterial(0,material);
	actor->GetStaticMeshComponent()->SetCastShadow(false);
	auto const& q=row->GetArrayField(TEXT("rotation"));
	actor->SetActorTransform(FTransform(FQuat(q[0]->AsNumber(),q[1]->AsNumber(),q[2]->AsNumber(),q[3]->AsNumber()),readVector(row,TEXT("translation")),readVector(row,TEXT("scale"))));
	_actors.Add(actor);
	_actorGeometry.Add(geometry);
}

bool ANativeSharedProbe::importPackage() {
	if (!loadJson(_packageDirectory/TEXT("manifest.json"),_manifest)) { fail(TEXT("Cannot read prototype manifest")); return false; }
	int32 const version=_manifest->GetIntegerField(TEXT("prototypeVersion"));
	if ((version!=1 && version!=2 && version!=3) || _manifest->GetStringField(TEXT("engineCommit"))!=TEXT("726c6b8ecaf688541ecab4dac2c4829a86afec84")) { fail(TEXT("Unsupported prototype package")); return false; }
	_canonical=version>=2;
	_chunked=version==3;
	if (_chunked && _manifest->GetStringField(TEXT("streamingEncoding"))!=TEXT("native-page-range-meshopt-v1")) { fail(TEXT("Unsupported detail range encoding")); return false; }
	if (_canonical && _manifest->GetStringField(TEXT("rootReferenceEncoding"))!=TEXT("node-child-resource-page-cluster-u32le-v1")) { fail(TEXT("Unsupported root-reference encoding")); return false; }
	for (auto const& value : _manifest->GetArrayField(TEXT("blocks"))) {
		auto row=value->AsObject();
		FString const id=row->GetStringField(TEXT("id"));
		if (_blockDirectory.Contains(id)) { fail(TEXT("Duplicate block identity")); return false; }
		_blockDirectory.Add(id,row);
	}
	for (auto const& value : _manifest->GetArrayField(TEXT("meshes"))) { if (!importMesh(value->AsObject())) { return false; } }
	return true;
}

void ANativeSharedProbe::prepareCamera() {
	FBox bounds(ForceInit);
	for (auto const& actor : _actors) {
		FVector origin,extent;
		actor->GetActorBounds(false,origin,extent);
		bounds+=FBox(origin-extent,origin+extent);
	}
	FVector const center=bounds.GetCenter();
	FVector const extent=bounds.GetExtent();
	double const radius=1.3*(extent.Size()+FMath::Max(extent.X,FMath::Max(extent.Y,extent.Z))*3.2);
	_manifest->SetArrayField(TEXT("focus"),vectorJson(center));
	_manifest->SetArrayField(TEXT("frontCamera"),vectorJson(center+FVector(0,-radius,extent.Z*0.3)));
	_manifest->SetArrayField(TEXT("sideCamera"),vectorJson(center+FVector(radius,0,extent.Z*0.3)));
	selectView();
}

void ANativeSharedProbe::selectView() {
	FVector const focus=readVector(_manifest,TEXT("focus"));
	FVector const position=readVector(_manifest,_viewIndex==0?TEXT("frontCamera"):TEXT("sideCamera"));
	_camera->SetActorLocationAndRotation(position,(focus-position).Rotation());
	_viewStartFrame=GFrameCounter;
	_warmStarted=false;
}

void ANativeSharedProbe::complete() {
	auto result=MakeShared<FJsonObject>();
	result->SetStringField(TEXT("status"),TEXT("captured-awaiting-independent-validation"));
	result->SetStringField(TEXT("mode"),_import?TEXT("import"):TEXT("export"));
	result->SetNumberField(TEXT("actors"),_actors.Num());
	int32 nanite=0;
	int32 installedRootReferences=0;
	TArray<TSharedPtr<FJsonValue>> routing;
	TSet<int32> checkedRoots;
	for (int32 index = 0; index < _actors.Num(); ++index) {
		const auto& actor = _actors[index];
		const int32 geometry = _actorGeometry[index];
		auto proxy=actor->GetStaticMeshComponent()->GetSceneProxy();
		if (!proxy) { fail(TEXT("Missing real render proxy")); return; }
		const bool expected = _manifest->GetArrayField(TEXT("meshes"))[geometry]->AsObject()->GetBoolField(TEXT("nanite"));
		auto entry=MakeShared<FJsonObject>();
		entry->SetBoolField(TEXT("expectedNanite"),expected);
		entry->SetBoolField(TEXT("actualNanite"),proxy->IsNaniteMesh());
		entry->SetBoolField(TEXT("materialNaniteUsage"),actor->GetStaticMeshComponent()->GetMaterial(0)->GetMaterial()->GetUsageByFlag(MATUSAGE_Nanite));
		routing.Add(MakeShared<FJsonValueObject>(entry));
		if (proxy->IsNaniteMesh()!=expected) { fail(TEXT("Actual render route differs from package")); return; }
		if (_canonical && !checkedRoots.Contains(geometry)) {
			checkedRoots.Add(geometry);
			const auto& refs = _rootReferences[geometry];
			if (!refs.IsEmpty()) {
				auto const& n=*actor->GetStaticMeshComponent()->GetStaticMesh()->GetRenderData()->NaniteResourcesPtr;
				// This is a one-time diagnostic output gate after real rendering,
				// not a per-frame validation or an installation synchronization wait.
				for (int32 i=0;i<refs.Num();i+=4) {
					uint32 const gpuPage=Nanite::GStreamingManager.GetMaxStreamingPages()+n.RootPageIndex+refs[i+2];
					uint32 const reference=(gpuPage<<NANITE_MAX_CLUSTERS_PER_PAGE_BITS)|refs[i+3];
					if (n.HierarchyNodes[refs[i]].Misc1[refs[i+1]].ChildStartReference!=reference) { fail(TEXT("UE did not install the canonical root reference")); return; }
					++installedRootReferences;
				}
			}
		}
		nanite+=proxy->IsNaniteMesh()?1:0;
	}
	result->SetArrayField(TEXT("routing"),routing);
	result->SetNumberField(TEXT("naniteProxies"),nanite);
	result->SetNumberField(TEXT("ordinaryProxies"),_actors.Num()-nanite);
	if (_import) { result->SetNumberField(TEXT("importedMaterialCount"),_naniteMaterials.Num()+_ordinaryMaterials.Num()); }
	if (_chunked) {
		result->SetNumberField(TEXT("detailChunksRead"),_detailChunksRead);
		result->SetNumberField(TEXT("detailEncodedBytesRead"),static_cast<double>(_detailEncodedBytesRead));
	}
	if (_canonical) {
		result->SetBoolField(TEXT("canonicalRootReferencesInstalled"),true);
		result->SetNumberField(TEXT("installedRootReferenceCount"),installedRootReferences);
	}
	if (_import) {
		for (auto const& value : _manifest->GetArrayField(TEXT("meshes"))) {
			if (FindObject<UStaticMesh>(nullptr,*value->AsObject()->GetStringField(TEXT("sourceMesh")))) { fail(TEXT("Candidate loaded original geometry")); return; }
		}
		result->SetBoolField(TEXT("originalGeometryLoaded"),false);
	}
	if (!saveJson(result,_directory/TEXT("completion.json"))) { fail(TEXT("Cannot save completion")); return; }
	_stage=Stage::Finished;
	FPlatformMisc::RequestExit(false,TEXT("NativeSharedProbeComplete"));
}

void ANativeSharedProbe::Tick(float deltaSeconds) {
	Super::Tick(deltaSeconds);
	double const now=FPlatformTime::Seconds();
	if (_stage==Stage::Prepare) {
		if (_exportIndex<_actors.Num()) {
			auto component=_actors[_exportIndex]->GetStaticMeshComponent();
			auto mesh=component->GetStaticMesh();
			if (mesh->HasValidNaniteData()) {
				bool failed=false;
				if (!mesh->GetRenderData()->NaniteResourcesPtr->RebuildBulkDataFromCacheAsync(mesh,failed)) { return; }
				if (failed) { fail(TEXT("Selected mesh DDC payload unavailable")); return; }
			}
			const int32 geometry = _meshRows.Num();
			if (!exportMesh(*component, geometry)) { return; }
			_actorGeometry.Add(geometry);
			++_exportIndex;
			TArray<TSharedPtr<FJsonValue>> instances;
			// Sorted by mesh first. Every later component in this run borrows the one emitted geometry.
			while (_exportIndex < _actors.Num()) {
				auto* next = _actors[_exportIndex]->GetStaticMeshComponent();
				if (next->GetStaticMesh() != mesh) { break; }
				const auto placement = MakeShared<FJsonObject>();
				if (!exportPlacement(*next, *placement)) { return; }
				instances.Add(MakeShared<FJsonValueObject>(placement));
				_actorGeometry.Add(geometry);
				++_exportIndex;
			}
			if (!instances.IsEmpty()) {
				_meshRows.Last()->AsObject()->SetArrayField(TEXT("instances"), MoveTemp(instances));
			}
			return;
		}
		_manifest->SetArrayField(TEXT("blocks"),_blocks);
		_manifest->SetArrayField(TEXT("meshes"),_meshRows);
		prepareCamera();
		if (!saveJson(_manifest,_packageDirectory/TEXT("manifest.json"))) { fail(TEXT("Cannot save export manifest")); return; }
		_stageStart=now;
		_stage=Stage::Warm;
	} else if (_stage==Stage::Warm) {
		// BeginPlay/initial deferred commands can consume the entire wall-clock
		// warmup before useful frames run. This capture-only state waits for real
		// frame progress before starting the clock; it never changes frame pacing.
		if (!_warmStarted) {
			if (GFrameCounter-_viewStartFrame<2) { return; }
			_stageStart=now;
			_warmStarted=true;
		}
		if (now-_stageStart<8.0 || GFrameCounter-_viewStartFrame<64) { return; }
		FString const filename=_directory/(_viewIndex==0?TEXT("front.png"):TEXT("side.png"));
		auto stamp=MakeShared<FJsonObject>();
		stamp->SetNumberField(TEXT("frameCounter"),static_cast<double>(GFrameCounter));
		stamp->SetNumberField(TEXT("framesSinceViewChange"),static_cast<double>(GFrameCounter-_viewStartFrame));
		stamp->SetNumberField(TEXT("warmWallSeconds"),now-_stageStart);
		if (!saveJson(stamp,_directory/(_viewIndex==0?TEXT("front-capture-state.json"):TEXT("side-capture-state.json")))) { fail(TEXT("Cannot save capture boundary")); return; }
		GetWorld()->GetFirstPlayerController()->ConsoleCommand(TEXT("shot filename=")+filename,true);
		_stageStart=now;
		_stage=Stage::Capture;
	} else if (_stage==Stage::Capture && now-_stageStart>=3.0) {
		if (_viewIndex==0) { ++_viewIndex; selectView(); _stageStart=now; _stage=Stage::Warm; }
		else { complete(); }
	}
}
