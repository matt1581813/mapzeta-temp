"""Build an isolated UE map from one verified full-source China-Zun variant."""
import json
import pathlib
import re
import struct
import traceback

import unreal


def create_materials(definitions, folder):
    tools = unreal.AssetToolsHelpers.get_asset_tools()
    materials = []
    for index, definition in enumerate(definitions):
        path = folder+f"/MZUnlit{index:03d}"
        if unreal.EditorAssetLibrary.does_asset_exist(path):
            material = unreal.EditorAssetLibrary.load_asset(path)
            mode = definition.get("alphaMode", "OPAQUE")
            rgba = definition.get("pbrMetallicRoughness", {}).get("baseColorFactor", [1, 1, 1, 1])
            color = unreal.MaterialEditingLibrary.get_material_property_input_node(material, unreal.MaterialProperty.MP_EMISSIVE_COLOR).get_editor_property("constant")
            if material.get_editor_property("shading_model") != unreal.MaterialShadingModel.MSM_UNLIT or max(abs(a-b) for a,b in zip([color.r,color.g,color.b],rgba)) > 1e-6:
                raise RuntimeError("Shared test material differs from its source color/shading")
            expected_mode = {"OPAQUE": unreal.BlendMode.BLEND_OPAQUE, "MASK": unreal.BlendMode.BLEND_MASKED, "BLEND": unreal.BlendMode.BLEND_TRANSLUCENT}[mode]
            if material.get_editor_property("blend_mode") != expected_mode or material.get_editor_property("two_sided") != definition.get("doubleSided", False):
                raise RuntimeError("Shared test material changed its alpha or facing contract")
            if mode != "OPAQUE":
                prop = unreal.MaterialProperty.MP_OPACITY if mode == "BLEND" else unreal.MaterialProperty.MP_OPACITY_MASK
                alpha = unreal.MaterialEditingLibrary.get_material_property_input_node(material, prop).get_editor_property("r")
                if abs(alpha-rgba[3]) > 1e-6:
                    raise RuntimeError("Shared test opacity differs from the original glass")
            if mode != "BLEND" and not material.get_editor_property("used_with_nanite"):
                raise RuntimeError("Shared material lost Nanite usage")
            materials.append(material)
            continue
        material = tools.create_asset(f"MZUnlit{index:03d}", folder, unreal.Material, unreal.MaterialFactoryNew())
        if material is None:
            raise RuntimeError("Unable to create the explicit Unlit material")
        mode = definition.get("alphaMode", "OPAQUE")
        rgba = definition.get("pbrMetallicRoughness", {}).get("baseColorFactor", [1, 1, 1, 1])
        material.set_editor_property("shading_model", unreal.MaterialShadingModel.MSM_UNLIT)
        material.set_editor_property("two_sided", definition.get("doubleSided", False))
        material.set_editor_property("blend_mode", {"OPAQUE": unreal.BlendMode.BLEND_OPAQUE, "MASK": unreal.BlendMode.BLEND_MASKED, "BLEND": unreal.BlendMode.BLEND_TRANSLUCENT}[mode])
        color = unreal.MaterialEditingLibrary.create_material_expression(material, unreal.MaterialExpressionConstant3Vector)
        color.set_editor_property("constant", unreal.LinearColor(*rgba))
        unreal.MaterialEditingLibrary.connect_material_property(color, "", unreal.MaterialProperty.MP_EMISSIVE_COLOR)
        if mode != "OPAQUE":
            alpha = unreal.MaterialEditingLibrary.create_material_expression(material, unreal.MaterialExpressionConstant)
            alpha.set_editor_property("r", rgba[3])
            unreal.MaterialEditingLibrary.connect_material_property(alpha, "", unreal.MaterialProperty.MP_OPACITY if mode == "BLEND" else unreal.MaterialProperty.MP_OPACITY_MASK)
            if mode == "MASK":
                material.set_editor_property("opacity_mask_clip_value", definition.get("alphaCutoff", .5))
        if mode != "BLEND":
            unreal.MaterialEditingLibrary.set_material_usage(material, unreal.MaterialUsage.MATUSAGE_NANITE)
            if not material.get_editor_property("used_with_nanite"):
                raise RuntimeError("Unlit material lacks actual Nanite usage")
        unreal.MaterialEditingLibrary.recompile_material(material)
        unreal.EditorAssetLibrary.save_loaded_asset(material, only_if_is_dirty=False)
        materials.append(material)
    return materials


