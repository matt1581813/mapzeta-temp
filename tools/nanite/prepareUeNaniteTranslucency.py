"""Prepare an isolated ordinary/Nanite glass pair inside UE; preserve all inputs."""
import json
import pathlib
import re
import sys
import traceback

import unreal

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import prepareUeChinaZun
import prepareUeGlassComparison


def main(config):
    output = pathlib.Path(config["report"])
    report = {"status": "starting", "config": config}
    output.write_text(json.dumps(report, indent=2), encoding="utf-8")
    try:
        allow = unreal.SystemLibrary.get_console_variable_int_value("r.Nanite.AllowTranslucency")
        if allow != 1:
            raise RuntimeError("Nanite translucency must be enabled before engine initialization")
        groups = prepareUeGlassComparison.collect_source(config)
        world = unreal.EditorLevelLibrary.get_editor_world()
        editor = unreal.get_editor_subsystem(unreal.StaticMeshEditorSubsystem)
        library = unreal.EditorAssetLibrary
        shared_materials = {}
        baseline = []
        candidate = []
        triangles = 0
        for index, source in enumerate(groups["glass"]):
            if len(source["materials"]) != 1:
                raise RuntimeError("This test requires the frozen single-material glass meshes")
            material = source["materials"][0]
            source_path = material.get_path_name()
            if source_path not in shared_materials:
                target = config["materials"] + "/" + material.get_name()
                if library.does_asset_exist(target):
                    raise RuntimeError("Immutable experimental material already exists")
                duplicate = library.duplicate_asset(source_path, target)
                if duplicate is None:
                    raise RuntimeError("Unable to duplicate the glass material")
                unreal.MaterialEditingLibrary.set_material_usage(duplicate, unreal.MaterialUsage.MATUSAGE_NANITE)
                unreal.MaterialEditingLibrary.recompile_material(duplicate)
                library.save_loaded_asset(duplicate, only_if_is_dirty=False)
                # Duplication must preserve the actual blend/facing/color/alpha contract.
                for prop in ("blend_mode", "two_sided", "shading_model"):
                    if duplicate.get_editor_property(prop) != material.get_editor_property(prop):
                        raise RuntimeError("Duplicated glass material changed its rendering state")
                for prop, value_prop in ((unreal.MaterialProperty.MP_EMISSIVE_COLOR, "constant"), (unreal.MaterialProperty.MP_OPACITY, "r")):
                    old = unreal.MaterialEditingLibrary.get_material_property_input_node(material, prop).get_editor_property(value_prop)
                    new = unreal.MaterialEditingLibrary.get_material_property_input_node(duplicate, prop).get_editor_property(value_prop)
                    if old != new:
                        raise RuntimeError("Duplicated glass material changed color or opacity")
                if not duplicate.get_editor_property("used_with_nanite"):
                    raise RuntimeError("Glass material did not acquire Nanite shader usage")
                shared_materials[source_path] = duplicate
            paired_material = shared_materials[source_path]
            regular = dict(source, materials=[paired_material])
            if editor.get_nanite_settings(source["mesh"]).enabled:
                raise RuntimeError("Frozen baseline glass unexpectedly has Nanite enabled")
            baseline.append(regular)
            target = config["meshes"] + f"/Glass{index:03d}"
            if library.does_asset_exist(target):
                raise RuntimeError("Immutable experimental mesh already exists")
            mesh = library.duplicate_asset(source["mesh"].get_path_name(), target)
            if mesh is None:
                raise RuntimeError("Unable to duplicate glass geometry")
            expected_triangles = source["mesh"].get_num_triangles(0)
            if mesh.get_num_triangles(0) != expected_triangles:
                raise RuntimeError("Mesh duplication changed the complete glass geometry")
            triangles += expected_triangles
            mesh.set_material(0, paired_material)
            settings = editor.get_nanite_settings(mesh)
            settings.enabled = True
            settings.position_precision = 4
            settings.keep_percent_triangles = 1.0
            settings.trim_relative_error = 0.0
            editor.set_nanite_settings(mesh, settings, True)
            if not editor.get_nanite_settings(mesh).enabled:
                raise RuntimeError("Nanite build flag was rejected")
            library.save_loaded_asset(mesh, only_if_is_dirty=False)
            candidate.append(dict(regular, mesh=mesh))
        if triangles != config["expectedGlassTriangles"]:
            raise RuntimeError("Glass source triangle total differs from the frozen pair")
        unreal.SystemLibrary.execute_console_command(world, "Editor.AsyncStaticMeshCompilationFinishAll")
        report.update(status="saving-isolated-parts", allowTranslucency=allow, glassComponents=len(candidate), sourceGlassTriangles=triangles)
        output.write_text(json.dumps(report, indent=2), encoding="utf-8")
        prepareUeGlassComparison.save_reference_part(baseline, config["baselineGlassMap"], config["baselineGlassReport"])
        prepareUeGlassComparison.save_reference_part(candidate, config["candidateGlassMap"], config["candidateGlassReport"])
        for assembly in config["assemblies"]:
            prepareUeChinaZun.main(assembly, pathlib.Path(assembly["preparationReport"]))
            actual = json.loads(pathlib.Path(assembly["preparationReport"]).read_text(encoding="utf-8"))
            if actual["status"] != "prepared-not-visually-accepted":
                raise RuntimeError("The paired test map failed to assemble")
        report.update(status="paired-maps-prepared-not-rendering-accepted", candidateMeshes=[r["mesh"].get_path_name() for r in candidate], baselineMaterials=[r["materials"][0].get_path_name() for r in baseline])
    except Exception:
        report.update(status="failed", error=traceback.format_exc())
        unreal.log_error(report["error"])
    output.write_text(json.dumps(report, indent=2), encoding="utf-8")


if __name__ == "__main__":
    argument = re.search(r"-NaniteTranslucencyConfig=(\S+)", unreal.SystemLibrary.get_command_line())
    if argument is None:
        raise RuntimeError("Missing explicit -NaniteTranslucencyConfig")
    config = json.loads(pathlib.Path(argument.group(1).strip('"')).read_text(encoding="utf-8"))
    try:
        main(config)
    finally:
        unreal.SystemLibrary.quit_editor()
