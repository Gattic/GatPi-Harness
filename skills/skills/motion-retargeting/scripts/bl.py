"""Blender compatibility layer shared by the scripts in this folder. Works on 4.2 LTS through 5.x.

Every script here runs in either of two ways:
    blender -b --python SCRIPT.py -- ARGS          (an installed Blender)
    python SCRIPT.py ARGS                          (the `bpy` wheel: pip install bpy)

Why this exists: 4.4 introduced slotted actions and 5.0 deleted Action.fcurves / Action.groups and moved bone
selection to pose bones. Code written against the 3.x/4.x API raises AttributeError on 5.x. Go through these helpers.
"""
import contextlib
import json
import math
import os
import sys

import bpy
from mathutils import Matrix, Quaternion, Vector


# ---------------------------------------------------------------- command line and files

def script_args():
    """Arguments meant for the script, whichever way it was launched."""
    if "--" in sys.argv:
        args = sys.argv[sys.argv.index("--") + 1:]
    elif os.path.basename(sys.argv[0]).lower().startswith("blender"):
        args = []
    else:
        args = sys.argv[1:]
    out = []
    for x in args:                                      # "--view -60,15": argparse takes a leading minus for an option
        if out and out[-1].startswith("--") and "=" not in out[-1] and len(x) > 1 and x[0] == "-" and (x[1].isdigit() or x[1] == "."):
            out[-1] += "=" + x
        else:
            out.append(x)
    return out


def open_file(path):
    """Open a .blend, or import .glb/.gltf/.fbx/.bvh into an empty scene. Returns the absolute path."""
    if not bpy.app.background:                 # opening a file here would throw away what somebody is working on
        raise RuntimeError("This script replaces the open scene. From an open Blender window run it through live.py, which works on a copy: "
                           "import live; print(live.run('SCRIPT.py', '@scene', ...))")
    path = os.path.abspath(path)
    ext = os.path.splitext(path)[1].lower()
    if not os.path.exists(path):
        sys.exit(f"File not found: {path}")
    if ext == ".blend":
        bpy.ops.wm.open_mainfile(filepath=path, load_ui=False)
        return path
    bpy.ops.wm.read_factory_settings(use_empty=True)
    import_file(path)
    return path


def import_file(path):
    """Import into the current scene and return the new objects."""
    before = set(bpy.data.objects)
    ext = os.path.splitext(path)[1].lower()
    if ext in (".glb", ".gltf"):
        try:
            bpy.ops.import_scene.gltf(filepath=path)
        except RuntimeError as err:
            if "eshopt" in str(err):
                sys.exit("This glTF is meshopt-compressed and this Blender build has no decoder. Decompress it first:\n"
                         "  npx @gltf-transform/cli dequantize in.glb out.glb   (then re-run on out.glb)")
            raise
    elif ext == ".fbx":
        # the classic importer is an add-on that is not enabled in a factory session; the C++ one ships from 4.5
        if "fbx_import" in dir(bpy.ops.wm):
            bpy.ops.wm.fbx_import(filepath=path)
        else:
            import addon_utils
            addon_utils.enable("io_scene_fbx")
            bpy.ops.import_scene.fbx(filepath=path)
    elif ext == ".bvh":                        # y-up by convention; hips offset and rest pose come from the HIERARCHY block
        import addon_utils
        if "bvh" not in dir(bpy.ops.import_anim):
            addon_utils.enable("io_anim_bvh")
        for forward, up in (("-Z", "Y"), ("Y", "Z")):                        # most files are y-up; some exporters write z-up
            bpy.ops.import_anim.bvh(filepath=path, axis_forward=forward, axis_up=up, update_scene_fps=True, update_scene_duration=True)
            ob = bpy.context.object
            pts = [ob.matrix_world @ b.head_local for b in ob.data.bones]
            size = [max(p[i] for p in pts) - min(p[i] for p in pts) for i in range(3)]
            if size[2] >= size[1] or up == "Z":
                break
            act = ob.animation_data.action
            bpy.data.objects.remove(ob)
            bpy.data.actions.remove(act)
    else:
        sys.exit(f"Unsupported file type: {ext}")
    new = [o for o in bpy.data.objects if o not in before]
    for ob in list(new):                       # the glTF importer adds a stray display sphere for bone shapes
        if ob.type == "MESH" and ob.name.startswith("Icosphere") and not ob.modifiers:
            new.remove(ob)
            bpy.data.objects.remove(ob)
    return new


