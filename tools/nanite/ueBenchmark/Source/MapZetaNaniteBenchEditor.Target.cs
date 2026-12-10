using UnrealBuildTool;
using System.Collections.Generic;

public class MapZetaNaniteBenchEditorTarget : TargetRules
{
	public MapZetaNaniteBenchEditorTarget(TargetInfo Target) : base(Target)
	{
		Type = TargetType.Editor;
		DefaultBuildSettings = BuildSettingsVersion.Latest;
		IncludeOrderVersion = EngineIncludeOrderVersion.Latest;
		ExtraModuleNames.Add("MapZetaNaniteBench");
	}
}
