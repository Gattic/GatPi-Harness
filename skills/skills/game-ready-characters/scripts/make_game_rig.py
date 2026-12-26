"""Turn a production rig (Rigify, build_control_rig.py, hand-made, any mix) into a clean game skeleton with baked clips.

    blender -b --python make_game_rig.py -- rig.blend --out game.blend [--glb char.glb] [--fbx char.fbx] [--unreal]
        [--clips walk,run | --no-clips] [--loops walk,run] [--influences 4] [--keep-names] [--chain-twists] [--drop toe_leaf,...]
        [--root-from CTL-root] [--root-name root] [--fps 30] [--report r.json]

What it builds, and why:
  one hierarchy     each deform bone is parented to the nearest deform bone above it. Control rigs hang deform bones from helper
                    bones, and an exporter that is told "deform bones only" then writes dozens of loose roots
  limb chains       thigh > shin > foot directly; extra limb segments become side branches, so engine IK and retargeting see
                    three joints and a lower detail level can drop the branches (--chain-twists keeps them in line)
  no scale          position and rotation are copied, never scale: engines drop or shear it. Stretch survives as translation
  one root          at the floor, following the rig's own root control, carrying nothing but root motion
  meshes            transforms applied, only deform groups, limited and normalised influences, constructive modifiers applied
  clips             every frame sampled from the evaluated rig, driven corrective shapes baked beside the bones, loops closed
Then the skinned result is compared with the original on sampled frames, and the exported file is imported back and compared too.
"""
import argparse
import math
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
sys.dont_write_bytecode = True  # skills are installed by digest: leave no __pycache__ beside the scripts
import bpy
import numpy as np
from mathutils import Matrix, Vector

import bl
import bonemap


def evaluated(ob):
    dg = bpy.context.evaluated_depsgraph_get()
    e = ob.evaluated_get(dg)
    me = e.to_mesh()
    v = np.empty(len(me.vertices) * 3, np.float32)
    me.vertices.foreach_get("co", v)
    e.to_mesh_clear()
    M = np.array(e.matrix_world)
    return v.reshape(-1, 3) @ M[:3, :3].T + M[:3, 3]


