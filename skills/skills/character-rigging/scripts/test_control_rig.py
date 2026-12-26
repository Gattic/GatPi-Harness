"""Prove that a rig made by build_control_rig.py behaves, with numbers instead of a glance.

    blender -b --python test_control_rig.py -- rig.blend [--armature NAME] [--json report.json] [--poses 24]

Lengths are judged against the character's height, so the same limits hold for a mouse and a giant. Exit code 1 on failure.
Checks: rest pose untouched, no driver needing script permission, no dependency cycle, IK precision, smooth poles,
foot pivots that stay on the ground, planted feet, both snap directions, a switch that does not move between frames,
space switches, limb length, unit scale on everything that deforms.
"""
import argparse
import math
import os
import random
import sys
import tempfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
sys.dont_write_bytecode = True  # skills are installed by digest: leave no __pycache__ beside the scripts
import bpy
from mathutils import Euler, Matrix, Vector

import bl
import bonemap
import feet
import rig_ui

RESULTS = []


def check(name, ok, detail):
    RESULTS.append({"test": name, "pass": bool(ok), "detail": detail})
    print(f"{'PASS' if ok else 'FAIL'}  {name:46s} {detail}")


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("rig")
    ap.add_argument("--armature")
    ap.add_argument("--json")
    ap.add_argument("--poses", type=int, default=24, help="random poses per limb")
    a = ap.parse_args(bl.script_args())
    bl.open_file(a.rig)
    arm = bl.armature(a.armature)
    if "control_rig" not in arm:
        sys.exit(f"{arm.name} was not built by build_control_rig.py")
    m = bonemap.load(arm)
    P, B, S = arm.pose.bones, arm.data.bones, arm.pose.bones[rig_ui.SETTINGS]
    bl.mute_animation(arm)
    rnd = random.Random(7)
    solver = [n for n in P.keys() if n.startswith("MCH-") and n.endswith((".ik.L", ".ik.R"))]     # hold the IK start pose
    defaults = {k: S[k] for k in S.keys() if isinstance(S[k], (int, float))}
    roles = bonemap.flat(m)
    deform = [b.name for b in B if b.use_deform]

    def reset(**props):
        bl.clear_pose(arm, keep=solver)
        for k, v in {**defaults, **{k.replace("__", "."): v for k, v in props.items()}}.items():
            S[k] = v
        bl.refresh(arm)

    def put(name, matrix):
        P[name].matrix = matrix
        bl.refresh(arm)

    def pose():
        return {b: P[b].matrix.copy() for b in deform}

    def compare(x, y, names=None):
        names = names or x
        return (max((x[b].translation - y[b].translation).length for b in names),
                max(bl.angle_between(x[b].to_3x3().normalized().to_4x4(), y[b].to_3x3().normalized().to_4x4()) for b in names))

    reset()
    H = (B[m["head"]].head_local - B[m["foot.L"]].head_local).length
    mm = lambda d: f"{d / H * 1000:.2f} per mille of height"
    TOL = 0.0008 * H                                    # 1.2 mm on a 1.7 m character

    # ---- the rig must not disturb what it was built on
    rest = {b: B[b].matrix_local.copy() for b in deform}
    for ik in (0, 1):
        reset(**{f"ik_{k}__{s}": float(ik) for k in ("arm", "leg") for s in "LR"})
        d, r = compare(rest, pose())
        check(f"rest pose untouched, all limbs {'IK' if ik else 'FK'}", d < TOL and r < 0.3, f"{mm(d)}, {r:.3f} deg")
    reset()

    bad = [f.data_path for f in arm.animation_data.drivers if f.driver.type == "SCRIPTED" and not f.driver.is_simple_expression]
    broken = [f.data_path for f in arm.animation_data.drivers if not f.driver.is_valid]
    check("drivers run without script permission", not bad and not broken, f"{len(arm.animation_data.drivers)} drivers, {len(bad)} complex, {len(broken)} broken")

    with tempfile.TemporaryFile(mode="w+b") as log:     # Blender reports cycles from C, so listen at the file descriptor
        sys.stdout.flush()
        keep = os.dup(1), os.dup(2)
        os.dup2(log.fileno(), 1), os.dup2(log.fileno(), 2)
        try:
            probe = bpy.data.objects.new("relations probe", None)       # a new object forces the graph to be rebuilt
            bpy.context.scene.collection.objects.link(probe)
            bpy.context.view_layer.update()
            bpy.data.objects.remove(probe)
            bpy.context.view_layer.update()
        finally:
            sys.stdout.flush()
            os.dup2(keep[0], 1), os.dup2(keep[1], 2)
        log.seek(0)
        text = log.read().decode(errors="replace").lower()
    check("no dependency cycle", "cycle" not in text, "clean" if "cycle" not in text else text.strip()[:200])

    # ---- limbs
    for kind, (A, Bj, C, joint) in rig_ui.LIMBS.items():
        for s in "LR":
            limb = f"{kind}.{s}"
            goal = f"CTL-{'hand' if kind == 'arm' else 'foot'}.ik.{s}"
            up_, lo_, en_ = m[f"{A}.{s}"], m[f"{Bj}.{s}"], m[f"{C}.{s}"]
            l1 = (B[lo_].head_local - B[up_].head_local).length
            l2 = (B[en_].head_local - B[lo_].head_local).length
            sw = {f"ik_{kind}__{s}": 1.0}
            reset(**sw)
            home = P[goal].matrix.copy()
            root = P[up_].head.copy()
            tip0 = home.translation - root

            worst, flips, pops, last = 0, 0, 0.0, None
            steps = 240                                 # one closed path through the reachable zone, up to 96 % extension
            for i in range(steps + 1):
                t = 2 * math.pi * i / steps
                swing = Euler((0.55 * math.sin(t), 0.35 * math.sin(2 * t), 0.5 * math.cos(t) - 0.5)).to_matrix()
                reach = (l1 + l2) * (0.72 + 0.24 * math.cos(3 * t))
                put(goal, Matrix.Translation(root + (swing @ tip0).normalized() * reach) @ home.to_3x3().to_4x4())
                a_, b_, c_ = P[up_].head.copy(), P[lo_].head.copy(), P[en_].head.copy()
                worst = max(worst, (c_ - P[goal].head).length)
                fold = -(P[f"MCH-{Bj}.{s}"].matrix.to_3x3().col[2])
                axis = (c_ - a_).normalized()
                out = (b_ - a_) - axis * (b_ - a_).dot(axis)
                flips += out.length > 0.02 * l1 and out.dot(fold) < 0
                if last:
                    moved = max((c_ - last[1]).length, 1e-6)
                    pops = max(pops, (b_ - last[0]).length / moved)
                last = b_, c_
            check(f"{limb} IK reaches its target", worst < TOL, mm(worst))
            check(f"{limb} {joint} never flips", flips == 0, f"{flips} of {steps} samples on the wrong side")
            check(f"{limb} {joint} moves smoothly", pops < 6, f"at most {pops:.1f} x the speed of the {C}")

            put(goal, Matrix.Translation(root + tip0.normalized() * (l1 + l2) * 1.25) @ home.to_3x3().to_4x4())
            stretch = max(abs((P[lo_].head - P[up_].head).length / l1 - 1), abs((P[en_].head - P[lo_].head).length / l2 - 1))
            check(f"{limb} keeps its length out of reach", stretch < 0.002, f"{stretch:.2%} change")

            fk_err = ik_err = (0.0, 0.0)
            for _ in range(a.poses):
                reset(**{f"ik_{kind}__{s}": 0.0})
                P[f"CTL-{A}.fk.{s}"].rotation_euler = [rnd.uniform(-0.8, 0.8) for _ in range(3)]
                P[f"CTL-{Bj}.fk.{s}"].rotation_euler = (rnd.uniform(0.02, 2.2), 0, 0)
                P[f"CTL-{C}.fk.{s}"].rotation_euler = [rnd.uniform(-0.5, 0.5) for _ in range(3)]
                P["CTL-torso"].rotation_euler = [rnd.uniform(-0.3, 0.3) for _ in range(3)]
                bl.refresh(arm)
                before = pose()
                rig_ui.snap(arm, limb, "IK")
                ik_err = tuple(map(max, ik_err, compare(before, pose())))
                P[goal].location = P[goal].location + Vector([rnd.uniform(-0.05, 0.05) * H for _ in range(3)])
                if kind == "leg":
                    P[f"CTL-foot.roll.{s}"].rotation_euler = (rnd.uniform(-1.0, 0.4), rnd.uniform(-0.2, 0.2), 0)
                bl.refresh(arm)
                before = pose()
                rig_ui.snap(arm, limb, "FK")
                fk_err = tuple(map(max, fk_err, compare(before, pose())))
            check(f"{limb} snap FK to IK", ik_err[0] < 2 * TOL and ik_err[1] < 0.5, f"{mm(ik_err[0])}, {ik_err[1]:.3f} deg over {a.poses} poses")
            check(f"{limb} snap IK to FK", fk_err[0] < 2 * TOL and fk_err[1] < 0.5, f"{mm(fk_err[0])}, {fk_err[1]:.3f} deg over {a.poses} poses")

            reset(**{f"ik_{kind}__{s}": 0.0})
            P[f"CTL-{A}.fk.{s}"].rotation_euler = (0.4, 0.2, -0.3)
            P[f"CTL-{Bj}.fk.{s}"].rotation_euler = (0.9, 0, 0)
            bl.refresh(arm)
            before = pose()
            rig_ui.snap(arm, limb, "IK")
            drift = 0
            for i in range(11):                         # motion blur samples between frames, so test between the modes
                S[f"ik_{limb}"] = i / 10
                bl.refresh(arm)
                drift = max(drift, compare(before, pose())[0])
            check(f"{limb} switch is still at every blend value", drift < 2 * TOL, mm(drift))

    # ---- feet
    skinned = any(me.vertex_groups.get(m["foot.L"]) for me in bl.skinned_meshes(arm))
    reset()
    sole, _ = feet.sole(arm, m)
    for s in "LR":
        reset(**{f"ik_leg__{s}": 1.0})
        roll = P[f"CTL-foot.roll.{s}"]
        points = {}
        for tag in ("heel", "tip", "left", "right"):
            points[tag] = B[f"MCH-roll.{tag}.{s}"].head_local.copy()
        up = (arm.matrix_world.inverted().to_3x3() @ Vector((0, 0, 1))).normalized()
        foot, toe = m[f"foot.{s}"], m.get(f"toe.{s}")
        if skinned:                                     # judged by the shoe itself, not by the pivots' own idea of where they are
            real = {k[0]: arm.matrix_world.inverted() @ Vector(p) for k, (_, p) in sole.items() if k[1] == s}
            ahead = real["ball"] - real["heel"]
            ahead = (ahead - up * ahead.dot(up)).normalized()
            off = {tag: max(abs((points[tag] - real[tag]).dot(ahead)), abs((points[tag] - real[tag]).dot(up))) for tag in ("heel", "tip") if tag in real}
            # an upturned toe leaves the floor before the shoe ends, so the tip has more room than the heel
            check(f"foot.{s} heel and tip pivots sit on the shoe", off["heel"] < 0.012 * H and off.get("tip", 0) < 0.025 * H, ", ".join(f"{t} {mm(v)} away" for t, v in off.items()))

        def carried(bone, p):
            return P[bone].matrix @ B[bone].matrix_local.inverted() @ p
        roll.rotation_euler = (0.4, 0, 0)
        bl.refresh(arm)
        slip = (carried(foot, points["heel"]) - points["heel"]).length
        rise = (carried(toe or foot, points["tip"]) - points["tip"]).dot(up)
        check(f"foot.{s} rolls back on the heel", slip < TOL and rise > 0.01 * H, f"heel slips {mm(slip)}, toes rise {mm(rise)}")
        roll.rotation_euler = (-0.6, 0, 0)
        bl.refresh(arm)
        lift = (carried(foot, points["heel"]) - points["heel"]).dot(up)
        slip = (carried(toe or foot, points["tip"]) - points["tip"]).length
        check(f"foot.{s} peels the heel, toes stay flat", (slip < TOL or not toe) and lift > 0.01 * H, f"toes slip {mm(slip)}, heel rises {mm(lift)}")
        roll.rotation_euler = (-1.3, 0, 0)
        bl.refresh(arm)
        slip = (carried(toe or foot, points["tip"]) - points["tip"]).length
        check(f"foot.{s} tips over the toes past the break", slip < TOL, f"tip slips {mm(slip)}")
        for sign, tag in ((1, "right"), (-1, "left")):
            roll.rotation_euler = (0, 0.3 * sign, 0)
            bl.refresh(arm)
            slip = (carried(foot, points[tag]) - points[tag]).length
            check(f"foot.{s} banks on its {tag} edge", slip < TOL, f"edge slips {mm(slip)}")

    reset(ik_leg__L=1.0, ik_leg__R=1.0)
    before = pose()
    P["CTL-torso"].location = Vector((0.03, -0.02, -0.05)) * H
    P["CTL-torso"].rotation_euler = (0.1, 0.05, 0.25)
    P["CTL-hips"].rotation_euler = (0.1, 0.1, 0.1)
    bl.refresh(arm)
    d, r = compare(before, pose(), [m["foot.L"], m["foot.R"]] + [m[k] for k in ("toe.L", "toe.R") if k in m])
    check("feet stay planted under a moving body", d < TOL and r < 0.1, f"{mm(d)}, {r:.3f} deg")

    reset(ik_arm__L=1.0)
    P["CTL-hand.ik.L"].location = (0.05 * H, 0.04 * H, 0.02 * H)
    P["CTL-chest"].rotation_euler = (0.3, 0.2, 0.1)
    bl.refresh(arm)
    keep, worst = P[m["hand.L"]].matrix.copy(), 0
    for space in (2, 3, 1, 4, 0):
        rig_ui.switch_space(arm, "CTL-hand.ik.L", "space_hand.L", space)
        worst = max(worst, (P[m["hand.L"]].matrix.translation - keep.translation).length)
    check("hand space switches without a jump", worst < TOL, mm(worst))

    reset()
    P["CTL-root"].scale = (1.4,) * 3
    for n in P.keys():
        if n.startswith("CTL-") and ".fk." in n:
            P[n].rotation_euler = (0.5, 0, 0)
    bl.refresh(arm)
    worst = max(abs(c - 1) for b in roles.values() for c in P[b].matrix.to_scale())
    check("deform bones carry no scale", worst < 1e-4, f"largest deviation {worst:.5f} with the root scaled 1.4")
    reset()

    failed = [r for r in RESULTS if not r["pass"]]
    print(f"\n{len(RESULTS) - len(failed)} of {len(RESULTS)} tests pass")
    if a.json:
        bl.write_json(a.json, RESULTS)
    sys.stdout.flush()
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
