"""Block a walk or run as key poses on a control rig: planted feet that cannot slide, weight in the hips, and few enough keys
to restyle by hand.

    blender -b --python gait.py -- rig.blend out.blend walk|run|sneak|tired|heavy|proud [--set '{"step": 0.8, "lean": 4}']
                                   [--travel 4] [--table walk.json]

It writes a pose table for animate.py (keep it with --table and edit that), not a baked motion. Feet get their own keys:
during stance the foot control moves back in a straight line at ground speed, with linear keys, so sliding is impossible by
construction; heel strike, foot flat, heel off and toe off are separate poses of the roll control. The hips are then lowered
just enough that no planted leg reaches past --set max_reach. --travel N moves the root forward for N cycles.

Parameters (lengths in leg lengths, angles in degrees, defaults per style below):
  step length of one step   step_s seconds per step for a 0.9 m leg (scaled by the square root of leg length)   duty share of
  the cycle a foot is on the ground (under 0.5 = flight)   reach_ahead share of the stance travelled in front of the hip
  lift  foot clearance   width  stance width, 1 = hip width   bob  hip travel, top to bottom   low / high  when in the step the
  hips are lowest / highest   sway  toward the standing foot   hip_turn hip_drop chest_turn lean  swing [back, forward]
  elbow [back, forward]   arm_out   strike / toe_off  foot angles   crouch  extra bend   nod   overlap frames of arm lag
In a run the bounce is not free: over a step of T seconds a body in flight can only travel about 0.5 * T * T metres from top
to bottom. More bounce needs a slower step, or it reads as being yanked down.
Run it, look at it with review_sheet.py, then change what the CHARACTER needs. The defaults are neutral, which is to say dull.
"""
import argparse
import json
import math
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
sys.dont_write_bytecode = True  # skills are installed by digest: leave no __pycache__ beside the scripts
import bpy
from mathutils import Vector

import animate
import bl

WALK = dict(step=0.74, step_s=0.52, duty=0.60, reach_ahead=0.42, lift=0.10, width=0.55, bob=0.045, low=0.22, high=0.72, sway=0.035,
            hip_turn=6, hip_drop=4, chest_turn=7, lean=3, swing=[-22, 18], elbow=[14, 32], arm_out=0.16, strike=20, toe_off=48, crouch=0.0,
            nod=2, max_reach=0.985, overlap=1, head_free=1)
STYLES = {
    "walk": {},
    "run": dict(step=1.35, step_s=0.33, duty=0.34, reach_ahead=0.38, lift=0.32, width=0.25, bob=0.066, low=0.30, high=0.86, sway=0.015, hip_turn=9,
                hip_drop=5, chest_turn=12, lean=10, swing=[-48, 30], elbow=[85, 105], arm_out=0.2, strike=4, toe_off=58, nod=3, max_reach=0.96),
    "sneak": dict(step=0.62, step_s=0.95, duty=0.72, reach_ahead=0.55, lift=0.16, width=0.7, bob=0.03, sway=0.06, hip_turn=8, hip_drop=2,
                  chest_turn=3, lean=20, swing=[-5, 22], elbow=[70, 85], strike=-12, toe_off=35, crouch=0.10, nod=-12),
    "tired": dict(step=0.55, step_s=0.72, duty=0.68, lift=0.045, bob=0.03, low=0.30, sway=0.06, hip_turn=4, hip_drop=6, chest_turn=3, lean=13,
                  swing=[-8, 10], elbow=[8, 16], strike=8, toe_off=34, crouch=0.02, nod=16, overlap=3, head_free=0),
    "heavy": dict(step=0.70, step_s=0.68, duty=0.68, width=1.05, bob=0.06, low=0.26, sway=0.085, hip_turn=9, hip_drop=3, chest_turn=10, lean=2,
                  swing=[-16, 12], elbow=[24, 34], arm_out=0.42, strike=14, toe_off=36, overlap=2),
    "proud": dict(step=0.86, step_s=0.56, duty=0.60, width=0.4, bob=0.055, sway=0.03, hip_turn=8, hip_drop=5, chest_turn=12, lean=-3,
                  swing=[-28, 24], elbow=[12, 24], strike=24, toe_off=52, nod=-5),
}