def main(config, output):
    report = {"status": "starting", "config": config}

    def save():
        output.write_text(json.dumps(report, indent=2), encoding="utf-8")

    save()
    try:
        level = unreal.get_editor_subsystem(unreal.LevelEditorSubsystem)
        actors = unreal.get_editor_subsystem(unreal.EditorActorSubsystem)
        if unreal.EditorAssetLibrary.does_asset_exist(config["map"]):
            raise RuntimeError("This immutable test map already exists; inspect before resuming")
        if not level.new_level(config["map"]):
            raise RuntimeError("Unable to create the isolated map")
        world = unreal.EditorLevelLibrary.get_editor_world()
        unreal.SystemLibrary.execute_console_command(world, "Editor.AsyncStaticMeshCompilationMaxConcurrency 2")
        if config.get("source"):
            with pathlib.Path(config["source"]).open("rb") as stream:
                header = struct.unpack("<5I", stream.read(20))
                document = json.loads(stream.read(header[3]))
            report["status"] = "importing"
            save()
            manager = unreal.InterchangeManager.get_interchange_manager_scripted()
            params = unreal.ImportAssetParameters()
            params.is_automated = True
            params.follow_redirectors = True
            params.import_level = level.get_current_level()
            if not manager.import_scene(config["content"], unreal.InterchangeManager.create_source_data(config["source"]), params):
                raise RuntimeError("Interchange rejected the GLB scene")
            materials = create_materials(document["materials"], config["materials"])
            prepared_meshes = {mesh["name"]: mesh for mesh in document["meshes"]}
            editor = unreal.get_editor_subsystem(unreal.StaticMeshEditorSubsystem)
            assignments = {}
            source_counts = {mode: 0 for mode in ("OPAQUE", "MASK", "BLEND")}
            glass_triangles = 0
            report["status"] = "preparing-meshes"
            for path in unreal.EditorAssetLibrary.list_assets(config["content"], recursive=True, include_folder=False):
                mesh = unreal.EditorAssetLibrary.load_asset(path)
                if not isinstance(mesh, unreal.StaticMesh):
                    continue
                match = re.search(r"MZMesh(\d{6})(?!\d)", mesh.get_name())
                if match is None:
                    raise RuntimeError("Imported mesh has lost its source identity: " + mesh.get_path_name())
                primitive = prepared_meshes[match.group(0)]["primitives"][0]
                material_index = primitive["material"]
                mode = document["materials"][material_index].get("alphaMode", "OPAQUE")
                settings = editor.get_nanite_settings(mesh)
                settings.enabled = mode != "BLEND"
                # UE's exponent is positive: 2^-4 centimetres = 0.625 mm.
                # Both source and candidate use this same fixed quantization.
                settings.position_precision = 4
                settings.keep_percent_triangles = 1.0
                settings.trim_relative_error = 0.0
                editor.set_nanite_settings(mesh, settings, True)
                if editor.get_nanite_settings(mesh).enabled != (mode != "BLEND"):
                    raise RuntimeError("Nanite routing differs from the material contract")
                if mode == "BLEND":
                    expected = document["accessors"][primitive["indices"]]["count"]//3
                    actual = mesh.get_num_triangles(0)
                    if actual != expected:
                        raise RuntimeError(f"Glass geometry changed: {actual} != {expected}")
                    glass_triangles += actual
                mesh.set_material(0, materials[material_index])
                unreal.EditorAssetLibrary.save_loaded_asset(mesh, only_if_is_dirty=False)
                assignments[mesh.get_path_name()] = material_index
                source_counts[mode] += 1
                if len(assignments) % 100 == 0:
                    report["preparedMeshes"] = len(assignments)
                    save()
            if len(assignments) != len(document["meshes"]):
                raise RuntimeError("Imported mesh count differs from the prepared GLB")
            components = 0
            for actor in actors.get_all_level_actors():
                for component in actor.get_components_by_class(unreal.StaticMeshComponent):
                    if component.static_mesh is None:
                        continue
                    material_index = assignments[component.static_mesh.get_path_name()]
                    component.set_material(0, materials[material_index])
                    component.set_editor_property("cast_shadow", False)
                    components += 1
            if components != len(document["nodes"]):
                raise RuntimeError("Scene component count differs from source instances")
            report.update(components=components, meshesByAlphaMode=source_counts, glassTriangles=glass_triangles, nanitePositionPrecision=4, keepPercentTriangles=1.0, trimRelativeError=0.0)
            unreal.SystemLibrary.execute_console_command(world, "Editor.AsyncStaticMeshCompilationFinishAll")
        if config.get("sceneOnly"):
            if not unreal.EditorLoadingAndSavingUtils.save_map(world, config["map"]):
                raise RuntimeError("Prepared geometry part map did not save")
            unreal.EditorLoadingAndSavingUtils.save_dirty_packages(True, True)
            report["status"] = "prepared-geometry-part"
            save()
            return
        if config.get("parts"):
            expected = 0
            for part_report in config["parts"]:
                part = json.loads(pathlib.Path(part_report).read_text(encoding="utf-8"))
                if part["status"] != "prepared-geometry-part":
                    raise RuntimeError("Cannot assemble an incomplete geometry part")
                if not unreal.EditorLevelUtils.add_level_to_world(world, part["config"]["map"], unreal.LevelStreamingAlwaysLoaded):
                    raise RuntimeError("Cannot load the declared geometry part")
                expected += part["components"]
            actual = sum(1 for actor in actors.get_all_level_actors() for component in actor.get_components_by_class(unreal.StaticMeshComponent) if component.static_mesh is not None)
            if actual != expected:
                raise RuntimeError(f"Assembled scene lost geometry components: {actual} != {expected}")
            report["components"] = actual
            if not level.set_current_level_by_name(config["map"].rsplit("/", 1)[1]):
                raise RuntimeError("Benchmark camera must belong to the persistent map")
        camera_position = unreal.Vector(*config["cameraPositionCm"])
        focus = unreal.Vector(*config["focusCm"])
        camera = actors.spawn_actor_from_class(unreal.CameraActor, camera_position)
        camera.set_actor_rotation(unreal.MathLibrary.find_look_at_rotation(camera_position, focus), False)
        camera.set_editor_property("auto_activate_for_player", unreal.AutoReceiveInput.PLAYER0)
        component = camera.get_component_by_class(unreal.CameraComponent)
        component.set_field_of_view(60.0)
        component.set_editor_property("aspect_ratio", config["width"]/config["height"])
        component.set_editor_property("constrain_aspect_ratio", True)
        driver_class = unreal.load_class(None, "/Script/MapZetaNaniteBench.NaniteBenchmarkDriver")
        driver = actors.spawn_actor_from_class(driver_class, unreal.Vector())
        driver.set_editor_property("camera", camera)
        driver.set_editor_property("focus", focus)
        driver.set_editor_property("run_directory", config["captureDirectory"])
        driver.set_editor_property("warmup_seconds", config["warmupSeconds"])
        driver.set_editor_property("sample_seconds", config["sampleSeconds"])
        if not unreal.EditorLoadingAndSavingUtils.save_map(world, config["map"]):
            raise RuntimeError("Prepared map did not save")
        unreal.EditorLoadingAndSavingUtils.save_dirty_packages(True, True)
        report["status"] = "prepared-not-visually-accepted"
        save()
    except Exception:
        report.update(status="failed", error=traceback.format_exc())
        save()
        unreal.log_error(report["error"])


if __name__ == "__main__":
    argument = re.search(r"-NaniteImportConfig=(\S+)", unreal.SystemLibrary.get_command_line())
    if argument is None:
        raise RuntimeError("Missing explicit -NaniteImportConfig argument")
    config_path = pathlib.Path(argument.group(1).strip('"'))
    config = json.loads(config_path.read_text(encoding="utf-8"))
    try:
        main(config, pathlib.Path(config["preparationReport"]))
    finally:
        unreal.SystemLibrary.quit_editor()
