"""Move travel between the pelvis and the root bone, or take it out, without changing what the body does in the world.

    blender -b --python root_motion.py -- in.(blend|glb) --out out.blend [--glb out.glb]
        --to-root | --in-place | --to-hips | (nothing: only measure)
        [--path exact|smooth|line] [--heading] [--add-root] [--action NAME] [--all-actions] [--map map.json]

  --to-root    the root bone carries the horizontal travel (and with --heading the turning); the engine moves the character
  --in-place   the travel is removed and printed as a speed; the game moves the character, the clip plays on the spot
  --to-hips    the opposite: root still, travel baked into the pelvis, the form animators and retargeters like to receive
  --path       line = constant velocity (cycles: the pelvis keeps its natural surge and sway around it), smooth = the pelvis
               path without the wobble of single steps (starts, stops, turns), exact = straight under the pelvis (rolls, dodges)
Children of the root keep their world motion exactly in --to-root and --to-hips. Motion on the armature object itself is folded in.
"""
import argparse
import math
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
sys.dont_write_bytecode = True  # skills are installed by digest: leave no __pycache__ beside the scripts
import bpy
import numpy as np
from mathutils import Matrix, Vector

import bl
import bonemap
import feet


def yaw_of(R0, R):
    """Heading change of a stack of rotations against the first, unwrapped."""
    f = np.einsum("tij,jk->tik", R, R0.T)
    ahead = f[:, :, 1]                                   # where the initial y axis went, seen from above
    return np.unwrap(np.arctan2(-ahead[:, 0], ahead[:, 1]))