@contextlib.contextmanager
def quiet():
    """Keep Blender's own chatter (a line per rendered picture) off the console."""
    sys.stdout.flush()
    keep, null = os.dup(1), os.open(os.devnull, os.O_WRONLY)
    os.dup2(null, 1)
    try:
        yield
    finally:
        os.dup2(keep, 1)
        os.close(keep)
        os.close(null)


def save(path):
    path = os.path.abspath(path)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    bpy.ops.wm.save_as_mainfile(filepath=path, compress=True)
    return path


def write_json(path, data):
    with open(path, "w", encoding="utf-8") as f:
        json.dump(data, f, indent=1, default=lambda v: list(v) if hasattr(v, "__iter__") else str(v))


# ---------------------------------------------------------------- scene lookup

def armature(name=None):
    """The named armature, or the one that deforms the most vertices when no name is given."""
    arms = [o for o in bpy.context.scene.objects if o.type == "ARMATURE"]
    if name:
        for o in arms:
            if o.name == name:
                return o
        sys.exit(f"No armature named {name!r}. Found: {[o.name for o in arms]}")
    if not arms:
        sys.exit("No armature in this file.")
    return max(arms, key=lambda a: (sum(len(m.data.vertices) for m in skinned_meshes(a)), len(a.data.bones)))


def skinned_meshes(arm):
    return [o for o in bpy.context.scene.objects if o.type == "MESH"
            and any(m.type == "ARMATURE" and m.object == arm for m in o.modifiers)]


def armature_modifier(mesh, arm):
    return next(m for m in mesh.modifiers if m.type == "ARMATURE" and m.object == arm)


def activate(ob, mode="OBJECT"):
    if bpy.context.object and bpy.context.object.mode != "OBJECT":
        bpy.ops.object.mode_set(mode="OBJECT")
    ob.hide_set(False)
    ob.hide_viewport = False
    for o in bpy.context.view_layer.objects:
        o.select_set(o == ob)
    bpy.context.view_layer.objects.active = ob
    if mode != "OBJECT":
        bpy.ops.object.mode_set(mode=mode)


# ---------------------------------------------------------------- evaluation

def set_frame(f):
    """Go to a fractional frame. Always sample absolute times: accumulating deltas drifts and shifts phase."""
    whole = math.floor(f + 1e-9)
    bpy.context.scene.frame_set(int(whole), subframe=max(0.0, min(0.9999, f - whole)))


def refresh(ob=None):
    """Re-evaluate after writing channels or custom properties from Python (drivers do not notice by themselves)."""
    if ob is not None:
        ob.update_tag()
    bpy.context.view_layer.update()


def world(arm, bone):
    return arm.matrix_world @ arm.pose.bones[bone].matrix


def rest_world(arm, bone):
    return arm.matrix_world @ arm.data.bones[bone].matrix_local


def rest_head(arm, bone):
    return arm.matrix_world @ arm.data.bones[bone].head_local


def rest_tail(arm, bone):
    return arm.matrix_world @ arm.data.bones[bone].tail_local


def clear_pose(arm, keep=()):
    for pb in arm.pose.bones:
        if pb.name in keep:
            continue
        pb.location = (0, 0, 0)
        pb.scale = (1, 1, 1)
        pb.rotation_quaternion = (1, 0, 0, 0)
        pb.rotation_euler = (0, 0, 0)
        pb.rotation_axis_angle = (0, 0, 1, 0)
    refresh(arm)


# ---------------------------------------------------------------- animation data

def fcurves(id_block, action=None):
    """The F-curve collection animating id_block, on legacy and slotted actions alike. Empty tuple if none."""
    ad = id_block.animation_data
    action = action or (ad.action if ad else None)
    if action is None:
        return ()
    if not hasattr(action, "layers") or not action.layers:
        return getattr(action, "fcurves", ())
    slot = ad.action_slot if ad and ad.action == action else None
    if slot is None:
        slot = next((s for s in action.slots if s.target_id_type in (id_block.id_type, "UNSPECIFIED")), None)
    for layer in action.layers:
        for strip in layer.strips:
            for bag in strip.channelbags:
                if slot is None or bag.slot_handle == slot.handle:
                    return bag.fcurves
    return ()