def table_for(p, who, fps):
    """The pose table. Phases are shares of the full cycle, counted from the left heel strike."""
    pct = 100 * who.leg / who.height                    # leg lengths to the table's percent-of-height
    scale = math.sqrt(who.leg * who.arm.matrix_world.to_scale()[0] / 0.9)
    half = max(3, round(p["step_s"] * scale * fps))
    N = 2 * half
    d = p["duty"]
    travel = 2 * p["step"] * d * pct                    # ground covered during one stance
    ahead, behind = travel * p["reach_ahead"], -travel * (1 - p["reach_ahead"])
    m = who.m
    hip_half = abs((who.B[m["thigh.L"]].head_local - who.B[m["thigh.R"]].head_local).dot(who.left)) / 2
    inward = -hip_half * (1 - p["width"]) / who.height * 100
    keys = {}

    def key(phase, only, pose, ease="smooth"):
        phase = phase % 1.0
        for f in ([0, N] if phase < 1e-6 else [phase * N]):
            k = keys.setdefault((round(f, 2), tuple(only)), {"frame": 1 + round(f, 2), "name": f"{only[0]}@{f:.1f}", "only": list(only), "pose": {}, "ease": ease})
            k["pose"].update(pose)

    for s, off in (("L", 0.0), ("R", 0.5)):
        foot, roll = f"foot.ik.{s}", f"foot.roll.{s}"
        up = p["lift"] * pct
        key(off, [foot], {foot: {"loc": [inward, ahead, 0], "turn": 5}}, "linear")
        key(off + d, [foot], {foot: {"loc": [inward, behind, 0], "turn": 5}})
        w = 1 - d
        key(off + d + 0.22 * w, [foot], {foot: {"loc": [inward * 0.9, behind + 0.16 * travel, up * (0.55 if d > 0.5 else 0.8)], "turn": 5}})
        key(off + d + 0.55 * w, [foot], {foot: {"loc": [inward * 0.8, (ahead + behind) / 2 + 0.22 * travel, up]}})
        key(off + d + 0.86 * w, [foot], {foot: {"loc": [inward, ahead + 0.03 * travel, up * 0.28], "turn": 5}})
        strike = {"toe": p["strike"]} if p["strike"] >= 0 else {"heel": -p["strike"]}
        key(off, [roll], {roll: strike})
        key(off + 0.16 * d, [roll], {roll: {"heel": 0}}, "linear")
        key(off + (0.50 if d > 0.5 else 0.40) * d, [roll], {roll: {"heel": 0}})
        key(off + (0.78 if d > 0.5 else 0.70) * d, [roll], {roll: {"heel": 0.42 * p["toe_off"]}})
        key(off + d, [roll], {roll: {"heel": p["toe_off"]}})
        key(off + d + 0.25 * w, [roll], {roll: {"heel": p["toe_off"] * 0.8}})
        key(off + d + 0.86 * w, [roll], {roll: strike})

    level = -p["crouch"] * pct
    bob, sway = p["bob"] * pct / 2, p["sway"] * pct
    for k in (0, 1):                                    # k = 0: standing on the left foot
        o, sg = 0.5 * k, 1 if k == 0 else -1
        for name, at, z in (("strike", 0.0, -0.35), ("low", p["low"] / 2, -1), ("high", p["high"] / 2, 1)):
            x = {"strike": 0.0, "low": 0.75, "high": 0.8}[name] * sway * sg
            key(o + at, ["torso"], {"torso": {"loc": [x, 0, level + z * bob], "lean": p["lean"] + (1.5 if name == "low" else 0)}})
        key(o, ["hips"], {"hips": {"turn": -p["hip_turn"] * sg, "tilt": 0}})
        key(o + 0.14, ["hips"], {"hips": {"turn": -0.3 * p["hip_turn"] * sg, "tilt": -p["hip_drop"] * sg}})
        key(o, ["chest"], {"chest": {"turn": p["chest_turn"] * sg}})
        key(o + p["low"] / 2, ["head"], {"head": {"nod": p["nod"] + 2}})
        key(o + p["high"] / 2, ["head"], {"head": {"nod": p["nod"] - 1}})
    for s, off in (("L", 0.5), ("R", 0.0)):             # the arm is forward when the OTHER leg strikes
        for at, i in ((0.0, 1), (0.5, 0)):
            a = math.radians(p["swing"][i])
            cross = p["arm_out"] * (0.35 if i else 1.1)  # hands come in toward the midline in front, clear the hip behind
            key(off + at, [f"upper_arm.fk.{s}"], {f"upper_arm.fk.{s}": {"aim": [cross, math.sin(a), -math.cos(a)], "fold": [-0.14, 1, 0.35 + math.sin(a)]}})
            key(off + at, [f"forearm.fk.{s}"], {f"forearm.fk.{s}": {"bend": p["elbow"][i]}})
            key(off + at, [f"hand.fk.{s}"], {f"hand.fk.{s}": [6 if i else -8, 0, 0]})
        if f"CTL-fist.{s}" in who.P:                    # a rig without fingers has no fist to curl
            key(0, [f"fist.{s}"], {f"fist.{s}": 28 if p["duty"] > 0.5 else 55})
    lag = {f"{b}.fk.{s}": round(f * p["overlap"], 2) for b, f in (("upper_arm", 0.35), ("forearm", 1.0), ("hand", 1.9)) for s in "LR"}
    lag.update({"chest": 0.5 * p["overlap"], "head": p["overlap"]})
    speed = 2 * p["step"] * who.leg / (N / fps)
    info = {"frames": N, "step_frames": half, "speed_units_per_s": speed * who.arm.matrix_world.to_scale()[0], "stance_frames": round(d * N, 1)}
    return {"fps": fps, "loop": True, "switch": {"ik_leg.L": 1, "ik_leg.R": 1, "ik_arm.L": 0, "ik_arm.R": 0, "head_free": p["head_free"]},
            "lag": lag, "gait": {**info, "parameters": p}, "keys": [keys[k] for k in sorted(keys)]}, info