def plan(arm, meshes, a):
    """[(source bone, new name, parent source bone or None)] parents first."""
    B = arm.data.bones
    weighted = set()
    for me in meshes:
        idx = {g.index: g.name for g in me.vertex_groups}
        weighted |= {idx[g.group] for v in me.data.vertices for g in v.groups if g.weight > 1e-4 and g.group in idx}
    drop = [x for x in a.drop.split(",") if x]
    keep = [b.name for b in B if b.use_deform]
    ignored = sorted(b for b in weighted if b in B and b not in keep)
    if ignored:
        print(f"NOTE groups with weight on bones that do not deform are ignored, as in Blender: {ignored[:6]}")
    # which deform bone stands for which helper: the one that copies it, or the one that shares its joint and its name
    stem = lambda n: re.sub(r"^(DEF|ORG|MCH|TGT|CTL|CTRL|TRG|TWEAK)[-_]", "", n)
    stands_for = {}
    for k in keep:
        for c in arm.pose.bones[k].constraints:
            sub = getattr(c, "subtarget", "")
            if sub and getattr(c, "target", None) == arm and sub in B and sub not in keep and (B[sub].head_local - B[k].head_local).length < 1e-3 * max(1e-6, B[k].length):
                stands_for.setdefault(sub, k)
    by_stem = {stem(k): k for k in keep}
    top = lambda b: [b, *(p.name for p in B[b].parent_recursive)]
    up = {}
    for k in keep:
        starts = [p.name for p in B[k].parent_recursive]
        for c in arm.pose.bones[k].constraints:                             # a deform bone parked under the root still follows something
            sub = getattr(c, "subtarget", "")
            if sub and getattr(c, "target", None) == arm and sub in B:
                starts += [p.name for p in B[sub].parent_recursive]
        found = None
        for p in starts:
            hit = p if p in keep else stands_for.get(p) or by_stem.get(stem(p))
            if hit and hit != k and k not in _line(up, hit):
                found = hit
                break
        up[k] = found
    # some rigs grow their spine from the middle outwards, so the pelvis ends up as a leaf. A bone that ends where its parent
    # begins comes before it: turn that link round, one at a time, until the chain runs from the pelvis up
    turned, seen_ = 0, set()

    def backwards(c):
        q = up[c]
        return bool(q) and (B[c].tail_local - B[q].head_local).length < 1e-2 * B[c].length and (B[c].head_local - B[q].head_local).length > 0.5 * B[c].length

    while True:
        flip = next((c for c in keep if (c, up[c]) not in seen_ and backwards(c) and not backwards(up[c])), None)       # from the top down
        if not flip:
            break
        c, q = flip, up[flip]
        seen_ |= {(c, q), (q, c)}
        up[c], up[q] = up[q], c
        turned += 1
    if turned:
        print(f"NOTE {turned} links ran downwards from the middle of the body and were turned round")
    # names and places are judged on the repaired hierarchy: the original one is often in dozens of pieces
    m, limb = None, set()
    try:
        m, _ = bonemap.recognise([(a.root_name, None, (0.0, 0.0, 0.0))] * (a.root_name not in keep) +
                                 [(k, up[k] or (a.root_name if k != a.root_name else None), tuple(arm.matrix_world @ B[k].head_local)) for k in _parents_first(keep, up)])
    except (SystemExit, ValueError):
        pass
    if m:
        flat = bonemap.flat(m)
        limb = {v for r, v in flat.items() if r.split(".")[0] in ("upper_arm", "forearm", "thigh", "shin")}
        # anatomy corrects what helper bones hid: a limb joint hangs from the limb joint above it
        for s in "LR":
            for c, p in ((f"forearm.{s}", f"upper_arm.{s}"), (f"hand.{s}", f"forearm.{s}"), (f"shin.{s}", f"thigh.{s}"), (f"foot.{s}", f"shin.{s}"), (f"toe.{s}", f"foot.{s}")):
                if c in flat and p in flat and not a.chain_twists and flat[c] not in _line(up, flat[p]):
                    up[flat[c]] = flat[p]
        if not a.chain_twists:
            for k in keep:                                                   # segments of a limb bone branch off instead of standing in the chain
                p = up[k]
                while p and p not in limb and _line(up, p) and any(x in limb for x in _line(up, p)) and re.sub(r"\.\d+$|_twist.*$", "", p) != p and k in flat.values():
                    p = up[p]
                up[k] = p
    else:
        print("NOTE not recognised as a humanoid: hierarchy taken from the rig alone")
    # dropped bones hand their weight and their children to the next bone up that stays
    out = {k for k in keep if any(d in k for d in drop)}
    keep = [k for k in keep if k not in out]
    if not keep:
        sys.exit("STOP: --drop leaves no bone")
    heir = {}
    for k in out:
        heir[k] = next((x for x in _line(up, k)[1:] if x not in out), None) or min(keep, key=lambda x: (B[x].head_local - B[k].head_local).length)
    for k in keep:
        if up[k] in out:
            up[k] = heir[up[k]]
    given = sorted(k for k in out if k in weighted)
    if given:
        print(f"NOTE weight of dropped bones goes to the next bone up: {', '.join(f'{k} > {heir[k]}' for k in given[:5])}{'...' if len(given) > 5 else ''}")
    idle = [b for b in keep if b not in weighted]
    order = _parents_first(keep, up)
    names, taken = {}, {a.root_name}
    for k in order:
        n = k if a.keep_names else re.sub(r"^DEF[-_]", "", k)
        if n in taken and n != k:
            n = k
        names[k] = n
        taken.add(n)
    return [(k, names[k], up[k]) for k in order], idle, heir


def _parents_first(keep, up):
    out, todo = [], list(keep)
    while todo:
        ready = [k for k in todo if up[k] is None or up[k] in out]
        if not ready:
            sys.exit(f"STOP: circular parenting among {todo[:5]}")
        out += ready
        todo = [k for k in todo if k not in ready]
    return out


