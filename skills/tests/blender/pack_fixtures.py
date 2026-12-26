"""Fixtures and a launcher for the animation and rigging pack's command-line scripts.

Those scripts work on files and are started as `blender -b --python SCRIPT.py -- ARGS`, one Blender
per step, unlike the `run(**kwargs)` scripts that the other tests import. Each test therefore builds
a small file here, runs the script in a child Blender and reads what it printed or wrote.

The scripts are run from a scratch copy of their skill directories, so neither the children nor the
checkers they start themselves leave bytecode in `skills/`.
"""
import json
import re
import shutil
import subprocess
import sys

import bmesh
import bpy
from mathutils import Matrix, Vector
from run_all import ROOT, TMP

LEDGER = json.loads((ROOT / "research" / "animation-rigging-pack-provenance.json").read_text(encoding="utf-8"))
PACK_SKILLS = sorted({entry["path"].split("/")[1] for entry in LEDGER["files"]})
_cache = {}


def pack_copy():
    """Scratch copy of every pack skill directory, side by side as the scripts expect their neighbours."""
    if "copy" not in _cache:
        target = TMP / "pack"
        for skill in PACK_SKILLS:
            shutil.copytree(ROOT / "skills" / skill, target / skill)
        _cache["copy"] = target
    return _cache["copy"]


def run_script(skill, script, *args, expect=0):
    """Run one pack script in its own background Blender; returns its output and fails on another exit code."""
    path = pack_copy() / skill / "scripts" / script
    result = subprocess.run(
        [bpy.app.binary_path, "-b", "--factory-startup", "--python-exit-code", "1", "--python", str(path), "--",
         *map(str, args)],
        cwd=TMP, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=1800)
    output = result.stdout + result.stderr
    assert result.returncode == expect, f"{skill}/{script} exited {result.returncode}, expected {expect}:\n{output[-3000:]}"
    written = [str(found.relative_to(pack_copy())) for found in pack_copy().rglob("__pycache__")]
    assert not written, f"{skill}/{script} wrote bytecode into a skill directory: {written}"
    return output


def run_python(skill, script, *args, expect=0):
    """Run a pack script that needs only Python and numpy, with the interpreter Blender ships."""
    path = pack_copy() / skill / "scripts" / script
    result = subprocess.run([sys.executable, "-B", str(path), *map(str, args)], cwd=TMP, capture_output=True, text=True,
                            encoding="utf-8", errors="replace", timeout=600)
    output = result.stdout + result.stderr
    assert result.returncode == expect, f"{skill}/{script} exited {result.returncode}, expected {expect}:\n{output[-3000:]}"
    return output


def cached(name, build):
    """Build TMP/<name> once per run; later tests reuse the file."""
    path = TMP / name
    if name not in _cache:
        build(path)
        assert path.exists(), f"{name} was not written"
        _cache[name] = path
    return _cache[name]


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