def assign_action(id_block, action):
    """Assign an action and bind a matching slot. Without the slot, 4.4+ plays nothing and says nothing."""
    ad = id_block.animation_data or id_block.animation_data_create()
    ad.action = action
    if action is not None and hasattr(ad, "action_slot") and ad.action_slot is None:
        slots = [s for s in action.slots if s.target_id_type in (id_block.id_type, "UNSPECIFIED")]
        if slots:
            ad.action_slot = slots[0]
    return ad


def mute_animation(id_block):
    """Detach the action but keep drivers. animation_data_clear() would delete the rig's drivers as well."""
    if id_block.animation_data:
        id_block.animation_data.action = None


def key_transform(pb, frame, loc=True, rot=True, scale=False, previous=None):
    """Key a pose bone. `previous` maps bone name -> last quaternion, so signs stay continuous between keys."""
    if loc:
        pb.keyframe_insert("location", frame=frame, group=pb.name)
    if rot:
        if pb.rotation_mode == "QUATERNION":
            q = pb.rotation_quaternion.copy()
            if previous is not None:
                last = previous.get(pb.name)
                if last is not None and last.dot(q) < 0:
                    q.negate()
                    pb.rotation_quaternion = q
                previous[pb.name] = q
            pb.keyframe_insert("rotation_quaternion", frame=frame, group=pb.name)
        elif pb.rotation_mode == "AXIS_ANGLE":
            pb.keyframe_insert("rotation_axis_angle", frame=frame, group=pb.name)
        else:
            if previous is not None:
                e = pb.rotation_euler.copy()
                last = previous.get(pb.name)
                if last is not None:
                    e.make_compatible(last)
                    pb.rotation_euler = e
                previous[pb.name] = e
            pb.keyframe_insert("rotation_euler", frame=frame, group=pb.name)
    if scale:
        pb.keyframe_insert("scale", frame=frame, group=pb.name)


def write_curves(arm, pb, path, values, start=1, interpolation="LINEAR", frames=None):
    """Replace one animated property of a pose bone by a table (frames x channels), whatever the action format is."""
    full = pb.path_from_id(path)
    n = len(values)
    frames = [start + i for i in range(n)] if frames is None else list(frames)
    code = {"CONSTANT": 0, "LINEAR": 1, "BEZIER": 2}[interpolation]
    old = getattr(pb, path).copy()
    for ch in range(len(values[0])):
        fc = next((f for f in fcurves(arm) if f.data_path == full and f.array_index == ch), None)
        if fc is None:
            pb.keyframe_insert(path, index=ch, frame=frames[0], group=pb.name)      # the one call that works on every action format
            fc = next(f for f in fcurves(arm) if f.data_path == full and f.array_index == ch)
        for m in list(fc.modifiers):
            fc.modifiers.remove(m)
        while len(fc.keyframe_points) > n:
            fc.keyframe_points.remove(fc.keyframe_points[-1], fast=True)
        if len(fc.keyframe_points) < n:
            fc.keyframe_points.add(n - len(fc.keyframe_points))
        co = [0.0] * (2 * n)
        co[0::2], co[1::2] = frames, [float(v[ch]) for v in values]
        fc.keyframe_points.foreach_set("co", co)
        fc.keyframe_points.foreach_set("interpolation", [code] * n)
        if interpolation == "BEZIER":
            for k in fc.keyframe_points:
                k.handle_left_type = k.handle_right_type = "AUTO_CLAMPED"
        fc.update()
    setattr(pb, path, old)


def set_interpolation(curves, interpolation="BEZIER", handle="AUTO_CLAMPED"):
    for fc in curves:
        for k in fc.keyframe_points:
            k.interpolation = interpolation
            if interpolation == "BEZIER":
                k.handle_left_type = k.handle_right_type = handle
        fc.update()


def angle_between(a, b):
    """Rotation angle between two matrices or quaternions, always in 0..180 degrees."""
    qa = a.to_quaternion() if isinstance(a, Matrix) else a
    qb = b.to_quaternion() if isinstance(b, Matrix) else b
    return math.degrees(2 * math.acos(max(-1.0, min(1.0, abs(qa.normalized().dot(qb.normalized()))))))
