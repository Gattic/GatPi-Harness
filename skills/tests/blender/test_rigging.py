"""The Rigify pipeline and the engine check kept in character-rigging, on weights from skin-deformation."""
import bmesh
import bpy
import fixtures as fx
import pack_fixtures as pf
from mathutils import Matrix
from run_all import TMP, skill_module


def _humanoid_mesh():
    """Crude humanoid (torso, head, arms in T, legs) ~1.8 m: six boxes that overlap, so no single closed surface."""
    def build(bm):
        for size, loc in (((0.4, 0.25, 0.6), (0, 0, 1.2)), ((0.25, 0.25, 0.25), (0, 0, 1.68)),
                          ((0.7, 0.12, 0.12), (0.55, 0, 1.42)), ((0.7, 0.12, 0.12), (-0.55, 0, 1.42)),
                          ((0.15, 0.15, 0.9), (0.11, 0, 0.45)), ((0.15, 0.15, 0.9), (-0.11, 0, 0.45))):
            r = bmesh.ops.create_cube(bm, size=1, matrix=Matrix.Translation(loc) @ Matrix.Diagonal((*size, 1)))
            bmesh.ops.subdivide_edges(bm, edges=list({e for v in r["verts"] for e in v.link_edges}), cuts=4,
                                      use_grid_fill=True)
    return fx.mesh_object("Body", build)


def _rigify_bound():
    """A generated Rigify rig with the body bound to it by the voxel proxy."""
    def build(path):
        rb = skill_module("character-rigging", "rigify_build")
        _humanoid_mesh()
        r = rb.run(add="basic_human", fit="Body", generate=True)
        assert r["rig"] == "RIG_Body" and r["deform_bones"] > 20, r
        pf.save(TMP / "rigify.blend")
        out = pf.run_script("skin-deformation", "bind_mesh.py", "rigify.blend", path, "--armature", "RIG_Body", "--proxy")
        assert pf.number(r"proxy at voxel [\d.e-]+: \d+ vertices, ([\d.]+)% weightless", out) < 2, out[-600:]
    return pf.cached("rigify_bound.blend", build)


def test_rigify_pipeline_bind_check_and_game_skeleton():
    pf.load(_rigify_bound())
    body = bpy.data.objects["Body"]
    g = skill_module("character-rigging", "rigify_build").run(rig="RIG_Body", game_skel=True)["game_skeleton"]
    gs = bpy.data.objects[g["name"]]
    assert "root" in gs.data.bones and "spine" in gs.data.bones and "thigh.L" in gs.data.bones
    assert gs.data.bones["thigh.L"].parent.name.startswith("spine")
    assert body.modifiers["Armature"].object == gs and "spine" in body.vertex_groups
    chk = skill_module("character-rigging", "rig_check").run(armature=gs.name, profile="unity")
    assert not [e for e in chk["errors"] if "unweighted" in e or "influences" in e], chk
    assert chk["profile"]["humanoid_map"]["LeftUpperLeg"] == "thigh.L", chk["profile"]
    # the posed control rig must move the game skeleton (constraints)
    bpy.data.objects["RIG_Body"].pose.bones["foot_ik.L"].location = (0, 0.3, 0.3)
    bpy.context.view_layer.update()
    assert (gs.pose.bones["shin.L"].tail - gs.data.bones["shin.L"].tail_local).length > 0.1


def test_rigify_motion_is_baked_to_one_root_and_read_back():
    """A clip keyed on Rigify controls leaves through game-ready-characters, and is measured on the game skeleton."""
    pf.load(_rigify_bound())
    rig = bpy.data.objects["RIG_Body"]
    foot = rig.pose.bones["foot_ik.L"]
    for frame, lift in ((1, 0.0), (12, 0.3), (24, 0.0)):
        foot.location = (0, lift, lift)
        foot.keyframe_insert("location", frame=frame)
    rig.animation_data.action.name = "step"
    bpy.context.scene.frame_start, bpy.context.scene.frame_end = 1, 24
    pf.save(TMP / "rigify_step.blend")
    made = pf.run_script("game-ready-characters", "make_game_rig.py", "rigify_step.blend", "--armature", "RIG_Body",
                         "--out", "rigify_game.blend", "--glb", "rigify.glb", "--loops", "step")
    assert "36 joints under one root 'root'" in made and "bendy bones" in made, made[-900:]
    assert pf.number(r"skin differs from the production rig by ([\d.]+)% of height at most", made) < 1, made[-900:]
    assert "READ BACK rigify.glb: all clips present" in made
    assert "0 STOP, 0 FIX" in pf.run_python("game-ready-characters", "check_glb.py", TMP / "rigify.glb", "--loops", "step")
    probe = pf.run_script("character-animation", "anim_probe.py", "rigify_game.blend", "--loop")
    assert pf.number(r"knee\.L: bend \d+ to (\d+) deg", probe) > 45, probe[-700:]
    assert pf.number(r"seam: positions differ by ([\d.]+) %", probe) < 0.5, probe[-700:]


def test_rig_check_fix_limits_influences_on_bound_weights():
    fx.simple_character()
    pf.save(TMP / "simple.blend")
    pf.run_script("skin-deformation", "bind_mesh.py", "simple.blend", "simple_bound.blend", "--proxy")
    pf.load(TMP / "simple_bound.blend")
    chk = skill_module("character-rigging", "rig_check").run(armature="CharRig", fix=True)
    assert chk["skin"]["Char"]["over_4"] == 0 and chk["skin"]["Char"]["unweighted"] == 0, chk


def test_rig_check_dense_mesh():
    """Issue #11: >= 4000 verts makes the symmetry sample step > 1 (bpy collections reject stepped slices)."""
    body = fx.uv_sphere("Dense", segs=96, rings=48)
    assert len(body.data.vertices) >= 4000
    arm = bpy.data.objects.new("DenseRig", bpy.data.armatures.new("DenseRig"))
    bpy.context.scene.collection.objects.link(arm)
    bpy.context.view_layer.objects.active = arm
    bpy.ops.object.mode_set(mode="EDIT")
    b = arm.data.edit_bones.new("spine")
    b.head, b.tail = (0, 0, -1), (0, 0, 1)
    bpy.ops.object.mode_set(mode="OBJECT")
    body.parent = arm
    body.modifiers.new("Armature", "ARMATURE").object = arm
    body.vertex_groups.new(name="spine").add(range(len(body.data.vertices)), 1.0, "REPLACE")
    chk = skill_module("character-rigging", "rig_check").run(armature="DenseRig", profile="game")
    assert chk["skin"]["Dense"]["verts"] == len(body.data.vertices), chk
    assert chk["skin"]["Dense"]["unweighted"] == 0, chk