# A 1.8 m figure facing -Y, feet on the floor, in the bone names of a Mixamo download: the kind of
# "given" skeleton these scripts are written for. name: (head, tail, parent, radius of the flesh round it)
HUMANOID = {
    "Hips": ((0, 0, 1.00), (0, 0, 1.10), None, 0.15),
    "Spine": ((0, 0, 1.10), (0, 0, 1.24), "Hips", 0.14),
    "Spine1": ((0, 0, 1.24), (0, 0, 1.38), "Spine", 0.15),
    "Spine2": ((0, 0, 1.38), (0, 0, 1.50), "Spine1", 0.15),
    "Neck": ((0, 0, 1.50), (0, 0, 1.60), "Spine2", 0.055),
    "Head": ((0, 0, 1.60), (0, 0, 1.80), "Neck", 0.10),
    "LeftShoulder": ((0.03, 0, 1.46), (0.17, 0, 1.46), "Spine2", 0.06),
    "LeftArm": ((0.17, 0, 1.46), (0.45, 0.02, 1.46), "LeftShoulder", 0.05),
    "LeftForeArm": ((0.45, 0.02, 1.46), (0.71, 0, 1.46), "LeftArm", 0.04),
    "LeftHand": ((0.71, 0, 1.46), (0.81, 0, 1.46), "LeftForeArm", 0.035),
    "LeftUpLeg": ((0.10, 0, 1.00), (0.10, -0.02, 0.53), "Hips", 0.075),
    "LeftLeg": ((0.10, -0.02, 0.53), (0.10, 0, 0.08), "LeftUpLeg", 0.055),
    "LeftFoot": ((0.10, 0, 0.08), (0.10, -0.13, 0.03), "LeftLeg", 0.03),
    "LeftToeBase": ((0.10, -0.13, 0.03), (0.10, -0.20, 0.03), "LeftFoot", 0.03),
}
for _finger, _y in (("Index", -0.026), ("Middle", -0.009), ("Ring", 0.008), ("Pinky", 0.025)):
    _joints = ((0.81, _y, 1.46), (0.85, _y, 1.46), (0.88, _y, 1.46), (0.905, _y, 1.46))
    for _i in range(3):  # four fingers side by side: one mitten once the body is remeshed
        HUMANOID[f"LeftHand{_finger}{_i + 1}"] = (_joints[_i], _joints[_i + 1],
                                                   f"LeftHand{_finger}{_i}" if _i else "LeftHand", 0.02)
for _i, (_head, _tail) in enumerate((((0.74, -0.03, 1.46), (0.77, -0.055, 1.46)), ((0.77, -0.055, 1.46), (0.80, -0.07, 1.46)),
                                     ((0.80, -0.07, 1.46), (0.83, -0.08, 1.46)))):
    HUMANOID[f"LeftHandThumb{_i + 1}"] = (_head, _tail, f"LeftHandThumb{_i}" if _i else "LeftHand", 0.02)
FINGER = re.compile(r"Hand(Index|Middle|Ring|Pinky|Thumb)\d")
SHOE = ((0.09, 0.27, 0.06), (0.10, -0.08, 0.03))  # size and centre of the left shoe: a flat sole from heel to toe
for _name, (_head, _tail, _parent, _radius) in list(HUMANOID.items()):
    if _name.startswith("Left"):
        HUMANOID["Right" + _name[4:]] = ((-_head[0], _head[1], _head[2]), (-_tail[0], _tail[1], _tail[2]),
                                         _parent.replace("Left", "Right"), _radius)


def _limb(bm, head, tail, radius):
    """A capped tube from head to tail with a ball on each end, so neighbouring limbs overlap into one body."""
    head, tail = Vector(head), Vector(tail)
    axis = tail - head
    turn = Vector((0, 0, 1)).rotation_difference(axis.normalized()).to_matrix().to_4x4()
    bmesh.ops.create_cone(bm, cap_ends=True, segments=16, radius1=radius, radius2=radius, depth=axis.length,
                          matrix=Matrix.Translation((head + tail) / 2) @ turn)
    for point in (head, tail):
        bmesh.ops.create_uvsphere(bm, u_segments=16, v_segments=8, radius=radius, matrix=Matrix.Translation(point))


