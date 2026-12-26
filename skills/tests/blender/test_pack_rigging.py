"""character-rigging and skin-deformation: the pack's command-line scripts on generated characters."""
import math
import re

import bpy
import fixtures as fx
import pack_fixtures as pf
from run_all import TMP, fresh


def test_bonemap_runs_in_blender_and_recognises_mixamo_names():
    out = pf.run_script("character-rigging", "bonemap.py", pf.hero(), "--out", "hero_map.json")
    roles = pf.read_json(TMP / "hero_map.json")
    assert roles["forearm.L"] == "mixamorig:LeftForeArm" and roles["shin.R"] == "mixamorig:RightLeg", roles
    assert roles["spine"] == ["mixamorig:Spine", "mixamorig:Spine1", "mixamorig:Spine2"], roles["spine"]
    assert sorted(roles["fingers.L"]) == ["index", "middle", "pinky", "ring", "thumb"], roles["fingers.L"]
    assert "mapped 52 of 52 bones" in out, out[-400:]


def test_rig_audit_finds_a_sideways_knee_and_fix_joints_repairs_it():
    def build(path):  # the left knee stands 6 cm to the side of the line from hip to ankle
        pf.humanoid(name="Crooked", extra={
            "LeftUpLeg": ((0.10, 0, 1.00), (0.16, -0.02, 0.53), "Hips", 0.075),
            "LeftLeg": ((0.16, -0.02, 0.53), (0.10, 0, 0.08), "LeftUpLeg", 0.055)})
        pf.save(path)
    crooked = pf.cached("crooked.blend", build)
    before = pf.run_script("character-rigging", "rig_audit.py", crooked)
    assert pf.number(r"knee\.L folds (\d+) deg away", before) > 45 and "0 STOP, 1 FIX" in before, before[-800:]
    moved = pf.run_script("character-rigging", "fix_joints.py", crooked, "straight.blend")
    assert "1 joints moved" in moved and "MOVE  knee.L" in moved, moved[-600:]
    after = pf.run_script("character-rigging", "rig_audit.py", "straight.blend")
    assert "0 STOP, 0 FIX" in after, after[-800:]


def test_bind_audit_repair_and_range_of_motion():
    skin = pf.hero_skin()
    bound = (TMP / "hero_bound.blend").read_bytes()
    audit = pf.run_script("skin-deformation", "skin_audit.py", "hero_bound.blend")
    assert "(max 4)" in audit and "0 STOP" in audit, audit[-800:]
    assert "pulls the other side of the body" in audit, "the audit names what skin_fix.py --sides repairs"
    assert "0 STOP, 0 FIX" in pf.run_script("skin-deformation", "skin_audit.py", skin)
    assert (TMP / "hero_bound.blend").read_bytes() == bound, "an audit must not write its input"
    rom = pf.run_script("skin-deformation", "rom_test.py", skin, "--save", "hero_rom.blend")
    # linear skinning keeps cos(angle / 2) of the thickness: about 71 % at a right angle, whatever the weights
    assert 60 <= pf.number(r"elbow\.L 90 +(\d+)%", rom) <= 90, rom[-1500:]
    assert pf.number(r"elbow\.L 135 +(\d+)%", rom) < pf.number(r"elbow\.L 90 +(\d+)%", rom)
    pf.load(TMP / "hero_rom.blend")
    assert bpy.data.objects["Hero"].animation_data.action, "the saved file holds the poses as frames"


def test_topology_audit_reads_a_bound_mesh_only():
    unbound = pf.run_script("skin-deformation", "topology_audit.py", pf.hero(), expect=1)
    assert "No skinned mesh" in unbound, unbound[-400:]
    pf.hero_skin()
    report = pf.run_script("skin-deformation", "topology_audit.py", "hero_bound.blend")
    assert "too few loops for the angle" in report and "elbow.L" in report, "a voxel body has few loops at the elbow"
    assert pf.number(r"knee\.L +Hero_Body +([\d.]+)", report) > 1