def low_pass(x, k):
    """Gaussian over k samples with straight-line continuation at the ends, so start and stop do not move."""
    k = max(1, int(k))
    n = 3 * k
    head = x[0] + (x[0] - x[1:n + 1][::-1]) if len(x) > n else np.repeat(x[:1], n, 0)
    tail = x[-1] + (x[-1] - x[-n - 1:-1][::-1]) if len(x) > n else np.repeat(x[-1:], n, 0)
    p = np.concatenate([head, x, tail])
    w = np.exp(-0.5 * (np.arange(-n, n + 1) / k) ** 2)
    w /= w.sum()
    return np.stack([np.convolve(p[:, c], w, "valid") for c in range(x.shape[1])], 1)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("file")
    ap.add_argument("--out")
    ap.add_argument("--glb")
    ap.add_argument("--armature")
    ap.add_argument("--map")
    mode = ap.add_mutually_exclusive_group()
    mode.add_argument("--to-root", action="store_true")
    mode.add_argument("--in-place", action="store_true")
    mode.add_argument("--to-hips", action="store_true")
    ap.add_argument("--path", choices=("exact", "smooth", "line"), default="line")
    ap.add_argument("--heading", action="store_true", help="the root also takes the turn of the body")
    ap.add_argument("--add-root", action="store_true", help="create a root bone at the floor when there is none")
    ap.add_argument("--action")
    ap.add_argument("--all-actions", action="store_true")
    a = ap.parse_args(bl.script_args())
    bl.open_file(a.file)
    arm = bl.armature(a.armature)
    m = bonemap.load(arm, a.map)
    sc = bpy.context.scene
    fps = sc.render.fps / sc.render.fps_base
    if not m.get("root") and (a.to_root or a.add_root):
        if not a.add_root:
            sys.exit(f"STOP: {arm.name} has no root bone above {m['hips']}. Add --add-root to create one (skin and motion stay as they are).")
        bl.activate(arm, "EDIT")
        eb = arm.data.edit_bones
        r = eb.new("root")
        r.head = (0, 0, 0)
        L = 0.15 * (bl.rest_head(arm, m["head"]) - bl.rest_head(arm, m["foot.L"])).length / arm.matrix_world.to_scale().x
        r.tail = arm.matrix_world.to_3x3().normalized().inverted() @ Vector((0, L, 0))
        for b in eb:
            if b.parent is None and b != r:
                b.parent, b.use_connect = r, False
        r.use_deform = False
        m["root"] = r.name
        bpy.ops.object.mode_set(mode="OBJECT")
        print("ADDED bone root at the origin of the armature")
    arm.animation_data_create()
    now = arm.animation_data.action
    if not bpy.data.actions:
        sys.exit("STOP: no animation in this file")
    acts = [x for x in bpy.data.actions if x.name == a.action] if a.action else list(bpy.data.actions) if a.all_actions else [now or bpy.data.actions[0]]
    for act in acts:
        bl.assign_action(arm, act)
        lo, hi = (round(x) for x in act.frame_range)
        fr = np.arange(lo, hi + 1)
        root, hips = m.get("root"), m["hips"]
        kids = [b.name for b in arm.data.bones if b.parent and b.parent.name == root] if root else [b.name for b in arm.data.bones if b.parent is None]
        W = {b: [] for b in {*kids, hips, *([root] if root else [])}}
        sole, _ = feet.sole(arm, m)
        back = {k: np.linalg.inv(np.array(bl.rest_world(arm, b))) @ np.r_[p, 1.0] for k, (b, p) in sole.items()}
        track = {k: [] for k in sole}
        for f in fr:
            bl.set_frame(int(f))
            for k, (b, _) in sole.items():
                track[k].append((np.array(bl.world(arm, b)) @ back[k])[:3])
            for b in W:
                W[b].append(np.array(bl.world(arm, b)))
        W = {b: np.array(v) for b, v in W.items()}
        height = float(bl.rest_head(arm, m["head"]).z - bl.rest_head(arm, m["foot.L"]).z)
        H = W[hips]
        Rn = H[:, :3, :3] / np.linalg.norm(H[:, :3, :3], axis=1, keepdims=True)
        xy, yaw = H[:, :2, 3].copy(), yaw_of(Rn[0], Rn)
        dist, secs = np.linalg.norm(xy[-1] - xy[0]), (hi - lo) / fps
        wander = np.linalg.norm(xy - np.linspace(xy[0], xy[-1], len(xy)), axis=1).max()
        kind = "on the spot" if dist < 0.1 * height and wander < 0.15 * height else "travelling"
        print(f"{act.name}: {lo}-{hi} ({secs:.2f} s), {kind}: pelvis goes {dist:.3g} units, {dist / max(secs, 1e-6):.3g} units/s, "
              f"up to {wander:.3g} off the straight line, turns {math.degrees(yaw[-1]):.0f} deg")
        if root:
            r = W[root][:, :2, 3]
            print(f"   the root bone itself goes {np.linalg.norm(r[-1] - r[0]):.3g} units")
        if kind == "on the spot" and len(fr) > 4:
            belt = feet.contacts({k: np.array(v) for k, v in track.items()}, 1 / fps, height, dist)[1]
            if np.linalg.norm(belt) > 0:
                print(f"   its feet run over a floor moving at ({belt[0]:.3g}, {belt[1]:.3g}): play it while moving the character at {np.linalg.norm(belt):.4g} units/s the other way")
        if not (a.to_root or a.in_place or a.to_hips):
            continue
        t = np.linspace(0, 1, len(fr))[:, None]
        if a.path == "line":
            path, head = xy[:1] + t * (xy[-1:] - xy[:1]), t[:, 0] * yaw[-1]
        elif a.path == "smooth":
            path, head = low_pass(xy, 0.2 * fps), low_pass(yaw[:, None], 0.2 * fps)[:, 0]
        else:
            path, head = xy, yaw
        if not a.heading:
            head = np.zeros(len(fr))
        lead = np.tile(np.eye(4), (len(fr), 1, 1))       # rigid move of the ground frame since the first frame, about the pelvis
        lead[:, 0, 0] = lead[:, 1, 1] = np.cos(head)
        lead[:, 1, 0], lead[:, 0, 1] = np.sin(head), -np.sin(head)
        lead[:, :2, 3] = path - np.einsum("tij,j->ti", lead[:, :2, :2], xy[0])

        # motion on the object is folded into the bones
        moving = [fc for fc in bl.fcurves(arm) if fc.data_path in ("location", "rotation_euler", "rotation_quaternion")]
        bl.set_frame(int(lo))
        still = arm.matrix_world.copy()
        if moving:
            print("   folding the motion of the armature object into the bones")
            coll = bl.fcurves(arm)
            for fc in moving:
                coll.remove(fc)
            arm.matrix_world = still
        inv = np.linalg.inv(np.array(still))
        Wr = np.array(bl.rest_world(arm, root)) if root else np.array(still)
        if a.to_root:
            new_root = lead @ Wr
            goal = {k: W[k] for k in kids}
        elif a.to_hips:
            new_root = np.tile(Wr, (len(fr), 1, 1))
            goal = {k: W[k] for k in kids}
        else:
            new_root = np.tile(Wr, (len(fr), 1, 1))
            goal = {k: np.linalg.inv(lead) @ W[k] for k in kids}
            v = (path[-1] - path[0]) / max(secs, 1e-6)
            if np.linalg.norm(v) > 1e-3 * height:
                print(f"   removed {np.linalg.norm(v):.4g} units/s towards ({v[0]:.3g}, {v[1]:.3g}): move the character at exactly this speed, or the feet slide")
        for b in ([root] if root else []) + kids:
            pb, bone = arm.pose.bones[b], arm.data.bones[b]
            if pb.constraints:
                sys.exit(f"STOP: {b} is constrained. Run this on the baked skeleton, not on a rig.")
            if b == root:
                base, want = np.tile(np.array(bone.matrix_local), (len(fr), 1, 1)), inv @ new_root
            else:
                up = inv @ new_root if root else np.tile(np.eye(4), (len(fr), 1, 1))
                rel = np.linalg.inv(np.array(bone.parent.matrix_local)) @ np.array(bone.matrix_local) if root else np.array(bone.matrix_local)
                base, want = up @ rel, inv @ goal[b]
            basis = np.linalg.inv(base) @ want
            loc, rots, last = basis[:, :3, 3], [], None
            for M in basis:
                q = Matrix(M.tolist()).to_quaternion()
                if pb.rotation_mode in ("QUATERNION", "AXIS_ANGLE"):
                    if last is not None and last.dot(q) < 0:
                        q.negate()
                    rots.append(list(q))
                    last = q
                else:
                    last = q.to_euler(pb.rotation_mode, last) if last else q.to_euler(pb.rotation_mode)
                    rots.append(list(last))
            if pb.rotation_mode == "AXIS_ANGLE":
                pb.rotation_mode = "QUATERNION"
            bl.write_curves(arm, pb, "location", loc, lo)
            bl.write_curves(arm, pb, "rotation_quaternion" if pb.rotation_mode == "QUATERNION" else "rotation_euler", rots, lo)
        worst = 0.0
        for i, f in enumerate(fr):
            bl.set_frame(int(f))
            for k in kids:
                worst = max(worst, float(np.linalg.norm(np.array(bl.world(arm, k))[:3, 3] - goal[k][i][:3, 3])))
        print(f"   checked: joints under the root are within {worst / height:.2e} heights of where they should be")
        if worst > 1e-3 * height:
            print("   STOP the result does not match; look for scaled bones or inheritance switched off")
            sys.exit(1)
    if now:
        bl.assign_action(arm, now)
    if a.out:
        bl.save(a.out)
        print("SAVED " + a.out)
    if a.glb:
        bpy.ops.export_scene.gltf(filepath=os.path.abspath(a.glb), export_format="GLB", export_animation_mode="ACTIONS", export_optimize_animation_size=False, export_anim_slide_to_zero=True)
        print("SAVED " + a.glb)


if __name__ == "__main__":
    main()