def humanoid(name="Hero", prefix="mixamorig:", legs=1.0, roll=0.0, voxel=0.03, fingers=True, extra=None):
    """Armature plus one closed body mesh, not bound. `legs` stretches everything below the hips,
    `roll` turns every bone about its own axis, `extra` adds bones in the HUMANOID form."""
    bones = {bone: spec for bone, spec in HUMANOID.items() if fingers or not FINGER.search(bone)}
    bones.update(extra or {})

    def place(point):
        x, y, z = point
        return Vector((x, y, z * legs if z <= 1.0 else z - 1.0 + legs))

    rig = bpy.data.objects.new(name, bpy.data.armatures.new(name))
    bpy.context.scene.collection.objects.link(rig)
    bpy.context.view_layer.objects.active = rig
    bpy.ops.object.mode_set(mode="EDIT")
    for bone, (head, tail, _parent, _radius) in bones.items():
        edit = rig.data.edit_bones.new(prefix + bone)
        edit.head, edit.tail, edit.roll = place(head), place(tail), roll
    for bone, (_head, _tail, parent, _radius) in bones.items():  # second pass: `extra` may name a parent that comes later
        if parent:
            edit = rig.data.edit_bones[prefix + bone]
            edit.parent = rig.data.edit_bones[prefix + parent]
            edit.use_connect = (edit.head - edit.parent.tail).length < 1e-4
    bpy.ops.object.mode_set(mode="OBJECT")

    shell = bmesh.new()
    for bone, (head, tail, _parent, radius) in bones.items():
        _limb(shell, place(head), place(tail), radius)
    size, (x, y, z) = SHOE
    for side in (1, -1):
        bmesh.ops.create_cube(shell, size=1, matrix=Matrix.Translation((side * x, y, z)) @ Matrix.Diagonal((*size, 1)))
    rough = bpy.data.meshes.new(name + "_rough")
    shell.to_mesh(rough)
    shell.free()
    body = bpy.data.objects.new(name + "_Body", rough)
    bpy.context.scene.collection.objects.link(body)
    remesh = body.modifiers.new("Remesh", "REMESH")
    remesh.mode, remesh.voxel_size = "VOXEL", voxel
    closed = bpy.data.meshes.new_from_object(body.evaluated_get(bpy.context.evaluated_depsgraph_get()))
    body.modifiers.remove(remesh)
    body.data = closed
    bpy.data.meshes.remove(rough)
    return rig, body


def save(path):
    bpy.ops.wm.save_as_mainfile(filepath=str(path), check_existing=False)


def load(path):
    bpy.ops.wm.open_mainfile(filepath=str(path))


def number(pattern, text):
    """The first number captured by `pattern` in a script's report."""
    match = re.search(pattern, text)
    assert match, f"no {pattern!r} in:\n{text[-2000:]}"
    return float(match.group(1))


# The files most tests start from. Each stage is made by the pack's own scripts and reused for the whole run.

def hero():
    def build(path):
        humanoid()
        save(path)
    return cached("hero.blend", build)


def hero_skin():
    """Joints checked, bound, and the weights cleaned: what skin-deformation hands to the rigger."""
    def build(path):
        run_script("character-rigging", "fix_joints.py", hero(), "hero_fixed.blend")
        run_script("skin-deformation", "bind_mesh.py", "hero_fixed.blend", "hero_bound.blend")
        run_script("skin-deformation", "skin_fix.py", "hero_bound.blend", path, "--all", "--sides")
    return cached("hero_skin.blend", build)


def hero_rig():
    return cached("hero_rig.blend", lambda path: run_script("character-rigging", "build_control_rig.py", hero_skin(), path))


def hero_walk():
    return cached("hero_walk.blend", lambda path: run_script("character-animation", "gait.py", hero_rig(), path, "walk"))


def hero_game():
    """The game skeleton with the baked walk; hero.glb is exported beside it."""
    return cached("hero_game.blend", lambda path: run_script(
        "game-ready-characters", "make_game_rig.py", hero_walk(), "--out", path, "--glb", "hero.glb", "--loops", "walk"))


