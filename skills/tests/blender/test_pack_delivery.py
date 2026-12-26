"""game-ready-characters, character-production, secondary-motion, facial-animation and mechanical-rigging."""
import math
import re

import bpy
import pack_fixtures as pf
from run_all import TMP, skill_module


def test_game_skeleton_keeps_the_motion_and_reads_back():
    pf.hero_game()
    made = pf.run_script("game-ready-characters", "make_game_rig.py", pf.hero_walk(), "--out", "hero_game2.blend",
                         "--glb", "hero2.glb", "--loops", "walk", "--report", "hero_game.json")
    assert pf.number(r"skin differs from the production rig by ([\d.]+)% of height at most", made) < 0.5, made[-800:]
    assert pf.number(r"READ BACK hero2\.glb: all clips present, joints within ([\d.]+)% of height", made) < 0.1
    report = pf.read_json(TMP / "hero_game.json")
    assert report["stop"] == [] and report["joints"][0] == "root" and len(report["joints"]) == 53, report["joints"][:3]
    assert not [name for name in report["joints"] if name.startswith(("CTL-", "MCH-", "TGT-"))], "controls stay behind"
    checked = pf.run_python("game-ready-characters", "check_glb.py", TMP / "hero2.glb", "--loops", "walk",
                            "--json", "hero_glb.json")
    assert "0 STOP, 0 FIX" in checked, checked[-600:]
    facts = pf.read_json(TMP / "hero_glb.json")
    assert facts["joints"] == [53] and 1.7 < facts["height"] < 2.0 and abs(facts["floor"]) < 1e-3, facts


def test_game_file_goes_through_the_engine_export_presets():
    """Where game-ready-characters hands over to game-engine-asset-export: same skeleton, clip intact."""
    pf.load(pf.hero_game())
    skeleton = next(o for o in bpy.data.objects if o.type == "ARMATURE")
    export = skill_module("game-engine-asset-export", "export_asset")
    made = export.run(preset="gltf", objects=[skeleton.name], out=str(TMP / "hero_engine.glb"))
    summary = made["files"][0]["summary"]
    assert summary["animation_names"] == ["walk.001"] and summary["skins"] == 1 and summary["tris"] > 5000, summary


def test_check_glb_names_a_loop_that_does_not_close():
    def build(path):
        pf.load(pf.hero_rig())
        rig = bpy.data.objects["Hero"]
        chest = rig.pose.bones["CTL-chest"]
        chest.rotation_mode = "XYZ"
        for frame, angle in ((1, 0.0), (12, 0.5), (24, 0.1)):  # ends 6 degrees away from where it starts
            chest.rotation_euler = (angle, 0, 0)
            chest.keyframe_insert("rotation_euler", frame=frame)
        rig.animation_data.action.name = "sway"
        bpy.context.scene.frame_start, bpy.context.scene.frame_end = 1, 24
        pf.save(path)
    sway = pf.cached("sway.blend", build)
    probe = pf.run_script("character-animation", "anim_probe.py", sway, "--loop")
    assert "the loop hitches at the seam" in probe, probe[-400:]
    pf.run_script("game-ready-characters", "make_game_rig.py", sway, "--out", "sway_game.blend", "--glb", "sway.glb")
    open_loop = pf.run_python("game-ready-characters", "check_glb.py", TMP / "sway.glb", "--loops", "sway")
    assert "sway: the last key is not the first pose" in open_loop and "0 STOP, 1 FIX" in open_loop, open_loop[-600:]
    closed = pf.run_script("game-ready-characters", "make_game_rig.py", sway, "--out", "sway_closed.blend",
                           "--glb", "sway_closed.glb", "--loops", "sway")
    assert pf.number(r"production rig by ([\d.]+)% of height at most", closed) > 1, "closing a loop moves the skin, and says so"
    assert "0 STOP, 0 FIX" in pf.run_python("game-ready-characters", "check_glb.py", TMP / "sway_closed.glb", "--loops", "sway")


def test_lods_shed_triangles_and_joints_within_the_stated_error():
    out = pf.run_script("game-ready-characters", "make_lods.py", pf.hero_game(), "--out", "hero_lods.blend",
                        "--report", "hero_lods.json", "--glb-prefix", "lod/hero")
    levels = pf.read_json(TMP / "hero_lods.json")
    assert [level["level"] for level in levels] == [0, 1, 2, 3] and "SAVED lod/hero_LOD0..3.glb" in out
    triangles, joints = [level["triangles"] for level in levels], [level["joints"] for level in levels]
    assert triangles == sorted(triangles, reverse=True) and triangles[3] < 0.2 * triangles[0], triangles
    assert joints == sorted(joints, reverse=True) and joints[3] < joints[0], joints
    assert all(float(level["worst"]) < 0.08 for level in levels), [level["worst"] for level in levels]
    assert all((TMP / "lod" / f"hero_LOD{level}.glb").stat().st_size > 5000 for level in range(4))