def test_bind_tiny_and_huge_rigs_get_real_weights():
    """Heat weighting fails at millimetre and kilometre sizes; bind_mesh.py binds at the size of a person."""
    for scale in (0.001, 1000):
        body, rig = fx.simple_character()
        for modifier in list(body.modifiers):
            body.modifiers.remove(modifier)
        body.vertex_groups.clear()
        body.parent = None
        rig.scale = body.scale = (scale,) * 3
        pf.save(TMP / "scaled.blend")
        out = pf.run_script("skin-deformation", "bind_mesh.py", "scaled.blend", "scaled_bound.blend")
        assert "leave 0.0% of the vertices empty" in out, out[-400:]
        pf.load(TMP / "scaled_bound.blend")
        body, rig = bpy.data.objects["Char"], bpy.data.objects["CharRig"]
        assert max(abs(s - scale) for s in rig.matrix_world.to_scale()) < 1e-3 * scale, "the armature is put back"
        assert max(abs(s - scale) for s in body.matrix_world.to_scale()) < 1e-3 * scale, "and the mesh with it"
        names = {group.index: group.name for group in body.vertex_groups}
        vertex = next(v for v in body.data.vertices if abs(v.co.z - 1.32) < 0.1)
        assert {names[g.group] for g in vertex.groups if g.weight > 0.05} == {"spine", "chest"}, scale
        fresh()


def test_twist_joints_and_correctives_give_volume_back():
    skin = pf.hero_skin()
    twist = pf.run_script("skin-deformation", "twist_bones.py", skin, "hero_twist.blend", "--limbs", "forearm", "--count", "2")
    assert "mixamorig:LeftForeArm_twist_02 at 1.00" in twist, twist[-500:]
    fitted = pf.run_script("skin-deformation", "bake_corrective.py", skin, "hero_corrective.blend", "--joints", "elbow")
    kept = [(float(a), float(b)) for a, b in re.findall(r"140 deg +(\d+)% -> +(\d+)%", fitted)]
    assert len(kept) == 2 and all(after > before + 15 and after >= 85 for before, after in kept), fitted[-900:]
    assert pf.number(r"rest shape moved by ([\d.e+-]+)", fitted) < 1e-5, "a corrective must leave the rest shape alone"
    pf.load(TMP / "hero_twist.blend")
    rig = bpy.data.objects["Hero"]
    joint = rig.pose.bones["mixamorig:LeftForeArm_twist_01"]
    assert rig.data.bones[joint.name].use_deform and joint.name in bpy.data.objects["Hero_Body"].vertex_groups
    assert any(joint.name in curve.data_path for curve in rig.animation_data.drivers), "wired to the roll of the hand"
    pf.load(TMP / "hero_corrective.blend")
    keys = bpy.data.objects["Hero_Body"].data.shape_keys
    assert keys and len(keys.key_blocks) > 2 and keys.animation_data.drivers, "correctives are driven shape keys"


def test_control_rig_passes_its_behaviour_test():
    report = pf.run_script("character-rigging", "test_control_rig.py", pf.hero_rig(), "--json", "hero_rig_test.json")
    checks = pf.read_json(TMP / "hero_rig_test.json")
    assert len(checks) >= 45 and all(check["pass"] for check in checks), [c for c in checks if not c["pass"]]
    assert "no dependency cycle" in {check["test"] for check in checks} and "tests pass" in report
    pf.load(pf.hero_rig())
    rig = bpy.data.objects["Hero"]
    deform = [bone.name for bone in rig.data.bones if bone.use_deform]
    assert len(deform) == 52 and all(name.startswith("mixamorig:") for name in deform), "the skeleton stays what it was"
    assert {"CTL-root", "CTL-foot.ik.L", "CTL-hand.fk.R", "CTL-fist.L", "CTL-settings"} <= set(rig.pose.bones.keys())