def reach(who, frames):
    """Longest planted-leg extension per frame, as a share of the leg's length; also returns the height needed to cure it."""
    P, m = who.P, who.m
    worst = 0.0
    for f in frames:
        bl.set_frame(f)
        for s in "LR":
            goal = P[f"MCH-ankle.{s}"].head
            worst = max(worst, (goal - P[m[f"thigh.{s}"]].head).length / who.leg)
    return worst


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("rig")
    ap.add_argument("output")
    ap.add_argument("style", choices=sorted(STYLES))
    ap.add_argument("--armature")
    ap.add_argument("--set", default="{}", help="JSON overrides")
    ap.add_argument("--fps", type=int, default=24)
    ap.add_argument("--travel", type=int, default=0, metavar="CYCLES", help="move through space instead of walking on the spot")
    ap.add_argument("--table", help="also write the pose table")
    a = ap.parse_args(bl.script_args())
    p = {**WALK, **STYLES[a.style], **json.loads(a.set)}
    unknown = set(p) - set(WALK)
    if unknown:
        sys.exit(f"unknown parameters {sorted(unknown)}; use {sorted(WALK)}")
    bl.open_file(a.rig)
    arm = bl.armature(a.armature)
    bl.mute_animation(arm)
    who = animate.Performer(arm)
    for attempt in range(8):                            # settle the hips until the longest reach is comfortable
        table, info = table_for(p, who, a.fps)
        for k, v in table["switch"].items():
            who.P["CTL-settings"][k] = type(who.P["CTL-settings"][k])(v)
        solved = resolve_partial(who, table)
        old = arm.animation_data.action if arm.animation_data else None
        moved, n = animate.key_performance(who, solved, table, a.style)
        if old:
            bpy.data.actions.remove(old)
        worst = reach(who, [1 + i / 2 for i in range(2 * info["frames"])])
        if worst <= p["max_reach"] + 0.003:
            break
        p["crouch"] += max(0.004, 0.9 * (worst - p["max_reach"]))
    arm.animation_data.action.name = a.style
    if a.travel:
        root = who.P["CTL-root"]
        scale = who.B["CTL-root"].matrix_local.to_3x3().inverted() @ who.fwd
        dist = 2 * p["step"] * who.leg * a.travel
        for f, d in ((1, 0.0), (1 + info["frames"] * a.travel, dist)):
            root.location = scale * d
            root.keyframe_insert("location", frame=f, group="CTL-root")
        for fc in bl.fcurves(arm):
            if '"CTL-root"' in fc.data_path:
                fc.extrapolation = "LINEAR"
                for kp in fc.keyframe_points:
                    kp.interpolation = "LINEAR"
        arm.animation_data.action.use_frame_range = False
        bpy.context.scene.frame_end = info["frames"] * a.travel
    if a.table:
        bl.write_json(a.table, table)
    print(f"GAIT {a.style}: {info['frames']} frames per cycle, {info['step_frames']} per step, {info['stance_frames']} in stance, "
          f"speed {info['speed_units_per_s']:.2f} units/s, hips lowered {p['crouch']:.3f} leg lengths, longest reach {worst:.3f}, {n} keys on {len(moved)} controls")
    bl.set_frame(1)
    print("SAVED", bl.save(a.output))


def resolve_partial(who, table):
    """Each key names only its own controls here, but directions need the body posed at that moment: solve on the interpolated body."""
    def base(name, f):
        """Pose of a single-control track at frame f, interpolated linearly between its keys (enough to orient a frame of reference)."""
        rows = [k for k in table["keys"] if name in k["pose"]]
        if not rows:
            return None
        before = max((k for k in rows if k["frame"] <= f + 1e-6), key=lambda k: k["frame"], default=rows[0])
        return before["pose"][name]
    out = []
    for k in table["keys"]:
        who.neutral()
        pose = {n: base(n, k["frame"]) for n in ("torso", "hips", "chest", "head")}
        pose = {n: v for n, v in pose.items() if v is not None}
        pose.update(k["pose"])
        s = next(iter(k["pose"]))[-1]
        if any(x.startswith(("forearm", "hand")) for x in k["pose"]):
            pose.setdefault(f"upper_arm.fk.{s}", base(f"upper_arm.fk.{s}", k["frame"]))
        for c in sorted(pose, key=animate.rank):
            who.set(c, pose[c])
        out.append((k["frame"], k["name"], {"": k["ease"]}, who.read(), {}, set(k["only"])))
    return out


if __name__ == "__main__":
    main()