def face(path):
    """A head with ARKit-named shapes round a mouth, two brows and two eyeballs. Every shape starts from the basis at 0."""
    import math
    mesh = bmesh.new()
    bmesh.ops.create_uvsphere(mesh, u_segments=48, v_segments=32, radius=0.1, matrix=Matrix.Translation((0, 0, 1.7)))
    data = bpy.data.meshes.new("Face")
    mesh.to_mesh(data)
    mesh.free()
    head = bpy.data.objects.new("Face", data)
    bpy.context.scene.collection.objects.link(head)
    head.shape_key_add(name="Basis")
    mouth = 1.66

    def near(co, x, z, reach):  # 1 at a point on the front of the head, falling to 0 at `reach`
        return max(0.0, 1 - math.hypot(co.x - x, co.z - z) / reach) if co.y < -0.06 else 0.0

    def shape(name, move):
        key = head.shape_key_add(name=name, from_mix=False)
        key.value = 0.0
        for vertex in data.vertices:
            key.data[vertex.index].co = vertex.co + Vector(move(vertex.co))

    shape("jawOpen", lambda c: (0, 0, -0.02 * near(c, 0, 1.63, 0.05) if c.z < mouth else 0))
    shape("mouthClose", lambda c: (0, 0, 0.02 * near(c, 0, 1.63, 0.05) if c.z < mouth else 0))
    shape("mouthFunnel", lambda c: (-c.x * 0.3 * near(c, 0, mouth, 0.04), -0.012 * near(c, 0, mouth, 0.04), 0))
    shape("mouthPucker", lambda c: (-c.x * 0.5 * near(c, 0, mouth, 0.04), -0.008 * near(c, 0, mouth, 0.04), 0))
    shape("browInnerUp", lambda c: (0, 0, 0.006 * near(c, 0, 1.75, 0.03)))
    for side, sign in (("Left", 1), ("Right", -1)):
        corner = lambda c, sign=sign: near(c, sign * 0.03, mouth, 0.025) if c.x * sign > 0 else 0.0
        shape(f"mouthSmile{side}", lambda c, sign=sign: (sign * 0.008 * corner(c), 0, 0.008 * corner(c)))
        shape(f"mouthStretch{side}", lambda c, sign=sign: (sign * 0.008 * corner(c), 0, 0))
        shape(f"eyeBlink{side}", lambda c, sign=sign: (0, 0, -0.012 * near(c, sign * 0.035, 1.725, 0.02)))
        shape(f"browDown{side}", lambda c, sign=sign: (0, 0, -0.006 * near(c, sign * 0.035, 1.75, 0.025)))
        shape(f"browOuterUp{side}", lambda c, sign=sign: (0, 0, 0.006 * near(c, sign * 0.05, 1.75, 0.02)))
    shape("Smile", lambda c: (math.copysign(0.008, c.x) * near(c, math.copysign(0.03, c.x), mouth, 0.03), 0,
                              0.008 * near(c, math.copysign(0.03, c.x), mouth, 0.03)))
    save(path)


def critter(path):
    """A body that turns left and right in a 24-frame loop, with a tail of four bones behind it."""
    import math
    rig = bpy.data.objects.new("Critter", bpy.data.armatures.new("Critter"))
    bpy.context.scene.collection.objects.link(rig)
    bpy.context.view_layer.objects.active = rig
    bpy.ops.object.mode_set(mode="EDIT")
    parent = rig.data.edit_bones.new("Body")
    parent.head, parent.tail = (0, 0, 0.5), (0, -0.4, 0.5)
    for index in range(4):
        bone = rig.data.edit_bones.new(f"Tail_{index + 1:02d}")
        bone.head, bone.tail = (0, 0.15 * index, 0.5), (0, 0.15 * (index + 1), 0.5)
        bone.parent, bone.use_connect, parent = parent, index > 0, bone
    bpy.ops.object.mode_set(mode="OBJECT")
    mesh = bmesh.new()
    bmesh.ops.create_cone(mesh, cap_ends=True, segments=10, radius1=0.05, radius2=0.03, depth=1.0,
                          matrix=Matrix.Translation((0, 0.1, 0.5)) @ Matrix.Rotation(math.pi / 2, 4, "X"))
    bmesh.ops.subdivide_edges(mesh, edges=[e for e in mesh.edges if abs(e.verts[0].co.y - e.verts[1].co.y) > 0.5], cuts=9)
    data = bpy.data.meshes.new("Skin")
    mesh.to_mesh(data)
    mesh.free()
    skin = bpy.data.objects.new("Skin", data)
    bpy.context.scene.collection.objects.link(skin)
    skin.select_set(True)
    rig.select_set(True)
    bpy.ops.object.parent_set(type="ARMATURE_AUTO")
    body = rig.pose.bones["Body"]
    body.rotation_mode = "XYZ"
    for frame, angle in ((1, 0), (7, 0.5), (19, -0.5), (25, 0)):
        body.rotation_euler = (0, 0, angle)
        body.keyframe_insert("rotation_euler", frame=frame)
    bpy.context.scene.frame_start, bpy.context.scene.frame_end = 1, 25
    save(path)
