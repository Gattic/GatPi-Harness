"""Bring baked skeleton motion onto a control rig made by build_control_rig.py, with only as many keys as it needs.

    blender -b --python to_controls.py -- --rig char_rig.blend --motion retargeted.blend --out shot.blend
        [--action NAME] [--all-actions] [--tolerance 1.0] [--ik-arms] [--every-frame]

Both files must hold the same skeleton (same bone names and rest pose): retarget first, control rig second. Legs go to IK, arms to
FK unless --ik-arms, spine and fingers to their own controls, masters stay free as clean offsets for the animator.
Every control is solved on every frame first, then keys are added where the curve strays most until all stay within the tolerance
(degrees, and the matching distance at arm's length). The deform bones are compared with the source motion at the end.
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

FINGERS = ("thumb", "index", "middle", "ring", "pinky")


def thin(arm, pb, path, frames, values, tol):
    """Fewest shared keys that keep an auto-clamped curve within tol of every sample."""
    v = np.array(values)
    if np.ptp(v, axis=0).max() < tol * 0.25:
        keep = [0]
    else:
        keep = sorted({0, len(v) - 1, *(int(i) for c in range(v.shape[1]) for i in (v[:, c].argmin(), v[:, c].argmax()))})
    full = pb.path_from_id(path)
    while True:
        bl.write_curves(arm, pb, path, [v[i] for i in keep], frames=[frames[i] for i in keep], interpolation="BEZIER")
        fcs = sorted((f for f in bl.fcurves(arm) if f.data_path == full), key=lambda f: f.array_index)
        err = np.abs(np.array([[f.evaluate(t) for f in fcs] for t in frames]) - v).max(1)
        if err.max() <= tol or len(keep) == len(v):
            return len(keep)
        # one key per stretch that is out, at its worst frame
        for a, b in zip(keep, keep[1:] + [len(v)]):
            seg = err[a + 1:b]
            if len(seg) and seg.max() > tol:
                keep.append(a + 1 + int(seg.argmax()))
        if err.max() > tol and len(set(keep)) == len(keep):
            worst = int(err.argmax())
            if worst not in keep:
                keep.append(worst)
        keep = sorted(set(keep))


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--rig", required=True)
    ap.add_argument("--motion", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--action")
    ap.add_argument("--all-actions", action="store_true")
    ap.add_argument("--tolerance", type=float, default=1.0)
    ap.add_argument("--ik-arms", action="store_true")
    ap.add_argument("--every-frame", action="store_true")
    a = ap.parse_args(bl.script_args())

    bl.open_file(a.motion)
    arm = bl.armature()
    current = arm.animation_data.action if arm.animation_data else None
    acts = [x for x in bpy.data.actions if x.name == a.action] if a.action else list(bpy.data.actions) if a.all_actions else [current or (list(bpy.data.actions) or [None])[0]]
    if not acts or acts[0] is None:
        sys.exit(f"STOP: no matching action in {a.motion}; there are {[x.name for x in bpy.data.actions]}")
    fps = bpy.context.scene.render.fps
    clips, rest = [], {b.name: bl.rest_world(arm, b.name).normalized() for b in arm.data.bones}
    for act in acts:
        bl.assign_action(arm, act)
        lo, hi = (round(x) for x in act.frame_range)
        poses = []
        for f in range(lo, hi + 1):
            bl.set_frame(f)
            poses.append({b.name: bl.world(arm, b.name).normalized() for b in arm.data.bones})
        clips.append((act.name, lo, poses))

    bl.open_file(a.rig)
    bpy.context.scene.render.fps = fps
    arm = bl.armature()
    if "control_rig" not in arm:
        sys.exit("STOP: --rig is not a rig made by build_control_rig.py")
    m = bonemap.load(arm)
    f_map = bonemap.flat(m)
    P, B = arm.pose.bones, arm.data.bones
    unknown = [b for b in f_map.values() if b not in rest]
    if unknown:
        sys.exit(f"STOP: the motion file has another skeleton; missing there: {unknown[:6]}")
    off = {r: max((bl.rest_world(arm, b).normalized().translation - rest[b].translation).length, math.radians(bl.angle_between(bl.rest_world(arm, b), rest[b]))) for r, b in f_map.items()}
    if max(off.values()) > 0.01:
        r = max(off, key=off.get)
        sys.exit(f"STOP: rest poses differ ({r} by {off[r]:.3f}). Build the control rig on the same skeleton the motion was retargeted to.")

    # controls in dependency order: (control, role whose motion it takes, moves as well as turns)
    steps = [[("CTL-root", "root", True)] if m.get("root") else [], [("CTL-torso", "hips", True)]]
    steps += [[(f"CTL-spine.{i}", f"spine.{i}", False)] for i in range(len(m["spine"]))]
    steps += [[(f"CTL-neck.{i}", f"neck.{i}", False)] for i in range(len(m["neck"]))]
    steps += [[("CTL-head", "head", False)], [(f"CTL-clavicle.{s}", f"clavicle.{s}", False) for s in "LR"]]
    arms = [[(f"CTL-{x}.fk.{s}", f"{x}.{s}", False) for s in "LR"] for x in ("upper_arm", "forearm", "hand")]
    steps += [[(f"CTL-hand.ik.{s}", f"hand.{s}", True) for s in "LR"]] if a.ik_arms else arms
    steps += [[(f"CTL-foot.ik.{s}", f"foot.{s}", True) for s in "LR"], [(f"CTL-toe.ik.{s}", f"toe.{s}", False) for s in "LR"]]
    steps += [[(f"CTL-{f}.{i}.{s}", f"{f}.{i}.{s}", False) for f in FINGERS for s in "LR"] for i in range(3)]
    steps = [[(c, r, t) for c, r, t in g if c in P and r in f_map] for g in steps]
    poles = [(f"CTL-knee.pole.{s}", f"thigh.{s}", f"shin.{s}", f"foot.{s}") for s in "LR"]
    if a.ik_arms:
        poles += [(f"CTL-elbow.pole.{s}", f"upper_arm.{s}", f"forearm.{s}", f"hand.{s}") for s in "LR"]
    Wi = arm.matrix_world.inverted()
    unit = arm.matrix_world.to_scale().x
    S = P["CTL-settings"]
    mode = {f"ik_leg.{s}": 1.0 for s in "LR"} | {f"ik_arm.{s}": float(a.ik_arms) for s in "LR"} | {"head_free": 0.0, "arm_free.L": 0.0, "arm_free.R": 0.0}
    mode = {k: v for k, v in mode.items() if k in S}
    height = (rest[f_map["head"]].translation - rest[f_map["foot.L"]].translation).length
    failed = False
    for name, lo, poses in clips:
        bl.mute_animation(arm)
        bl.clear_pose(arm)
        for k, v in mode.items():
            S[k] = v
        bl.refresh(arm)
        rows, last = {}, {}
        for pose in poses:
            D = {r: pose[b] @ rest[b].inverted() for r, b in f_map.items()}
            for group in steps:
                for c, r, moves in group:
                    P[c].matrix = Wi @ D[r] @ arm.matrix_world @ B[c].matrix_local
                    if not moves:
                        P[c].location = (0, 0, 0)
                    P[c].scale = (1, 1, 1)
                if group:
                    bl.refresh(arm)
            for c, up, mid, end in poles:
                H, K, E = (pose[f_map[r]].translation for r in (up, mid, end))
                axis = (E - H).normalized()
                out = (K - H) - axis * (K - H).dot(axis)
                front = D[up].to_3x3() @ ((bl.rest_world(arm, c).translation - rest[f_map[mid]].translation))
                front = (front - axis * front.dot(axis)).normalized()
                w = min(1.0, max(0.0, (out.length / height - 0.004) / 0.016))
                side = (out.normalized() * w + front * (1 - w)).normalized() if out.length > 1e-7 else front
                reach = (B[c].head_local - B[f_map[mid]].head_local).length * unit
                P[c].matrix = Matrix.Translation(Wi @ (K + side * reach)) @ P[c].matrix.to_3x3().to_4x4()
            bl.refresh(arm)
            for c in [x[0] for g in steps for x in g] + [x[0] for x in poles]:
                pb = P[c]
                if pb.rotation_mode == "QUATERNION":
                    rot = pb.rotation_quaternion.copy()
                    if c in last and last[c].dot(rot) < 0:
                        rot.negate()
                else:
                    rot = pb.rotation_euler.copy()
                    if c in last:
                        rot.make_compatible(last[c])
                last[c] = rot
                rows.setdefault(c, ([], []))
                rows[c][0].append(list(pb.location))
                rows[c][1].append(list(rot))
        act = bpy.data.actions.new(name)
        act.use_fake_user = True
        arm.animation_data.action = act
        if hasattr(act, "slots") and not act.slots:
            arm.animation_data.action_slot = act.slots.new(id_type="OBJECT", name=arm.name)
        frames = list(range(lo, lo + len(poses)))
        tol, total, moving = math.radians(a.tolerance), 0, {c for g in steps for c, _, t in g if t} | {p[0] for p in poles}
        for c, (loc, rot) in rows.items():
            pb = P[c]
            jobs = [("rotation_quaternion" if pb.rotation_mode == "QUATERNION" else "rotation_euler", rot, tol)] if c not in {p[0] for p in poles} else []
            if c in moving:
                jobs.append(("location", loc, (4 if ".pole." in c else 0.25) * tol * height / unit * 0.5))
            for path, v, t in jobs:
                if a.every_frame:
                    bl.write_curves(arm, pb, path, v, lo)
                    total += len(v)
                else:
                    total += thin(arm, pb, path, frames, v, t)
        for k in mode:
            S.keyframe_insert(f'["{k}"]', frame=lo, group="CTL-settings")
        worst = {}
        for f, pose in zip(frames, poses):
            bl.set_frame(f)
            for r, b in f_map.items():
                if r == "root":
                    continue
                W = bl.world(arm, b)
                e = (bl.angle_between(W, pose[b]), (W.translation - pose[b].translation).length / height * 100)
                worst[r] = max(worst.get(r, (0, 0, 0)), (*e, f))
        r1, r2 = max(worst, key=lambda r: worst[r][0]), max(worst, key=lambda r: worst[r][1])
        full = len(poses) * len(rows)
        print(f"CLIP {name}: {total} control keys for {len(rows)} controls over {len(poses)} frames ({total / max(1, full):.0%} of keying every frame)")
        print(f"  against the source motion: worst turn {worst[r1][0]:.2f} deg ({r1}, frame {worst[r1][2]}), worst place {worst[r2][1]:.2f} % of height ({r2}, frame {worst[r2][2]})")
        if worst[r1][0] > 6 * a.tolerance + 1 or worst[r2][1] > 2:
            print("  << larger than the tolerance explains: a limb out of IK reach, or controls with limits")
            failed = True
    bpy.context.scene.frame_start, bpy.context.scene.frame_end = clips[0][1], clips[0][1] + max(len(c[2]) for c in clips) - 1
    bl.save(a.out)
    print("SAVED " + a.out)
    sys.exit(failed)


if __name__ == "__main__":
    main()