def test_colliders_cover_the_skin_and_ragdoll_joints_have_limits():
    hit = pf.run_script("game-ready-characters", "make_colliders.py", pf.hero_game(), "--json", "hero_hit.json",
                        "--style", "hitbox")
    assert pf.number(r"(\d+)% of the skin lies in or within", hit) >= 90, hit[-500:]
    doll = pf.run_script("game-ready-characters", "make_colliders.py", pf.hero_game(), "--json", "hero_ragdoll.json",
                         "--style", "ragdoll", "--mass", "75")
    assert "overlaps at rest: none. Mass 75.0" in doll and "hinge, 0 to" in doll, doll[-700:]
    shapes = pf.read_json(TMP / "hero_ragdoll.json")["shapes"]
    by_joint = {shape["joint"]: shape for shape in shapes}
    assert by_joint["mixamorig:Hips"]["parent"] is None and by_joint["mixamorig:LeftLeg"]["type"] == "capsule"
    assert abs(sum(shape["mass"] for shape in shapes) - 75) < 0.5, "the masses add up to what was asked for"


def test_clip_list_brief_and_ship_verdict():
    pf.hero_game()
    listed = pf.run_python("character-production", "clips.py", "--list")
    assert "platformer" in listed and "fighting" in listed, listed[-600:]
    brief = pf.run_python("character-production", "clips.py", "platformer")
    assert "idle" in brief and "jump" in brief, brief[-600:]
    have = pf.run_python("character-production", "clips.py", "platformer", TMP / "hero.glb", "--csv", "hero_todo.csv",
                         expect=1)  # one clip of a dozen: the missing ones are the answer, and exit 1
    assert re.search(r"walk\b.*\bwalk", have) and "missing" in have.lower(), have[-900:]
    assert "idle" in (TMP / "hero_todo.csv").read_text(encoding="utf-8")
    verdict = pf.run_script("character-production", "ship_check.py", pf.hero_game(), "--glb", "hero.glb",
                            "--loops", "walk", "--json", "hero_ship.json", expect=1)
    report = pf.read_json(TMP / "hero_ship.json")
    assert "FIX FIRST" in verdict and report["verdict"] == "FIX FIRST", verdict[-900:]
    assert [row[0] for row in report["rows"]] == ["mesh", "skin", "rig", "motion", "export"], report["rows"]
    assert report["missing"] == [], "every checker of the neighbouring skills is found and run; a face has none here"
    assert any("too few loops" in finding[2] for finding in report["findings"]), "the verdict names what to repair"


def test_spring_bones_swing_a_tail_into_a_closed_loop():
    out = pf.run_script("secondary-motion", "spring_bones.py", pf.cached("critter.blend", pf.critter), "critter_tail.blend",
                        "--chains", "Tail_01", "--kind", "tail", "--loop")
    assert "1 chains, 4 bones" in out and 5 < pf.number(r"swings up to (\d+) deg away from the pose", out) < 120
    assert pf.number(r"first and last frame now differ by ([\d.]+)%", out) < 0.01, out[-600:]
    pf.load(TMP / "critter_tail.blend")
    rig = bpy.data.objects["Critter"]
    curves = rig.animation_data.action.layers[0].strips[0].channelbags[0].fcurves
    assert any("Tail_04" in curve.data_path for curve in curves), "the swing is baked to keys, with no simulation left"
    assert not [c for bone in rig.pose.bones for c in bone.constraints], "nothing an engine cannot play"


def test_cloth_is_baked_to_bones_and_a_wall_breaks_into_them():
    def cape(path):
        bpy.ops.mesh.primitive_grid_add(x_subdivisions=12, y_subdivisions=14, size=1, location=(0, 0, 1.2),
                                        rotation=(math.pi / 2, 0, 0))
        cloth = bpy.context.object
        cloth.name = "Cape"
        bpy.ops.object.transform_apply(rotation=True)
        for frame, x in ((1, 0), (10, 0.4), (20, -0.4), (30, 0)):
            cloth.location.x = x
            cloth.keyframe_insert("location", frame=frame)
        bpy.context.scene.frame_start, bpy.context.scene.frame_end = 1, 30
        pf.save(path)

    def wall(path):
        bpy.ops.mesh.primitive_cube_add(size=1, location=(0, 0, 1))
        bpy.context.object.name, bpy.context.object.scale = "Wall", (2, 0.3, 2)
        bpy.ops.object.transform_apply(scale=True)
        bpy.ops.mesh.primitive_plane_add(size=20)
        bpy.context.object.name = "Floor"
        pf.save(path)

    baked = pf.run_script("secondary-motion", "cloth_to_bones.py", pf.cached("cape.blend", cape), "cape_bones.blend",
                          "--mesh", "Cape", "--cloth", "cotton", "--pin", "top:0.06", "--range", "1,30", "--try", "4,8")
    assert "CLOTH Cape_skin: 8 bones, up to 4 a vertex" in baked, baked[-600:]
    assert pf.number(r"finished mesh differs from the simulation by ([\d.]+)% at worst", baked) < 4
    assert pf.number(r"4 bones: error ([\d.]+)%", baked) > pf.number(r"8 bones: error ([\d.]+)%", baked)
    pf.load(TMP / "cape_bones.blend")
    skin = bpy.data.objects["Cape_skin"]
    assert [m.type for m in skin.modifiers] == ["ARMATURE"], "no cloth modifier travels with the result"
    broken = pf.run_script("secondary-motion", "break_apart.py", pf.cached("wall.blend", wall), "wall_broken.blend",
                           "--object", "Wall", "--pieces", "8", "--at", "0,-0.15,1.0", "--push", "4", "--on", "Floor",
                           "--frames", "30")
    assert abs(pf.number(r"8 pieces, volume kept ([\d.]+)%", broken) - 100) < 0.5 and "0 not closed" in broken
    assert "PACKED Wall_broken: 8 pieces, 8 bones that move" in broken, broken[-600:]
    assert pf.number(r"deepest through Floor: ([\d.]+)% of the size", broken) < 1


