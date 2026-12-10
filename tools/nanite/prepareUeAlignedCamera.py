"""Copy the existing complete model map and align its real benchmark camera; original map/assets are untouched."""
import json
import pathlib
import re
import traceback
import unreal


def main():
    match = re.search(r"-MZCameraConfig=(\S+)", unreal.SystemLibrary.get_command_line())
    config = json.loads(pathlib.Path(match.group(1)).read_text(encoding="utf-8-sig"))
    report = {"status": "running", "config": config}
    try:
        world = unreal.EditorLoadingAndSavingUtils.load_map(config["sourceMap"])
        actors = unreal.get_editor_subsystem(unreal.EditorActorSubsystem).get_all_level_actors()
        drivers = [actor for actor in actors if actor.get_class().get_name() == "NaniteBenchmarkDriver"]
        if len(drivers) != 1:
            raise RuntimeError(f"Expected one actual benchmark driver, got {len(drivers)}")
        driver = drivers[0]
        camera = driver.get_editor_property("camera")
        location = unreal.Vector(*config["cameraPositionCm"])
        focus = unreal.Vector(*config["focusCm"])
        camera.set_actor_location(location, False, False)
        camera.set_actor_rotation(unreal.MathLibrary.find_look_at_rotation(location, focus), False)
        component = camera.get_component_by_class(unreal.CameraComponent)
        component.set_field_of_view(config["horizontalFovDegrees"])
        component.set_editor_property("aspect_ratio", config["width"] / config["height"])
        component.set_editor_property("constrain_aspect_ratio", True)
        driver.set_editor_property("focus", focus)
        driver.set_editor_property("orbit_period_seconds", config["orbitPeriodSeconds"])
        driver.set_editor_property("warmup_seconds", config["warmupSeconds"])
        driver.set_editor_property("sample_seconds", config["sampleSeconds"])
        meshes = [c for actor in actors for c in actor.get_components_by_class(unreal.StaticMeshComponent) if c.static_mesh is not None]
        if len(meshes) != 197:
            raise RuntimeError(f"Full03 must retain all197 components, got {len(meshes)}")
        if not unreal.EditorLoadingAndSavingUtils.save_map(world, config["map"]):
            raise RuntimeError("Aligned map save failed")
        def vector(value):
            return [value.x, value.y, value.z]
        report.update(status="prepared-not-visually-accepted", components=len(meshes), actualCamera={
            "positionCm": vector(camera.get_actor_location()), "forward": vector(camera.get_actor_forward_vector()),
            "right": vector(camera.get_actor_right_vector()), "up": vector(camera.get_actor_up_vector()),
            "horizontalFovDegrees": component.get_editor_property("field_of_view"),
            "aspectRatio": component.get_editor_property("aspect_ratio"), "focusCm": vector(driver.get_editor_property("focus")),
            "orbitPeriodSeconds": driver.get_editor_property("orbit_period_seconds")})
    except Exception:
        report.update(status="failed", failure=traceback.format_exc())
        raise
    finally:
        pathlib.Path(config["report"]).write_text(json.dumps(report, indent=2), encoding="utf-8")


if __name__ == "__main__":
    main()
