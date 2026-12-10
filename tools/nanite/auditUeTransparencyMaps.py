"""Reopen copied model maps in the actual UE runtime; never rebuild old inputs."""
import json
import pathlib
import re
import traceback

import unreal


def audit(config):
    level = unreal.get_editor_subsystem(unreal.LevelEditorSubsystem)
    actors = unreal.get_editor_subsystem(unreal.EditorActorSubsystem)
    editor = unreal.get_editor_subsystem(unreal.StaticMeshEditorSubsystem)
    version = unreal.SystemLibrary.get_engine_version()
    if not version.startswith('5.9.'):
        raise RuntimeError('This comparison requires the actual 5.9 runtime')
    if unreal.SystemLibrary.get_console_variable_int_value('r.Nanite.AllowTranslucency') != 1:
        raise RuntimeError('AllowTranslucency must be initialized before loading maps')
    opaque_reference = None
    for variant in config['variants']:
        output = pathlib.Path(variant['report'])
        report = {'status': 'auditing', 'engineVersion': version, 'config': variant,
                  'scope': 'Native reopening/asset audit of the independent copy;not a new import or visual acceptance'}
        try:
            if not level.load_level(variant['map']):
                raise RuntimeError('Copied assembly cannot be reopened')
            world = unreal.EditorLevelLibrary.get_editor_world()
            unreal.SystemLibrary.execute_console_command(world, 'Editor.AsyncStaticMeshCompilationFinishAll')
            opaque, glass = [], []
            for actor in actors.get_all_level_actors():
                for component in actor.get_components_by_class(unreal.StaticMeshComponent):
                    mesh = component.static_mesh
                    if mesh is None or not mesh.get_path_name().startswith(config['sourceAssetPrefix']):
                        continue
                    if component.get_num_materials() != 1:
                        raise RuntimeError('Frozen model component must have one material')
                    material = component.get_material(0)
                    translucent = material.get_editor_property('blend_mode') == unreal.BlendMode.BLEND_TRANSLUCENT
                    settings = editor.get_nanite_settings(mesh)
                    if settings.enabled != (variant['naniteGlass'] or not translucent):
                        raise RuntimeError('Geometry path differs from the frozen comparison')
                    if settings.enabled and (settings.keep_percent_triangles != 1.0 or settings.trim_relative_error != 0.0 or not mesh.has_valid_nanite_data()):
                        raise RuntimeError('Nanite source retention or built data is invalid')
                    if material.get_editor_property('shading_model') != unreal.MaterialShadingModel.MSM_UNLIT:
                        raise RuntimeError('Model-only comparison requires the real Unlit material')
                    if not material.get_editor_property('used_with_nanite'):
                        raise RuntimeError('Shared material lacks the Nanite usage permutation')
                    color = unreal.MaterialEditingLibrary.get_material_property_input_node(material, unreal.MaterialProperty.MP_EMISSIVE_COLOR).get_editor_property('constant')
                    transform = component.get_world_transform()
                    row = {'mesh': mesh.get_path_name(), 'material': material.get_path_name(),
                           'naniteEnabled': settings.enabled,
                           'twoSided': material.get_editor_property('two_sided'),
                           'rgb': [color.r, color.g, color.b],
                           'translation': [transform.translation.x, transform.translation.y, transform.translation.z],
                           'rotation': [transform.rotation.x, transform.rotation.y, transform.rotation.z, transform.rotation.w],
                           'scale': [transform.scale3d.x, transform.scale3d.y, transform.scale3d.z]}
                    if translucent:
                        alpha = unreal.MaterialEditingLibrary.get_material_property_input_node(material, unreal.MaterialProperty.MP_OPACITY).get_editor_property('r')
                        if not row['twoSided'] or abs(alpha-.35) > 1e-6:
                            raise RuntimeError('Glass lost double-sided rendering or the source alpha')
                        row['alpha'] = alpha
                        glass.append(row)
                    else:
                        if material.get_editor_property('blend_mode') != unreal.BlendMode.BLEND_OPAQUE:
                            raise RuntimeError('Unexpected surface mode in the frozen opaque group')
                        opaque.append(row)
            if len(opaque) != config['expectedOpaque'] or len(glass) != config['expectedGlass']:
                raise RuntimeError('Native assembly lost or gained model components')
            opaque.sort(key=lambda row: (row['mesh'], row['translation']))
            if opaque_reference is None:
                opaque_reference = opaque
            elif opaque != opaque_reference:
                raise RuntimeError('Opaque resources/materials/transforms changed between geometry variants')
            report.update(status='prepared-not-visually-accepted', components=len(opaque)+len(glass),
                          opaque=opaque, glass=glass, assetsResaved=False,
                          runtimeProxyAndGpuRoute='Required separately in the real D3D12 capture')
        except Exception:
            report.update(status='failed', error=traceback.format_exc())
            unreal.log_error(report['error'])
        with output.open('x', encoding='utf-8') as stream:
            json.dump(report, stream, indent=2)
            stream.write('\n')
        if report['status'] == 'failed':
            raise RuntimeError('Native model audit failed;preserve this report and stop')


if __name__ == '__main__':
    argument = re.search(r'-TransparencyMapAuditConfig=(\S+)', unreal.SystemLibrary.get_command_line())
    if argument is None:
        raise RuntimeError('Explicit -TransparencyMapAuditConfig is required')
    try:
        audit(json.loads(pathlib.Path(argument.group(1).strip('"')).read_text(encoding='utf-8-sig')))
    finally:
        unreal.SystemLibrary.quit_editor()
