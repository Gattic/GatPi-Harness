"""Animation on twos, on threes, or held exactly as long as the motion allows: fewer drawings, the right ones, stepped.

    blender -b --python stepped.py -- in.blend out.blend [--action NAME] [--hold 2 | --hold auto [--poses 14] [--max 4]] [--fps 24]
        [--smooth "Hair*,Eye*"] [--loop] [--rough 0.4] [--on-ones first-last[,first-last]]

--hold 2 or 3 shows every pose for that many frames. --hold auto chooses: fast stretches get a new pose every frame or two, slow ones are
held for up to --max frames, and extremes and foot contacts are always among the poses that are shown (stepping every second frame throws
half of them away). --smooth keeps some bones on every frame (hair, cloth, eyes; a camera is never touched). --rough adds the small
imprecision of a puppet moved by hand (stop motion), in degrees. The rig's root is stepped with the body, or the feet would slide.
"""
import argparse
import fnmatch
import math
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
sys.dont_write_bytecode = True  # skills are installed by digest: leave no __pycache__ beside the scripts
import bpy
import numpy as np
from mathutils import Euler, Quaternion

import bl


def read(arm, lo, hi):
    """Joint positions in the world (frames x points x 3) and the figure's height."""
    names = [b.name for b in arm.data.bones]
    P = []
    for f in range(lo, hi + 1):
        bl.set_frame(f)
        P.append([list(arm.matrix_world @ arm.pose.bones[n].tail) for n in names])
    P = np.array(P)
    return names, P, float(np.ptp(P[0], axis=0).max())


