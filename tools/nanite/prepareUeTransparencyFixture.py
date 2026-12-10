"""Prepare real UE mesh/material fixtures with independent opaque blend references."""
import json
import pathlib
import re
import sys
import traceback

import unreal

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
from prepareUeChinaZun import create_materials


def _spawn_plane(actors, mesh, material, position, scale, flipped, label):
    """Spawn an actual static-mesh component; both geometry paths use this same placement."""
    actor = actors.spawn_actor_from_class(unreal.StaticMeshActor, unreal.Vector(*position))
    actor.set_actor_label(label)
    actor.static_mesh_component.set_static_mesh(mesh)
    actor.static_mesh_component.set_material(0, material)
    actor.set_actor_scale3d(unreal.Vector(*scale))
    if flipped:
        actor.set_actor_rotation(unreal.Rotator(180, 0, 0), False)
    return actor


def main(config):
    """Create ordinary/Nanite maps with single, layered and back-facing transparent panels."""
    report_path = pathlib.Path(config['report'])
    report = {'status':'starting', 'config':config, 'scope':'Native transparent correctness only;not model FPS'}
    try:
        library = unreal.EditorAssetLibrary
        editor = unreal.get_editor_subsystem(unreal.StaticMeshEditorSubsystem)
        level = unreal.get_editor_subsystem(unreal.LevelEditorSubsystem)
        actors = unreal.get_editor_subsystem(unreal.EditorActorSubsystem)
        if library.does_directory_exist(config['assetFolder']):
            raise RuntimeError('Use an independent fixture asset folder;preserve prior inputs')
        source = library.load_asset('/Engine/BasicShapes/Plane.Plane')
        if source is None:
            raise RuntimeError('The actual Engine BasicShapes Plane asset is required')
        background = [.2, .2, .2]
        cases = [
            {'name':'single', 'layers':[[1,0,0,.35]], 'flipped':False},
            {'name':'stack', 'layers':[[1,0,0,.25],[0,1,0,.5],[0,0,1,.75]], 'flipped':False},
            {'name':'backFaces', 'layers':[[1,0,0,.25],[0,1,0,.5],[0,0,1,.75]], 'flipped':True},
        ]
        definitions = [{'alphaMode':'OPAQUE', 'doubleSided':True, 'pbrMetallicRoughness':{'baseColorFactor':background+[1]}}]
        for case in cases:
            expected = list(background)
            case['materialIndices'] = []
            # Independent analytic source-over in linear color, ordered back to front.
            for rgba in case['layers']:
                expected = [rgba[channel]*rgba[3]+expected[channel]*(1-rgba[3]) for channel in range(3)]
                case['materialIndices'].append(len(definitions))
                definitions.append({'alphaMode':'BLEND', 'doubleSided':True, 'pbrMetallicRoughness':{'baseColorFactor':rgba}})
            case['expectedLinear'] = expected
            case['referenceIndex'] = len(definitions)
            definitions.append({'alphaMode':'OPAQUE', 'doubleSided':True, 'pbrMetallicRoughness':{'baseColorFactor':expected+[1]}})
        materials = create_materials(definitions, config['assetFolder']+'/Materials')
        for material in materials:
            unreal.MaterialEditingLibrary.set_material_usage(material, unreal.MaterialUsage.MATUSAGE_NANITE)
            unreal.MaterialEditingLibrary.recompile_material(material)
            library.save_loaded_asset(material, only_if_is_dirty=False)
        meshes = {}
        for name, enabled in [('ordinary',False),('nanite',True)]:
            mesh = library.duplicate_asset(source.get_path_name(), config['assetFolder']+'/'+name+'Plane')
            if mesh is None:
                raise RuntimeError('Fixture plane duplication failed')
            mesh.set_material(0, materials[cases[0]['materialIndices'][0]])
            settings = editor.get_nanite_settings(mesh)
            settings.enabled = enabled
            settings.keep_percent_triangles = 1.0
            settings.trim_relative_error = 0.0
            editor.set_nanite_settings(mesh, settings, True)
            library.save_loaded_asset(mesh, only_if_is_dirty=False)
            meshes[name] = mesh
        extent = meshes['ordinary'].get_bounds().box_extent
        scale = [80/(2*extent.x),80/(2*extent.y),1]
        ortho_width = 800
        pixels_per_cm = config['width']/ortho_width
        report['maps'] = []
        for geometry in ['ordinary','nanite']:
            map_path = config['mapPrefix']+'_'+geometry
            if not level.new_level(map_path):
                raise RuntimeError('Unable to create an independent native fixture map')
            world = unreal.EditorLevelLibrary.get_editor_world()
            _spawn_plane(actors,meshes['ordinary'],materials[0],[0,0,-10],[1000/(2*extent.x),1000/(2*extent.y),1],False,'Fixture_Background')
            samples = []
            for index,case in enumerate(cases):
                x = (index-1)*150
                for layer, material_index in enumerate(case['materialIndices']):
                    _spawn_plane(actors,meshes[geometry],materials[material_index],[x,-150,layer+1],scale,case['flipped'],'Fixture_Glass_'+case['name']+'_'+str(layer))
                _spawn_plane(actors,meshes['ordinary'],materials[case['referenceIndex']],[x,150,0],scale,False,'Fixture_Reference_'+case['name'])
                # This fixed downward camera has right=+Y and up=+X. Record
                # interior pixel centers rather than searching the image for colors.
                samples.append({
                    'case':case['name'],
                    'actualWorldCm':[x,-150,1],
                    'referenceWorldCm':[x,150,0],
                    'actualPixel':[config['width']/2-150*pixels_per_cm,config['height']/2-x*pixels_per_cm],
                    'referencePixel':[config['width']/2+150*pixels_per_cm,config['height']/2-x*pixels_per_cm],
                    'expectedLinear':case['expectedLinear'],
                })
            position = unreal.Vector(0,0,1000)
            camera = actors.spawn_actor_from_class(unreal.CameraActor,position)
            camera.set_actor_rotation(unreal.MathLibrary.find_look_at_rotation(position,unreal.Vector()),False)
            camera.set_editor_property('auto_activate_for_player',unreal.AutoReceiveInput.PLAYER0)
            component = camera.get_component_by_class(unreal.CameraComponent)
            component.set_projection_mode(unreal.CameraProjectionMode.ORTHOGRAPHIC)
            component.set_ortho_width(ortho_width)
            component.set_editor_property('aspect_ratio',config['width']/config['height'])
            component.set_editor_property('constrain_aspect_ratio',True)
            driver_class = unreal.load_class(None,'/Script/MapZetaNaniteBench.NaniteBenchmarkDriver')
            driver = actors.spawn_actor_from_class(driver_class,unreal.Vector())
            driver.set_editor_property('camera',camera)
            driver.set_editor_property('focus',unreal.Vector())
            driver.set_editor_property('run_directory',config['captureRoot']+'/'+geometry)
            driver.set_editor_property('warmup_seconds',2.0)
            driver.set_editor_property('sample_seconds',.25)
            unreal.SystemLibrary.execute_console_command(world,'Editor.AsyncStaticMeshCompilationFinishAll')
            if not unreal.EditorLoadingAndSavingUtils.save_map(world,map_path):
                raise RuntimeError('Unable to save the actual fixture world')
            unreal.EditorLoadingAndSavingUtils.save_dirty_packages(True,True)
            report['maps'].append({'geometry':geometry,'map':map_path,'glassComponents':7,'opaqueComponents':4,'samples':samples})
        report['status'] = 'prepared-awaiting-native-render-validation'
        report['referenceContract'] = 'Opaque analytic-color panels share the output transform with actual blended panels;compare interior pixels,not gamma-assumed constants'
        report['backgroundPixel'] = [config['width']*.9,config['height']*.5]
    except Exception:
        report.update(status='failed',error=traceback.format_exc())
        unreal.log_error(report['error'])
    report_path.write_text(json.dumps(report,indent=2)+'\n',encoding='utf-8')


if __name__ == '__main__':
    match = re.search(r'-TransparencyFixtureConfig=(\S+)',unreal.SystemLibrary.get_command_line())
    if match is None:
        raise RuntimeError('Explicit -TransparencyFixtureConfig is required')
    try:
        main(json.loads(pathlib.Path(match.group(1).strip('"')).read_text(encoding='utf-8-sig')))
    finally:
        unreal.SystemLibrary.quit_editor()