def test_control_rig_shares_roll_with_twist_bones_inside_the_chain():
    """Forearm, forearm twist, hand in one chain (as DAZ and Rigify deform chains have it): the twist bone must take
    its share of the hand's roll without depending on the hand, which is its own child."""
    def build(path):
        extra = {}
        for side, sign in (("Left", 1), ("Right", -1)):
            extra[f"{side}ForeArm"] = ((sign * 0.45, 0.02, 1.46), (sign * 0.58, 0.01, 1.46), f"{side}Arm", 0.04)
            extra[f"{side}ForeArmTwist"] = ((sign * 0.58, 0.01, 1.46), (sign * 0.71, 0, 1.46), f"{side}ForeArm", 0.04)
            extra[f"{side}Hand"] = ((sign * 0.71, 0, 1.46), (sign * 0.81, 0, 1.46), f"{side}ForeArmTwist", 0.035)
        _rig, body = pf.humanoid(name="Chain", prefix="", fingers=False, extra=extra)
        bpy.data.objects.remove(body)
        pf.save(path)
    skeleton = pf.cached("chain.blend", build)
    assert '"LeftForeArm": [\n   "LeftForeArmTwist"' in pf.run_script("character-rigging", "bonemap.py", skeleton)
    pf.run_script("character-rigging", "build_control_rig.py", skeleton, "chain_rig.blend")
    pf.run_script("character-rigging", "test_control_rig.py", "chain_rig.blend", "--json", "chain_rig_test.json")
    checks = pf.read_json(TMP / "chain_rig_test.json")
    assert all(check["pass"] for check in checks), [c for c in checks if not c["pass"]]
    pf.load(TMP / "chain_rig.blend")
    rig = bpy.data.objects["Chain"]
    hand = rig.pose.bones["CTL-hand.fk.L"]
    hand.rotation_mode = "XYZ"
    hand.rotation_euler = (0, math.radians(60), 0)  # roll the hand about its own length
    bpy.context.view_layer.update()
    twist = math.degrees(rig.pose.bones["LeftForeArmTwist"].rotation_euler.y)
    assert 20 < abs(twist) < 40, f"the twist bone sits half-way down the forearm and takes half of 60 degrees, not {twist:.1f}"
    target, deform = rig.pose.bones["TGT-LeftHand"], rig.pose.bones["LeftHand"]
    assert deform.matrix.to_quaternion().rotation_difference(target.matrix.to_quaternion()).angle < 1e-3, "the hand still follows"


def test_live_runs_on_a_copy_and_leaves_the_open_scene_alone():
    """live.py is how every pack script is used from an open session: the scene on screen must not change."""
    import sys
    import time
    pf.load(pf.hero_skin())
    sys.path.insert(0, str(pf.pack_copy() / "character-rigging" / "scripts"))
    sys.dont_write_bytecode = True  # the scratch copy is imported here, not run as a script
    import live
    before = (bpy.data.filepath, sorted(bpy.data.objects.keys()), bpy.data.is_dirty)
    audit = live.run("rig_audit.py", "@scene")
    assert "rig_audit.py: done" in audit and "0 STOP, 0 FIX" in audit, audit[-500:]
    job = live.start("build_control_rig.py", "@scene", "@out")
    for _ in range(300):
        state = live.check(job)
        if "running" not in state.splitlines()[0]:
            break
        time.sleep(1)
    assert "done" in state.splitlines()[0] and "SAVED" in state, state[-500:]
    assert (bpy.data.filepath, sorted(bpy.data.objects.keys()), bpy.data.is_dirty) == before, "the open scene was touched"
    brought = live.bring_objects(job, ["Hero"])
    assert brought == ["Hero.001"] and "CTL-root" in bpy.data.objects["Hero.001"].pose.bones
    assert "CTL-root" not in bpy.data.objects["Hero"].pose.bones, "the result arrives beside the original, not over it"