def test_face_shapes_are_mapped_audited_split_and_spoken():
    head = pf.cached("face.blend", pf.face)
    mapped = pf.run_script("facial-animation", "facemap.py", head, "--out", "face_map.json")
    assert "Face: 16 shapes, 15 of the 52 ARKit movements" in mapped and "cheekPuff" in mapped, mapped[-900:]
    audit = pf.run_script("facial-animation", "face_audit.py", head, "--json", "face_audit.json")
    assert "0 FIX" in audit and "on in the neutral" not in audit, audit[-900:]
    split = pf.run_script("facial-animation", "split_shapes.py", head, "face_split.blend", "--split", "Smile")
    assert pf.number(r"Smile_L \+ Smile_R = Smile to ([\d.e+-]+) of the head", split) < 1e-5, split[-400:]
    line = pf.pack_copy() / "facial-animation" / "assets" / "example_line.json"
    spoken = pf.run_script("facial-animation", "lipsync.py", head, "face_talk.blend", line)
    assert pf.number(r"LIPS \w+: (\d+) sounds", spoken) == 57 and pf.number(r"(\d+) shapes, \d+ keys", spoken) >= 8
    alive = pf.run_script("facial-animation", "face_life.py", "face_talk.blend", "face_alive.blend", "--seconds", "3",
                          "--timing", line)
    assert pf.number(r"(\d+) blinks", alive) >= 1 and "nothing turns the eyes" in alive, alive[-500:]
    pf.load(TMP / "face_talk.blend")
    keys = bpy.data.objects["Face"].data.shape_keys
    curves = keys.animation_data.action.layers[0].strips[0].channelbags[0].fcurves
    jaw = next(curve for curve in curves if 'key_blocks["jawOpen"]' in curve.data_path)
    values = [point.co[1] for point in jaw.keyframe_points]
    assert max(values) > 0.3 and min(values) < 0.05, "the jaw opens for vowels and shuts for m, b and p"
    pf.load(TMP / "face_split.blend")
    assert {"Smile_L", "Smile_R"} <= set(bpy.data.objects["Face"].data.shape_keys.key_blocks.keys())


def test_machines_are_found_wired_proven_and_driven():
    pf.run_script("mechanical-rigging", "demo_machines.py", "machines")
    found = pf.run_script("mechanical-rigging", "find_pivots.py", "machines/machines.blend", "--json", "pivots.json")
    parts = pf.read_json(TMP / "pivots.json")["parts"]
    assert {"Door", "Frame", "Handle"} <= set(parts) and "Door" in found, found[-600:]
    for machine in ("door", "truck", "digger", "engine", "gears", "track"):
        pf.run_script("mechanical-rigging", "build_mechanism.py", "machines/machines.blend", f"machines/{machine}.json",
                      f"{machine}.blend")
        proof = pf.run_script("mechanical-rigging", "test_mechanism.py", f"{machine}.blend", "--json", f"{machine}_test.json")
        checks = pf.read_json(TMP / f"{machine}_test.json")["checks"]
        assert len(checks) >= 3 and all(passed for _name, passed, _detail in checks), (machine, checks)
        assert f"{len(checks)} of {len(checks)} checks pass" in proof, proof[-300:]
    driven = pf.run_script("mechanical-rigging", "drive_vehicle.py", "truck.blend", "truck_drive.blend",
                           "--points", "0,0; 0,-14; 11,-24; 25,-24", "--speed", "0:0, 2:9, 3.5:9, 4.5:4")
    assert pf.number(r"slip per frame at most ([\d.]+) thousandths of a unit", driven) < 10, driven[-600:]
    assert pf.number(r"wheels off the ground by at most ([\d.]+)", driven) < 0.001 and "109 frames" in driven
