"""Create paired glass-batching maps while reusing the same opaque Nanite assets.

This runs inside UE Python. Existing maps and meshes are read-only inputs;
new reference maps and the candidate glass import have distinct package paths.
It does not implement the UE/Web shared streaming format.
"""
import json
import pathlib
import re
import sys
import traceback

import unreal

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import prepareUeChinaZun


def collect_source(config):
    level = unreal.get_editor_subsystem(unreal.LevelEditorSubsystem)
    if not level.load_level(config["sourceMap"]):
        raise RuntimeError("Cannot open the frozen source map")
    groups = {"opaque": [], "glass": []}
    for actor in unreal.get_editor_subsystem(unreal.EditorActorSubsystem).get_all_level_actors():
        for component in actor.get_components_by_class(unreal.StaticMeshComponent):
            mesh = component.static_mesh
            # Camera/editor helper components are outside the prepared input.
            if mesh is None or not mesh.get_path_name().startswith(config["sourceAssetPrefix"]):
                continue
            materials = [component.get_material(i) for i in range(component.get_num_materials())]
            glass = materials[0].get_editor_property("blend_mode") == unreal.BlendMode.BLEND_TRANSLUCENT
            groups["glass" if glass else "opaque"].append({
                "mesh": mesh, "materials": materials,
                "transform": component.get_world_transform(),
                "mobility": component.get_editor_property("mobility"),
                "castShadow": component.get_editor_property("cast_shadow"),
            })
    if len(groups["opaque"]) != config["expectedOpaque"] or len(groups["glass"]) != config["expectedGlass"]:
        raise RuntimeError("Source map does not match the frozen geometry counts")
    return groups


def descriptor(record):
    transform = record["transform"]
    return {
        "mesh": record["mesh"].get_path_name(),
        "materials": [m.get_path_name() for m in record["materials"]],
        "translation": [transform.translation.x, transform.translation.y, transform.translation.z],
        "rotation": [transform.rotation.x, transform.rotation.y, transform.rotation.z, transform.rotation.w],
        "scale": [transform.scale3d.x, transform.scale3d.y, transform.scale3d.z],
        "mobility": str(record["mobility"]), "castShadow": record["castShadow"],
    }


def save_reference_part(records, path, report_path):
    level = unreal.get_editor_subsystem(unreal.LevelEditorSubsystem)
    actors = unreal.get_editor_subsystem(unreal.EditorActorSubsystem)
    if unreal.EditorAssetLibrary.does_asset_exist(path):
        raise RuntimeError("Reference part already exists; do not overwrite it")
    if not level.new_level(path):
        raise RuntimeError("Cannot create the reference part")
    for record in records:
        actor = actors.spawn_actor_from_class(unreal.StaticMeshActor, unreal.Vector())
        component = actor.get_component_by_class(unreal.StaticMeshComponent)
        component.set_mobility(record["mobility"])
        component.set_static_mesh(record["mesh"])
        for index, material in enumerate(record["materials"]):
            component.set_material(index, material)
        component.set_editor_property("cast_shadow", record["castShadow"])
        actor.set_actor_transform(record["transform"], False, True)
    world = unreal.EditorLevelLibrary.get_editor_world()
    if not unreal.EditorLoadingAndSavingUtils.save_map(world, path):
        raise RuntimeError("Reference part did not save")
    report = {"status": "prepared-geometry-part", "config": {"map": path}, "components": len(records), "reusedExistingMeshes": True, "sourceComponents": [descriptor(r) for r in records]}
    pathlib.Path(report_path).write_text(json.dumps(report, indent=2), encoding="utf-8")


def main(config, report_path):
    report = {"status": "collecting-source", "config": config}
    def save():
        report_path.write_text(json.dumps(report, indent=2), encoding="utf-8")
    save()
    try:
        groups = collect_source(config)
        source = {kind: [descriptor(r) for r in rows] for kind, rows in groups.items()}
        pathlib.Path(config["sourceDescriptorReport"]).write_text(json.dumps(source, indent=2), encoding="utf-8")
        save_reference_part(groups["opaque"], config["opaqueMap"], config["opaqueReport"])
        save_reference_part(groups["glass"], config["baselineGlassMap"], config["baselineGlassReport"])
        report["status"] = "importing-candidate-glass"
        save()
        candidate = config["candidateGlass"]
        prepareUeChinaZun.main(candidate, pathlib.Path(candidate["preparationReport"]))
        candidate_report = json.loads(pathlib.Path(candidate["preparationReport"]).read_text(encoding="utf-8"))
        if candidate_report["status"] != "prepared-geometry-part" or candidate_report["components"] != config["expectedCandidateGlass"] or candidate_report["glassTriangles"] != config["expectedGlassTriangles"]:
            raise RuntimeError("Candidate glass import did not preserve its frozen counts")
        report["status"] = "assembling-pair"
        save()
        for variant in config["assemblies"]:
            prepareUeChinaZun.main(variant, pathlib.Path(variant["preparationReport"]))
            assembled = json.loads(pathlib.Path(variant["preparationReport"]).read_text(encoding="utf-8"))
            if assembled["status"] != "prepared-not-visually-accepted":
                raise RuntimeError("Pair assembly did not complete")
        report.update(status="paired-maps-prepared-not-rendering-accepted", opaqueComponents=len(groups["opaque"]), baselineGlassComponents=len(groups["glass"]), candidateGlassComponents=candidate_report["components"], opaqueGeometryRebuilt=False)
        save()
    except Exception:
        report.update(status="failed", error=traceback.format_exc())
        save()
        unreal.log_error(report["error"])


if __name__ == "__main__":
    argument = re.search(r"-NaniteBatchConfig=(\S+)", unreal.SystemLibrary.get_command_line())
    if argument is None:
        raise RuntimeError("Missing -NaniteBatchConfig")
    config_path = pathlib.Path(argument.group(1).strip('"'))
    config = json.loads(config_path.read_text(encoding="utf-8"))
    try:
        main(config, pathlib.Path(config["report"]))
    finally:
        unreal.SystemLibrary.quit_editor()
