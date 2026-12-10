"""Read back a saved geometry part after a failed editor shutdown; never rebuild it."""
import json
import pathlib
import re
import struct
import traceback
import unreal

argument = re.search(r"-NaniteImportConfig=(\S+)", unreal.SystemLibrary.get_command_line())
config = json.loads(pathlib.Path(argument.group(1).strip('"')).read_text(encoding="utf-8"))
output = pathlib.Path(config["verificationReport"])
result = {"status": "checking", "map": config["map"], "source": config["source"]}
try:
    with pathlib.Path(config["source"]).open("rb") as stream:
        header = struct.unpack("<5I", stream.read(20))
        doc = json.loads(stream.read(header[3]))
    definitions = {m["name"]: m["primitives"][0] for m in doc["meshes"]}
    level = unreal.get_editor_subsystem(unreal.LevelEditorSubsystem)
    if not level.load_level(config["map"]):
        raise RuntimeError("Saved geometry part cannot be reopened")
    editor = unreal.get_editor_subsystem(unreal.StaticMeshEditorSubsystem)
    actual, glass_triangles = {}, 0
    for actor in unreal.get_editor_subsystem(unreal.EditorActorSubsystem).get_all_level_actors():
        for component in actor.get_components_by_class(unreal.StaticMeshComponent):
            mesh = component.static_mesh
            if mesh is None:
                continue
            primitive = definitions[mesh.get_name()]
            definition = doc["materials"][primitive["material"]]
            mode = definition.get("alphaMode", "OPAQUE")
            settings = editor.get_nanite_settings(mesh)
            if settings.enabled != (mode != "BLEND") or settings.position_precision != 4:
                raise RuntimeError("Reloaded mesh lost its Nanite configuration")
            material = component.get_material(0)
            if material.get_editor_property("shading_model") != unreal.MaterialShadingModel.MSM_UNLIT or material.get_editor_property("two_sided") != definition.get("doubleSided", False):
                raise RuntimeError("Reloaded surface contract differs")
            rgba = definition.get("pbrMetallicRoughness", {}).get("baseColorFactor", [1, 1, 1, 1])
            color = unreal.MaterialEditingLibrary.get_material_property_input_node(material, unreal.MaterialProperty.MP_EMISSIVE_COLOR).get_editor_property("constant")
            if max(abs(a-b) for a,b in zip([color.r,color.g,color.b],rgba)) > 1e-6:
                raise RuntimeError("Reloaded source color differs")
            if mode == "BLEND":
                expected = doc["accessors"][primitive["indices"]]["count"]//3
                if mesh.get_num_triangles(0) != expected:
                    raise RuntimeError("Reloaded glass triangle count differs")
                alpha = unreal.MaterialEditingLibrary.get_material_property_input_node(material, unreal.MaterialProperty.MP_OPACITY).get_editor_property("r")
                if abs(alpha-rgba[3]) > 1e-6:
                    raise RuntimeError("Reloaded glass opacity differs")
                glass_triangles += expected
            elif not material.get_editor_property("used_with_nanite"):
                raise RuntimeError("Reloaded Nanite material has no valid usage")
            actual[mesh.get_name()] = actual.get(mesh.get_name(), 0)+1
    if set(actual) != set(definitions) or any(count != 1 for count in actual.values()):
        raise RuntimeError("Reloaded part has missing or duplicate geometry")
    result.update(status="saved-part-reopened-and-verified", components=len(actual), glassTriangles=glass_triangles, priorProcessFailureRetained=True)
except Exception:
    result.update(status="failed", error=traceback.format_exc())
    unreal.log_error(result["error"])
finally:
    with output.open("x", encoding="utf-8") as stream:
        json.dump(result, stream, indent=2)
    unreal.SystemLibrary.quit_editor()