def _line(up, k):
    out = []
    while k is not None and k not in out:
        out.append(k)
        k = up.get(k)
    return out


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("file")
    ap.add_argument("--out", required=True)
    ap.add_argument("--glb")
    ap.add_argument("--fbx")
    ap.add_argument("--unreal", action="store_true", help="centimetres and an armature object called Armature, so Unreal adds no extra root bone")
    ap.add_argument("--armature")
    ap.add_argument("--clips")
    ap.add_argument("--no-clips", action="store_true")
    ap.add_argument("--loops", default="")
    ap.add_argument("--influences", type=int, default=4)
    ap.add_argument("--keep-names", action="store_true", help="keep DEF- prefixes")
    ap.add_argument("--chain-twists", action="store_true")
    ap.add_argument("--drop", default="", help="deform bones whose name contains any of these are left out")
    ap.add_argument("--root-from")
    ap.add_argument("--root-name", default="root")
    ap.add_argument("--fps", type=float)
    ap.add_argument("--report")
    a = ap.parse_args(bl.script_args())
    bl.open_file(a.file)
    sc = bpy.context.scene
    src = bl.armature(a.armature)
    meshes = [o for o in bl.skinned_meshes(src) if o.data.vertices and not o.hide_render]
    if not meshes:
        sys.exit("STOP: no visible mesh is bound to this armature")
    say = {"stop": []}
    unit = 100.0 if a.unreal else 1.0
    fps0 = sc.render.fps / sc.render.fps_base
    fps = a.fps or fps0
    height = max(np.ptp(np.array([tuple(src.matrix_world @ b.head_local) for b in src.data.bones]), axis=0).max(), 1e-6)

    rows, idle, heir = plan(src, meshes, a)
    has_root = next((n for k, n, p in rows if p is None and (src.matrix_world @ src.data.bones[k].head_local).length < 0.02 * height and n.lower() in ("root", a.root_name.lower())), None)
    curved = [k for k, _, _ in rows if src.data.bones[k].bbone_segments > 1]
    if curved:
        print(f"NOTE {len(curved)} deform bones are bendy bones, which no engine reads: they become straight. The comparison below shows what that costs")
        for k in curved:
            src.data.bones[k].bbone_segments = 1
    dq = [me.name for me in meshes if bl.armature_modifier(me, src).use_deform_preserve_volume]
    if dq:
        print(f"NOTE Preserve Volume is on for {dq}: engines skin linearly. The comparison is made against what you see now")
    root_from = a.root_from or next((n for n in ("CTL-root", "root", "Root", "ROOT") if n in src.pose.bones and n not in [k for k, _, _ in rows]), None)

    # ---- the actions to bake, before anything new exists
    ad = src.animation_data
    acts = []
    if not a.no_clips:
        wanted = a.clips.split(",") if a.clips else None
        bones = set(src.data.bones.keys())
        for act in bpy.data.actions:
            if wanted and act.name not in wanted:
                continue
            paths = {fc.data_path.split('"')[1] for fc in bl.fcurves(src, act) if fc.data_path.startswith("pose.bones")}
            if paths & bones:
                acts.append(act)
        if wanted and len(acts) < len(wanted):
            sys.exit(f"STOP: no action for the rig named {sorted(set(wanted) - {x.name for x in acts})}; there are {[x.name for x in bpy.data.actions]}")
    now = ad.action if ad else None
    if ad:
        for t in ad.nla_tracks:
            t.mute = True

    # ---- the new armature, in world space, Z up, scale 1
    bl.mute_animation(src)
    old_pose, src.data.pose_position = src.data.pose_position, "REST"
    bl.refresh(src)
    data = bpy.data.armatures.new("Armature" if a.unreal else a.root_name + "_skeleton")
    arm = bpy.data.objects.new("Armature" if a.unreal else src.name + "_game", data)
    sc.collection.objects.link(arm)
    bl.activate(arm, "EDIT")
    if has_root is None:
        r = data.edit_bones.new(a.root_name)
        r.head, r.tail, r.use_deform = (0, 0, 0), (0, 0.1 * height * unit, 0), True
    scale = src.matrix_world.to_scale().x
    for k, n, p in rows:
        b, e = src.data.bones[k], data.edit_bones.new(n)
        W = src.matrix_world @ b.matrix_local
        M = W.normalized()
        M.translation = W.translation * unit
        e.head, e.tail = (0, 0, 0), (0, max(b.length * scale, 0.005 * height) * unit, 0)
        e.matrix = M
        e.use_deform = True
    new = {k: n for k, n, _ in rows}
    for k, n, p in rows:
        if p:
            data.edit_bones[n].parent = data.edit_bones[new[p]]
        elif n != has_root:
            data.edit_bones[n].parent = data.edit_bones[has_root or a.root_name]
    bpy.ops.object.mode_set(mode="OBJECT")
    root = has_root or a.root_name
    for pb in arm.pose.bones:
        pb.rotation_mode = "QUATERNION"

    # ---- the meshes
    pairs = []
    for me in meshes:
        mod = bl.armature_modifier(me, src)
        build = [x for x in me.modifiers if x != mod and x.show_viewport and x.type not in ("ARMATURE",)]
        new_me = me.copy()
        if build and me.data.shape_keys:
            say["stop"].append(f"{me.name} has shape keys and modifiers ({', '.join(x.name for x in build)}): one of the two is lost in any export. Apply the modifiers with the keys rebuilt, or remove them")
            new_me.data = me.data.copy()
        elif build:
            mod.show_viewport = False
            bl.refresh(me)
            e = me.evaluated_get(bpy.context.evaluated_depsgraph_get())
            new_me.data = bpy.data.meshes.new_from_object(e, preserve_all_data_layers=True, depsgraph=bpy.context.evaluated_depsgraph_get())
            mod.show_viewport = True
            print(f"APPLIED {', '.join(x.name for x in build)} on {me.name}: {len(me.data.vertices)} -> {len(new_me.data.vertices)} vertices")
        else:
            new_me.data = me.data.copy()
        new_me.name = me.name + "_game"
        for col in list(new_me.users_collection):
            col.objects.unlink(new_me)
        sc.collection.objects.link(new_me)
        world = me.matrix_world.copy()
        new_me.parent = None
        new_me.matrix_world = Matrix.Identity(4)
        S = Matrix.Diagonal((unit, unit, unit, 1)) @ world
        new_me.data.transform(S, shape_keys=True)
        if world.determinant() < 0:
            new_me.data.flip_normals()
        for x in list(new_me.modifiers):
            new_me.modifiers.remove(x)
        for c in list(new_me.constraints):
            new_me.constraints.remove(c)
        if new_me.animation_data:
            new_me.animation_data_clear()
        # weights: only game bones, renamed, limited, normalised
        old = {g.index: g.name for g in me.vertex_groups}
        parent_of = {k: p for k, _, p in rows}
        table, cut = [], 0
        for v in new_me.data.vertices:
            w = {}
            for g in v.groups:
                b = old.get(g.group)
                b = heir.get(b, b)
                if b in new and g.weight > 1e-4:
                    w[new[b]] = w.get(new[b], 0) + g.weight
            top = sorted(w.items(), key=lambda i: -i[1])
            if len(top) > a.influences:
                cut += 1
                top = top[:a.influences]
            total = sum(x for _, x in top)
            table.append([(n, x / total) for n, x in top] if total > 0 else [])
        bare = sum(not t for t in table)
        if bare:
            say["stop"].append(f"{me.name}: {bare} vertices have no weight on any deform bone")
        new_me.vertex_groups.clear()
        groups = {}
        for i, t in enumerate(table):
            for n, x in t:
                if n not in groups:
                    groups[n] = new_me.vertex_groups.new(name=n)
                groups[n].add([i], x, "REPLACE")
        if cut:
            print(f"NOTE {me.name}: {cut} vertices had more than {a.influences} influences")
        new_me.modifiers.new("Armature", "ARMATURE").object = arm
        new_me.parent = arm
        keys, old_keys = new_me.data.shape_keys, me.data.shape_keys
        if keys and keys.animation_data:
            keys.animation_data_clear()
        pairs.append((me, new_me, keys, old_keys))
    src.data.pose_position = old_pose

    # ---- clips
    def lay_down(name, lo, table, shapes):
        tr = arm.animation_data_create()
        act = bpy.data.actions.new(name)
        tr.action = act
        if hasattr(act, "slots") and not act.slots:
            tr.action_slot = act.slots.new(id_type="OBJECT", name=arm.name)
        T = len(next(iter(table.values())))
        moved = []
        for n, W in table.items():
            pb, bone = arm.pose.bones[n], data.bones[n]
            rest = np.array(bone.matrix_local)
            if bone.parent:
                rel = np.linalg.inv(np.array(bone.parent.matrix_local)) @ rest
                base = table[bone.parent.name] @ rel
            else:
                base = np.tile(rest, (T, 1, 1))
            basis = np.linalg.inv(base) @ W
            q, last = [], None
            for M in basis:
                x = Matrix(M[:3, :3].tolist()).to_quaternion()
                if last is not None and last.dot(x) < 0:
                    x.negate()
                q.append(list(x))
                last = x
            loc = basis[:, :3, 3]
            bl.write_curves(arm, pb, "rotation_quaternion", q, 0)
            # every channel is keyed in every clip, still ones with two keys: an unkeyed channel keeps the value of the clip before
            still = np.ptp(loc, axis=0).max() < 1e-6 * height * unit
            bl.write_curves(arm, pb, "location", loc[[0, -1]] if still else loc, frames=[0, T - 1] if still else range(T))
            if np.abs(loc).max() > 2e-4 * height * unit:
                if n != root and bone.parent and bone.parent.name != root:
                    moved.append((float(np.abs(loc).max() / height / unit), n))
        push(arm, act, name, T)
        for keys, vals in shapes:
            sad = keys.animation_data_create()
            sact = bpy.data.actions.new(name + " shapes")
            sad.action = sact
            if hasattr(sact, "slots") and not sact.slots:
                sad.action_slot = sact.slots.new(id_type="KEY", name=keys.name)
            for kn, v in vals.items():
                kb = keys.key_blocks[kn]
                kb.value = v[0]
                kb.keyframe_insert("value", frame=0)
                fc = next(f for f in bl.fcurves(keys) if f.data_path == kb.path_from_id("value"))
                fc.keyframe_points.add(T - 1)
                fc.keyframe_points.foreach_set("co", [c for i, x in enumerate(v) for c in (i, x)])
                fc.keyframe_points.foreach_set("interpolation", [1] * T)
                fc.update()
            push(keys, sact, name, T)
        return moved, T

    def push(block, act, name, T):
        """A track per clip, named alike on bones and shapes: that is how the exporters join them into one animation."""
        slot = getattr(block.animation_data, "action_slot", None)
        block.animation_data.action = None
        t = block.animation_data.nla_tracks.new()
        t.name = name
        s = t.strips.new(name, 0, act)
        if slot is not None and hasattr(s, "action_slot"):
            s.action_slot = slot
        s.name = name
        s.extrapolation = "NOTHING"
        t.mute = True

    def source_world():
        out = {}
        for k, n, _ in rows:
            M = np.array((src.matrix_world @ src.pose.bones[k].matrix).normalized())
            M[:3, 3] *= unit
            out[n] = M
        if has_root is None:
            M = np.array(data.bones[root].matrix_local)
            if root_from:
                d = (src.matrix_world @ src.pose.bones[root_from].matrix).normalized() @ (src.matrix_world @ src.data.bones[root_from].matrix_local).normalized().inverted()
                d.translation *= unit
                M = np.array(d) @ M
            out[root] = M
        return out

    loops = {x.strip() for x in a.loops.split(",") if x.strip()}
    clips, checks = [], []
    for act in acts:
        bl.assign_action(src, act)
        lo, hi = act.frame_range
        n = int(round((hi - lo) / fps0 * fps))
        table, shapes, big, stretch = {}, [(k, {b.name: [] for b in k.key_blocks[1:]}) for _, _, k, ok in pairs if k], [], 0.0
        for i in range(n + 1):
            bl.set_frame(lo + i / fps * fps0)
            for b, M in source_world().items():
                table.setdefault(b, []).append(M)
            stretch = max(stretch, max(abs(s - scale) / scale for k, _, _ in rows for s in src.pose.bones[k].matrix.to_scale()))
            for (keys, vals), old_keys in zip(shapes, [ok for _, _, k, ok in pairs if k]):
                e = old_keys.evaluated_get(bpy.context.evaluated_depsgraph_get()) if old_keys.animation_data else old_keys
                for kn in vals:
                    vals[kn].append(e.key_blocks[kn].value if not e.key_blocks[kn].mute else 0.0)
            if i in {0, n // 4, n // 2, 3 * n // 4, n}:
                checks.append((act.name, i, [evaluated(me) for me, *_ in pairs]))
        order = [b.name for b in data.bones]
        table = {b: np.array(table[b]) for b in order}
        if act.name in loops:
            gap = max(float(np.abs(table[b][0][:3, :3] - table[b][-1][:3, :3]).max()) for b in order)
            if gap > 0.05:
                print(f"  << {act.name} is marked as a loop but its ends differ: close it in the source (the last frame must repeat the first)")
            for b in order:                                                  # exact, so no player hitches on a rounding error
                M = table[b][0].copy()
                M[:3, 3] = table[b][-1][:3, 3] if np.linalg.norm(table[b][-1][:2, 3] - table[b][0][:2, 3]) > 0.05 * height * unit else M[:3, 3]
                table[b][-1] = M
        moved, T = lay_down(act.name, lo, table, [(k, v) for k, v in shapes if v])
        clips.append(act.name)
        print(f"CLIP {act.name}: {T} frames, {(T - 1) / fps:.3f} s" + (f"; {len(moved)} joints also translate, most {max(moved)[1]} by {max(moved)[0]:.1%} of height" if moved else "")
              + (f"; {sum(max(x) - min(x) > 1e-3 for _, v in shapes for x in v.values())} shapes at work" if shapes else "") + (f"; scale of up to {stretch:.1%} in the source was dropped" if stretch > 0.005 else ""))
    # ---- does it still look the same?
    bl.mute_animation(src)
    sc.render.fps, sc.render.fps_base = (int(fps), 1.0) if float(fps).is_integer() else (math.ceil(fps), math.ceil(fps) / fps)
    if not acts:
        bl.set_frame(0)
        src.data.pose_position = "REST"
        bl.refresh(src)
        checks.append(("rest pose", 0, [evaluated(me) for me, *_ in pairs]))
    tracks = [arm.animation_data] if arm.animation_data else []
    tracks += [k.animation_data for _, _, k, _ in pairs if k and k.animation_data]
    worst = {}

    def solo(name):
        for t_ in tracks:
            for t in t_.nla_tracks:
                t.mute = t.name != name

    for name, i, was in checks:
        solo(name)
        bl.set_frame(i)
        for (me, new_me, *_), v in zip(pairs, was):
            d = np.linalg.norm(evaluated(new_me) / unit - v, axis=1) / height
            w = worst.setdefault(name, [0.0, 0.0, "", 0])
            if d.max() > w[0]:
                w[0], w[2], w[3] = float(d.max()), me.name, i
            w[1] = max(w[1], float(d.mean()))
    for name, (mx, mean, who, i) in worst.items():
        flag = "  << look at this frame side by side" if mx > 0.01 else ""
        print(f"SAME? {name}: skin differs from the production rig by {mx:.2%} of height at most ({who}, frame {i}), {mean:.3%} on average{flag}")
    if a.unreal:
        sc.unit_settings.system, sc.unit_settings.scale_length = "METRIC", 0.01
    # leave a file that holds only the game character
    drop = [o for o in bpy.data.objects if o != arm and o not in [p[1] for p in pairs]]
    for o in drop:
        bpy.data.objects.remove(o)
    for act in list(bpy.data.actions):
        if act.users == 0 or act in acts:
            act.use_fake_user = False
            bpy.data.actions.remove(act)
    for col in list(bpy.data.collections):
        if not col.all_objects:
            bpy.data.collections.remove(col)
    for (_, new_me, *_), nm in zip(pairs, [m_ for m_ in [p[1].name[:-5] for p in pairs]]):
        new_me.name = nm
        new_me.data.name = nm
    sc.frame_start = 0
    sc.frame_end = max([int(s.frame_end) for t_ in tracks for t in t_.nla_tracks for s in t.strips], default=1)
    for t_ in tracks:
        for t in t_.nla_tracks:
            t.mute = False
    print(f"SKELETON {len(data.bones)} joints under one root '{root}'" + (f", {len(idle)} of them move no vertex ({', '.join(new[k] for k in idle[:5])}{'...' if len(idle) > 5 else ''})" if idle else ""))
    bl.save(a.out)
    refs = {}
    if clips and (a.glb or a.fbx):
        for name, i, _ in checks:
            solo(name)
            bl.set_frame(i)
            refs[name, i] = np.array([list((arm.matrix_world @ arm.pose.bones[b.name].matrix).translation / unit) for b in data.bones])
        for t_ in tracks:
            for t in t_.nla_tracks:
                t.mute = False
    names = [b.name for b in data.bones]
    if a.glb:
        if a.unreal:
            print("NOTE glTF is defined in metres: with --unreal use the FBX, the GLB would come out a hundred times too large")
        bl.clear_pose(arm)
        bl.set_frame(0)
        bpy.ops.export_scene.gltf(filepath=os.path.abspath(a.glb), export_format="GLB", export_animation_mode="NLA_TRACKS", export_animations=bool(clips),
                                  export_def_bones=False, export_optimize_animation_size=False, export_rest_position_armature=True,
                                  export_influence_nb=max(4, a.influences), export_all_influences=False, export_force_sampling=True, export_skins=True, export_morph=True)
        print("SAVED " + a.glb)
    if a.fbx:
        import addon_utils
        addon_utils.enable("io_scene_fbx")
        bl.activate(arm)
        for _, new_me, *_ in pairs:
            new_me.select_set(True)
        bpy.ops.export_scene.fbx(filepath=os.path.abspath(a.fbx), use_selection=True, object_types={"ARMATURE", "MESH"}, add_leaf_bones=False,
                                 primary_bone_axis="Y", secondary_bone_axis="X", use_armature_deform_only=False, mesh_smooth_type="FACE",
                                 bake_anim=bool(clips), bake_anim_use_nla_strips=True, bake_anim_use_all_actions=False, bake_anim_simplify_factor=0.0,
                                 bake_anim_force_startend_keying=True, apply_unit_scale=True, apply_scale_options="FBX_SCALE_NONE", global_scale=1.0, use_tspace=False)
        print("SAVED " + a.fbx)
    # ---- read the files back
    for path in [p for p in (a.glb, a.fbx) if p and refs]:
        bl.open_file(path)
        got = bl.armature()
        by_name = {}
        for act in bpy.data.actions:
            for name in clips:
                if (act.name == name or act.name.split("|")[-1] == name or act.name.startswith(name + "_") or f"|{name}|" in act.name or act.name.endswith("|" + name)) and bl.fcurves(got, act):
                    if any(fc.data_path.startswith("pose") for fc in bl.fcurves(got, act)):
                        by_name.setdefault(name, act)
        bad, f1 = 0.0, bpy.context.scene.render.fps / bpy.context.scene.render.fps_base
        for (name, i), want in refs.items():
            if name not in by_name:
                say["stop"].append(f"{os.path.basename(path)}: clip {name} did not survive (found {[x.name for x in bpy.data.actions][:6]})")
                break
            bl.assign_action(got, by_name[name])
            start = by_name[name].frame_range[0]
            bl.set_frame(start + i / fps * f1)
            have = np.array([list(bl.world(got, n).translation) if n in got.pose.bones else [np.nan] * 3 for n in names])
            if np.isnan(have).any():
                say["stop"].append(f"{os.path.basename(path)}: joints renamed or missing: {[n for n in names if n not in got.pose.bones][:5]}")
                break
            bad = max(bad, float(np.linalg.norm(have - want, axis=1).max() / height))
        else:
            print(f"READ BACK {os.path.basename(path)}: all clips present, joints within {bad:.3%} of height" + ("  <<" if bad > 0.002 else ""))
            if bad > 0.02:
                say["stop"].append(f"{os.path.basename(path)} does not play like the source")
    say.update(clips=clips, joints=names, worst=worst)
    if a.report:
        bl.write_json(a.report, say)
    for s in say["stop"]:
        print("STOP  " + s)
    sys.exit(1 if say["stop"] else 0)


if __name__ == "__main__":
    main()