def extremes(P, size):
    """Frames where the figure changes direction or something stops dead: they have to be shown. Weight per frame, 1 = ordinary."""
    v = np.diff(P, axis=0)
    w = np.ones(len(P))
    if len(P) < 5:
        return w
    a, b = v[:-1], v[1:]
    turn = np.linalg.norm(b - a, axis=2)                              # change of velocity, all joints: hits, contacts, tops of swings
    s = np.sort(turn, axis=1)[:, -max(3, turn.shape[1] // 10):].mean(1)
    for i in range(len(s)):
        near = s[max(0, i - 2):i + 3]
        if s[i] == near.max() and s[i] > 1.6 * np.median(s) and s[i] > 0.002 * size:
            w[i + 1] = 40.0
    w[0] = 40.0
    return w


def choose(P, w, poses, longest, forced, loop):
    """Best division into holds: for each hold the frame that stands for it best. Minimises what the eye misses. [(first, last, shown)]"""
    F = len(P)
    D = np.zeros((F, F))
    for g in range(1, longest):
        d = np.sqrt(((P[g:] - P[:-g]) ** 2).sum(2)).mean(1)
        i = np.arange(F - g)
        D[i, i + g] = D[i + g, i] = d
    cost, rep = np.full((F, longest + 1), np.inf), np.zeros((F, longest + 1), int)
    for i in range(F):
        for n in range(1, min(longest, F - i) + 1):
            k = np.arange(i, i + n)
            if n > 1 and forced[k].any():
                continue
            c = (w[k][None, :] * D[np.ix_(k, k)] ** 1.5).sum(1)
            j = int(c.argmin())
            cost[i, n], rep[i, n] = c[j], i + j
    best = np.full((poses + 1, F + 1), np.inf)
    back = np.zeros((poses + 1, F + 1), int)
    best[0, 0] = 0
    for p in range(1, poses + 1):
        for e in range(1, F + 1):
            for n in range(1, min(longest, e) + 1):
                c = best[p - 1, e - n] + cost[e - n, n]
                if c < best[p, e]:
                    best[p, e], back[p, e] = c, n
    p = min((q for q in range(poses + 1) if np.isfinite(best[q, F])), key=lambda q: (best[q, F], q))
    out, e = [], F
    while e > 0:
        n = back[p, e]
        out.append((e - n, e - 1, rep[e - n, n]))
        e, p = e - n, p - 1
    return out[::-1]


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("file")
    ap.add_argument("out")
    ap.add_argument("--action")
    ap.add_argument("--armature")
    ap.add_argument("--hold", default="2")
    ap.add_argument("--poses", type=int)
    ap.add_argument("--max", type=int, default=4)
    ap.add_argument("--on-ones", default="")
    ap.add_argument("--smooth", default="")
    ap.add_argument("--loop", action="store_true")
    ap.add_argument("--rough", type=float, default=0.0)
    ap.add_argument("--seed", type=int, default=1)
    ap.add_argument("--name")
    a = ap.parse_args(bl.script_args())
    bl.open_file(a.file)
    sc = bpy.context.scene
    arm = bl.armature(a.armature)
    if a.action:
        bl.assign_action(arm, bpy.data.actions.get(a.action) or sys.exit(f"STOP: no action {a.action!r}; there are {[x.name for x in bpy.data.actions]}"))
    act = arm.animation_data and arm.animation_data.action or sys.exit("STOP: no action on the armature")
    fps = sc.render.fps / sc.render.fps_base
    lo, hi = (round(x) for x in act.frame_range)
    names, P, size = read(arm, lo, hi)
    F = len(P) - (1 if a.loop else 0)                                 # the last frame of a loop is the first again
    if a.loop and np.abs(P[0] - P[-1]).max() > 0.05 * size and np.abs((P[-1] - P[0]) - (P[-1] - P[0]).mean(0)).max() > 0.02 * size:
        print("  << --loop, but the first and the last frame differ: every frame is treated as its own")
        F = len(P)
    w = extremes(P[:F], size)
    must = np.zeros(F, bool)
    for part in [x for x in a.on_ones.split(",") if x]:
        x, y = (int(v) for v in part.split("-"))
        must[max(0, x - lo):y - lo + 1] = True
    if a.hold == "auto":
        poses = a.poses or max(2, round(F / 2.2))
        if poses * a.max < F:
            sys.exit(f"STOP: {poses} poses held for {a.max} frames at most fill {poses * a.max} of {F} frames: raise --poses or --max")
        holds = choose(P[:F], w, min(poses, F), a.max, must, a.loop)
    else:
        h = int(a.hold)
        if a.loop and F % h:
            print(f"  << {F} frames do not divide by {h}: the last hold is shorter and the loop limps. Retime the clip to {F // h * h} or {(F // h + 1) * h} frames")
        holds, i = [], 0
        while i < F:
            n = 1 if must[i] else min(h, F - i)
            holds.append((i, i + n - 1, i))
            i += n
    shown = np.zeros(F, int)
    for x, y, r in holds:
        shown[x:y + 1] = r
    # ---- write: constant keys on the frames where the picture changes
    free = [n for n in names if any(fnmatch.fnmatchcase(n, p.strip()) for p in a.smooth.split(",") if p.strip())]
    new = act.copy()
    new.name = a.name or act.name + "_on_" + (a.hold + "s" if a.hold != "auto" else "holds")
    new.use_fake_user = True
    bl.assign_action(arm, new)
    rng = np.random.default_rng(a.seed)
    held = {}
    for fc in list(bl.fcurves(arm)):
        bone = fc.data_path.split('"')[1] if fc.data_path.startswith('pose.bones["') else None
        if bone in free:
            continue
        held[(fc.data_path, fc.array_index)] = [fc.evaluate(lo + r) for _, _, r in holds]
    if a.rough:                                                       # a hand sets every joint a little off, once per pose
        for b in {p.split('"')[1] for p, _ in held if '"' in p and "rotation" in p}:
            pb = arm.pose.bones[b]
            path = pb.path_from_id("rotation_quaternion" if pb.rotation_mode == "QUATERNION" else "rotation_euler")
            n = 4 if pb.rotation_mode == "QUATERNION" else 3
            if not all((path, i) in held for i in range(n)):
                continue
            leg = any(x in b.lower() for x in ("leg", "thigh", "shin", "calf", "foot", "toe", "hip", "pelvis", "root"))
            for j in range(len(holds)):
                e = Euler([math.radians(x) for x in rng.normal(0, a.rough * (0.25 if leg else 1.0), 3)])
                v = [held[(path, i)][j] for i in range(n)]
                q = (Quaternion(v) if n == 4 else Euler(v, pb.rotation_mode)).copy()
                q = (q @ e.to_quaternion()) if n == 4 else (q.to_quaternion() @ e.to_quaternion()).to_euler(pb.rotation_mode, q)
                for i in range(n):
                    held[(path, i)][j] = q[i]
    for (path, i), v in held.items():
        fc = next(f for f in bl.fcurves(arm) if f.data_path == path and f.array_index == i)
        for m in list(fc.modifiers):
            fc.modifiers.remove(m)
        while len(fc.keyframe_points):
            fc.keyframe_points.remove(fc.keyframe_points[-1], fast=True)
        fc.keyframe_points.add(len(holds) + 1)
        co = []
        for (x, _, _), val in zip(holds, v):
            co += [lo + x, val]
        co += [lo + F, v[0] if a.loop and F < len(P) else v[-1]]
        fc.keyframe_points.foreach_set("co", co)
        fc.keyframe_points.foreach_set("interpolation", [0] * (len(holds) + 1))
        fc.update()
    if free:
        print(f"  on every frame: {len(free)} bones ({', '.join(free[:6])}{'...' if len(free) > 6 else ''})")
    if sc.render.use_motion_blur:
        sc.render.use_motion_blur = False
        print("  motion blur switched off: blur between held poses gives the trick away")
    # ---- what it costs and what it keeps
    _, Q, _ = read(arm, lo, lo + F - 1)
    stay = [i for i, n in enumerate(names) if n not in free]
    miss = np.sqrt(((Q - P[:F]) ** 2).sum(2))[:, stay]
    pop = np.sqrt((np.diff(Q, axis=0) ** 2).sum(2))[:, stay].max(1) / size
    important = np.nonzero(w > 1)[0]
    kept = [i for i in important if i in {r for *_, r in holds}]
    lengths = [y - x + 1 for x, y, _ in holds]
    print(f"STEPPED {new.name}: {len(holds)} poses over {F} frames ({fps * len(holds) / F:.1f} a second at {fps:g} fps), holds {', '.join(f'{lengths.count(k)} x {k}' for k in sorted(set(lengths)))}")
    print(f"  {len(kept)} of {len(important)} extremes and contacts are shown; joints are off by {100 * miss.mean() / size:.2f}% of the figure on average, largest step between poses {100 * pop.max():.0f}% at frame {lo + 1 + int(pop.argmax())}")
    if len(important) and len(kept) < 0.7 * len(important):
        gone = [int(lo + i) for i in important if i not in kept]
        print(f"  << extremes that never appear: {gone[:12]}. --hold auto keeps them")
    if pop.max() > 0.25:
        print("  << a step of a quarter of the figure reads as a skipped picture: put that stretch on ones (--on-ones), or add a smear")
    bl.set_frame(lo)
    bl.save(a.out)
    print("SAVED " + a.out)


if __name__ == "__main__":
    main()
