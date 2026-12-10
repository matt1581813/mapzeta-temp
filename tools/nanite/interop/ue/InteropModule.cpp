#include "Modules/ModuleManager.h"
#include "NativeSharedProbe.h"
#include "Engine/World.h"
#include "Misc/CommandLine.h"
#include "Misc/Parse.h"
#include "UObject/UObjectGlobals.h"

/** Only the isolated probe module is changed. The source benchmark module and
 * all original geometry packages remain byte-identical.
 */
class FInteropModule : public FDefaultGameModuleImpl {
public:
	virtual void StartupModule() override {
		FDefaultGameModuleImpl::StartupModule();
		_handle=FCoreUObjectDelegates::PostLoadMapWithWorld.AddRaw(this,&FInteropModule::onMapLoaded);
	}
	virtual void ShutdownModule() override {
		FCoreUObjectDelegates::PostLoadMapWithWorld.Remove(_handle);
		FDefaultGameModuleImpl::ShutdownModule();
	}
private:
	FDelegateHandle _handle;
	void onMapLoaded(UWorld* world) {
		FString mode;
		if (FParse::Value(FCommandLine::Get(),TEXT("InteropMode="),mode) && world->IsGameWorld()) {
			world->SpawnActor<ANativeSharedProbe>();
		}
	}
};

IMPLEMENT_PRIMARY_GAME_MODULE(FInteropModule,MapZetaNaniteBench,"MapZetaNaniteBench");
