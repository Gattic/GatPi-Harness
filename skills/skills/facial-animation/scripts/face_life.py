"""Eyes and brows that live: gaze in jumps, head that follows, lids that follow the gaze, blinks where people blink, brows on the stress.

    blender -b --python face_life.py -- face.blend out.blend --seconds 8 [--start 1] [--action talk]
        [--look "0:0,0; 2.1:25,-5; 4:Ball; 6:0,0"]     time: degrees to the character's left, degrees up; or an object to look at (it may move)
        [--timing line.json] [--audio line.wav]        blinks go to the pauses, brows and head to the stressed syllables
        [--head Neck,Head] [--eye-bones EyeL,EyeR | --eye-objects EyeL,EyeR] [--blinks 15] [--energy 1.0] [--seed 1] [--map facemap.json]

Writes into the same action as lipsync.py and touches other shapes than it does; run it after the lips. Head and neck are turned on top of
whatever body animation is there. The numbers behind it (how fast an eye jumps, what the head adds, how long a blink takes) are in
references/eyes-and-blinks.md.
"""
import argparse
import itertools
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
import facemap as fm
import lipsync as ls

RANGE = {"side": 35.0, "up": 25.0, "down": 30.0}                      # degrees at full strength of the eyeLook shapes


def ease(x):
    x = np.clip(x, 0, 1)
    return x * x * x * (x * (6 * x - 15) + 10)


def parse_look(text):
    out = []
    for part in (text or "0:0,0").split(";"):
        if not part.strip():
            continue
        t, _, what = part.partition(":")
        m = re.match(r"\s*(-?[\d.]+)\s*,\s*(-?[\d.]+)\s*$", what)
        out.append((float(t), (float(m[1]), float(m[2])) if m else what.strip()))
    return sorted(out, key=lambda x: x[0])


def facing(yaw, pitch):
    """World rotation from straight ahead to `yaw` degrees to the character's left and `pitch` up."""
    return Matrix.Rotation(math.radians(yaw), 3, "Z") @ Matrix.Rotation(math.radians(-pitch), 3, "X")


def turned(owner_world, before, after):
    """Local rotation (after the owner's own) that brings a head or eye which faces `before` to face `after`, both (yaw, pitch)."""
    M = owner_world.to_3x3().normalized()
    return M.inverted() @ facing(*after) @ facing(*before).inverted() @ M


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("file")
    ap.add_argument("out")
    ap.add_argument("--seconds", type=float)
    ap.add_argument("--start", type=int, default=1)
    ap.add_argument("--look")
    for x in ("timing", "audio", "map", "mesh", "head", "eye-bones", "eye-objects"):
        ap.add_argument("--" + x)
    ap.add_argument("--phones", default="auto")
    ap.add_argument("--blinks", type=float, default=15, help="per minute: 6 reading or aiming, 15 calm, 25 talking, 35 nervous")
    ap.add_argument("--energy", type=float, default=1.0, help="0.4 tired or stoic, 1 normal, 1.6 lively")
    ap.add_argument("--seed", type=int, default=1)
    ap.add_argument("--action", default="talk")
    a = ap.parse_args(bl.script_args())
    rng = np.random.default_rng(a.seed)
    vis, loud = [], None
    if a.timing:
        vis = ls.to_visemes(ls.read_timing(a.timing), a.phones)[0]
    if a.audio:
        x, sr = ls.read_wav(a.audio)
        loud = ls.hear(x, sr)[0]
    bl.open_file(a.file)
    sc = bpy.context.scene
    fps = sc.render.fps / sc.render.fps_base
    T = a.seconds or (vis[-1][1] + 0.5 if vis else len(loud) / 100 + 0.5 if loud is not None else (sc.frame_end - a.start + 1) / fps)
    n = int(round(T * fps)) + 1
    t = np.arange(n) / fps
    ob = fm.face_mesh(a.mesh)
    shapes, _ = fm.load(ob, a.map)
    arm = next((o for o in sc.objects if o.type == "ARMATURE" and a.head and all(b in o.pose.bones for b in a.head.split(","))), None)
    if a.head and arm is None:
        sys.exit(f"STOP: no armature has the bones {a.head}")

    # ---- where the eyes are and what they look at, as angles from straight ahead
    looks = parse_look(a.look)
    eyes = [bpy.data.objects[x] for x in a.eye_objects.split(",")] if a.eye_objects else []
    P = np.array([list(ob.matrix_world @ v.co) for v in ob.data.vertices])
    eye_h = P[:, 2].min() + 0.55 * np.ptp(P[:, 2])
    centre0 = Vector((float(P[:, 0].mean()), float(np.percentile(P[:, 1], 15)), float(eye_h)))
    if eyes:
        centre0 = sum((Vector(np.array([list(o.matrix_world @ v.co) for v in o.data.vertices]).mean(0)) for o in eyes), Vector()) / len(eyes)
    eb = a.eye_bones.split(",") if a.eye_bones else []
    earm = next((o for o in sc.objects if o.type == "ARMATURE" and eb and all(b in o.pose.bones for b in eb)), None)
    if eb and earm is None:
        sys.exit(f"STOP: no armature has the bones {a.eye_bones}")
    want = np.zeros((n, 2))
    near = np.full(n, 1e9)
    start_at = [max(0, x[0]) for x in looks] + [T + 1]
    for i in range(n):
        k = max(j for j in range(len(looks)) if start_at[j] <= t[i] + 1e-9 or j == 0)
        goal = looks[k][1]
        if isinstance(goal, str):
            o = bpy.data.objects.get(goal) or sys.exit(f"STOP: --look: no object {goal!r}")
            bl.set_frame(a.start + i)
            c = bl.world(earm, eb[0]).translation if earm else centre0
            d = o.matrix_world.translation - c
            want[i] = math.degrees(math.atan2(d.x, -d.y)), math.degrees(math.atan2(d.z, math.hypot(d.x, d.y)))
            near[i] = d.length
        else:
            want[i] = goal

    # ---- gaze: rests and jumps. During a rest the eye scans a little; it never glides unless it follows something
    marks = [(s, None) for s in start_at[1:-1] if s < T]
    rest, s = [], 0.0
    while s < T:
        s += float(np.clip(rng.lognormal(math.log(0.9), 0.5), 0.35, 2.8)) / max(a.energy, 0.3)
        if all(abs(s - m[0]) > 0.3 for m in marks):
            rest.append((s, rng.normal(0, 1.0, 2) * (2.2, 1.1) * a.energy if rng.random() < 0.7 else np.zeros(2)))
    events = sorted([(m[0], np.zeros(2)) for m in marks] + rest, key=lambda x: x[0])
    jumps = []
    gaze = np.zeros((n, 2))
    fine = 16                                                       # jumps last less than a frame or two: worked out in between frames
    tt = np.arange(n * fine) / (fps * fine)
    W = np.stack([np.interp(tt, t, want[:, k]) for k in (0, 1)], 1)
    for j in range(1, len(looks)):                                    # a change of target is a step, not a slope between two frames
        i0, i1 = int(start_at[j] * fps * fine), min(len(tt), int(start_at[j] * fps * fine) + 2 * fine)
        W[max(0, i0 - 2 * fine):i0] = want[max(0, math.ceil(start_at[j] * fps) - 1)]
        W[i0:i1] = np.where(np.arange(i0, i1)[:, None] < math.ceil(start_at[j] * fps) * fine, want[min(n - 1, math.ceil(start_at[j] * fps))], W[i0:i1])
    G = W.copy()
    for s, new in events:
        i0 = int(s * fps * fine)
        if i0 >= len(tt):
            continue
        before = G[max(i0 - 1, 0)].copy()
        after = W[min(i0 + 1, len(tt) - 1)] + new
        size = float(np.linalg.norm(after - before))
        dur = 0.021 + 0.0022 * size                                   # the main sequence of human eye jumps
        f = ease((tt[i0:] - s) / dur)[:, None]
        G[i0:] = (1 - f) * before + f * (W[i0:] + new)
        jumps.append((s, size))
    gaze = G[::fine][:n]

    # ---- head: takes over large turns, later and slower; the eyes swing back as it arrives
    headed = np.zeros((n, 2))
    if arm:
        H = np.zeros((len(tt), 2))
        now = np.zeros(2)
        goals = [(start_at[j], j) for j in range(len(looks))]
        for s, j in goals:
            i0 = int(s * fps * fine)
            if i0 >= len(tt):
                continue
            to = W[min(i0 + 2, len(tt) - 1)]
            share = lambda v, free: math.copysign(max(0.0, abs(v) - free) * 0.85, v)
            goal = np.array([share(to[0], 8), share(to[1], 5)])
            size = np.linalg.norm(goal - now)
            if size < 1:
                continue
            f = ease((tt[i0:] - s - 0.05) / (0.28 + 0.0055 * size))[:, None]
            H[i0:] = (1 - f) * H[max(i0 - 1, 0)] + f * goal
            now = goal
        headed = H[::fine][:n]

    # ---- blinks
    pauses, stress = [], []
    if vis:
        for x, y, v, _ in vis:
            if v == "rest" and y - x > 0.12:
                pauses.append(x)
        pauses.append(vis[-1][1])
        for x, y, v, st in vis:
            if st and v in ("AA", "E", "I", "O", "U", "R"):
                stress.append(((x + y) / 2, 1.0 if loud is None else float(loud[min(len(loud) - 1, int(x * 100)):int(y * 100) + 1].max(initial=0))))
        if stress and len(stress) > 3:                               # the strongest third carries the sentence
            cut = np.quantile([s[1] for s in stress], 0.6) if loud is not None else 0
            stress = [s for s in stress if s[1] >= cut]
            keep = []
            for s in stress:
                if not keep or s[0] - keep[-1][0] > 0.7:
                    keep.append(s)
            stress = keep
    blinks = [s for s, size in jumps if size > 14 and rng.random() < 0.85]
    mean = 60 / max(a.blinks, 0.5)
    blinks += [p + 0.02 for p in pauses if p < T - 0.3 and rng.random() < 0.7 and all(abs(p - b) > 0.35 * mean for b in blinks)]
    s = float(rng.uniform(0.3, 0.8) * mean)
    while s < T - 0.3:
        if all(abs(s - b) > 0.45 * mean for b in blinks):
            blinks.append(s)
            if rng.random() < 0.1:
                blinks.append(s + 0.42)
        s += float(np.clip(rng.lognormal(math.log(mean * 0.9), 0.45), 0.6, 3 * mean))
    blinks = sorted(blinks)
    blinks = [b for i, b in enumerate(blinks) if i == 0 or b - blinks[i - 1] > 0.38]
    lid = np.zeros(n)
    for b in blinks:
        f0 = b * fps
        close, hold, open_ = max(1.6, 0.085 * fps), max(1.0, 0.045 * fps), max(3.0, 0.19 * fps)
        top = round(f0 + close)                                       # shut on a whole frame
        i = np.arange(n)
        down = np.clip(1 - (top - i) / close, 0, 1) ** 1.3
        up = 1 - ease((i - top - hold + 1) / open_ * 0.98 + 0.02 * (i > top)) ** 0.75
        lid = np.maximum(lid, np.where(i <= top, down, up))

    accent = np.zeros(n)
    for s, power in stress:
        accent = np.maximum(accent, np.exp(-((t - s + 0.06) / np.where(t < s - 0.06, 0.09, 0.22)) ** 2) * (0.6 + 0.4 * power))
    slow = lambda k: np.interp(t, np.linspace(0, T, max(3, int(T / 1.7) + 2)), np.random.default_rng(a.seed * 100 + k).normal(0, 1, max(3, int(T / 1.7) + 2)))
    smooth = lambda v: np.convolve(np.pad(v, 12, mode="edge"), np.hanning(25) / np.hanning(25).sum(), "valid")
    nod = np.stack([0.8 * smooth(slow(4)) * a.energy, 0.5 * smooth(slow(5)) * a.energy - 2.4 * a.energy * accent], 1)
    front = headed + nod if arm else np.zeros((n, 2))
    eye = gaze - front                                                # the eyes stay on the target while the head moves under them

    # ---- write it
    w = fm.Writer(ob, a.action, a.start, n)
    both = lambda base: [x for r in fm.side_pair(shapes, base).values() for x in r]
    has_look = any(f"eyeLook{d}{s}" in shapes for d in ("Up", "Down", "In", "Out") for s in ("Left", "Right"))
    if has_look:
        for side, sg in (("Left", 1), ("Right", -1)):
            w.add(shapes.get("eyeLookOut" + side, []), np.clip(eye[:, 0] * sg, 0, None) / RANGE["side"])
            w.add(shapes.get("eyeLookIn" + side, []), np.clip(-eye[:, 0] * sg, 0, None) / RANGE["side"])
        for side in ("Left", "Right"):
            w.add(shapes.get("eyeLookUp" + side, []), np.clip(eye[:, 1], 0, None) / RANGE["up"])
            w.add(shapes.get("eyeLookDown" + side, []), np.clip(-eye[:, 1], 0, None) / RANGE["down"])
    follow = np.zeros(n) if has_look else np.clip(-eye[:, 1] / 30, 0, 1) * 0.45      # no look shapes: the lid still has to come down with the gaze
    full = np.maximum(lid, follow + lid * (1 - follow))
    if not both("eyeBlink"):
        print("  << no blink shape found: the eyes will stare. Name it in the map")
    w.add(both("eyeBlink"), full)
    if not has_look:
        w.add(both("eyeWide"), np.clip(eye[:, 1] / 25, 0, 1) * 0.35 * (1 - lid))
    w.add(both("eyeSquint"), lid * 0.12)
    up = np.clip(eye[:, 1] / 25, 0, 1) * 0.25
    w.add(both("browInnerUp") or shapes.get("browInnerUp", []), np.clip(0.28 * accent * a.energy + up + 0.03 * smooth(slow(1)) * a.energy, 0, 1))
    w.add(both("browOuterUp"), np.clip(0.18 * accent * a.energy + 0.7 * up + 0.02 * smooth(slow(2)) * a.energy, 0, 1))
    w.add(both("browDown"), np.clip(0.05 * lid + 0.03 * np.clip(smooth(slow(3)), 0, None) * a.energy, 0, 1))
    keys, over = w.write()

    def layer(holder, names, before, after, shares):
        """Turn these bones on top of their animation, from facing `before` to facing `after` (frames x 2, degrees), shared along the chain."""
        table = {b: [] for b in names}
        for i in range(n):
            bl.set_frame(a.start + i)
            sofar, x = Matrix.Identity(3), before[i]
            for b, k in zip(names, np.cumsum(shares)):
                pb = holder.pose.bones[b]
                M = (sofar.to_4x4() @ (holder.matrix_world @ pb.matrix).to_3x3().normalized().to_4x4())
                y = before[i] + (after[i] - before[i]) * k
                loc, x = turned(M, x, y), y
                table[b].append((pb.matrix_basis.to_3x3() @ loc).to_quaternion())
                sofar = (M.to_3x3() @ loc @ M.to_3x3().inverted()) @ sofar
        for b in names:
            pb = holder.pose.bones[b]
            w._own(holder) if not (holder.animation_data and holder.animation_data.action) else None
            if pb.rotation_mode == "QUATERNION":
                q = table[b]
                for x, y in zip(q, q[1:]):
                    if x.dot(y) < 0:
                        y.negate()
                bl.write_curves(holder, pb, "rotation_quaternion", [list(x) for x in q], a.start)
            else:
                e, last = [], None
                for x in table[b]:
                    last = x.to_euler(pb.rotation_mode, last) if last else x.to_euler(pb.rotation_mode)
                    e.append(list(last))
                bl.write_curves(holder, pb, "rotation_euler", e, a.start)
    if arm:
        names = a.head.split(",")
        layer(arm, names, np.zeros((n, 2)), front, [1.0] if len(names) == 1 else [0.4 / (len(names) - 1)] * (len(names) - 1) + [0.6])
    verge = np.degrees(np.arctan(0.032 * (np.ptp(P[:, 2]) / 0.23) / near))           # half the distance between the eyes, scaled to this head
    dip = -1.5 * lid
    for k, x in enumerate(eb):
        sg = 1 if bl.world(earm, x).translation.x > centre0.x else -1
        layer(earm, [x], front, gaze + np.stack([-sg * verge, dip], 1), [1.0])
    for o in eyes:
        c = Vector(np.array([list(v.co) for v in o.data.vertices]).mean(0))
        sg = 1 if (o.matrix_world @ c).x > centre0.x else -1
        base = o.matrix_basis.copy()
        locs, rots, last = [], [], None
        for i in range(n):
            bl.set_frame(a.start + i)
            L = turned(o.matrix_world, front[i], gaze[i] + (-sg * verge[i], dip[i]))
            B = base @ Matrix.Translation(c) @ L.to_4x4() @ Matrix.Translation(-c)      # about the middle of the ball, wherever its origin is
            last = B.to_euler("XYZ", last) if last else B.to_euler("XYZ")
            locs.append(B.translation.copy())
            rots.append(last)
        o.rotation_mode = "XYZ"
        w2 = fm.Writer(ob, a.action + "." + o.name, a.start, n)
        w2._own(o)
        for j in range(3):
            w2._curve(o, "location", j, [x[j] for x in locs], 1e-5 * max(1, abs(locs[0][j])))
            w2._curve(o, "rotation_euler", j, [x[j] for x in rots], 1e-3)
    sc.frame_start, sc.frame_end = min(sc.frame_start, a.start), max(sc.frame_end, a.start + n - 1)
    # ---- what came out
    shut = np.sum((lid[1:-1] >= 0.999) & (lid[:-2] < 0.999))
    gaps = np.diff([0, *blinks, T])
    print(f"LIFE {a.action}: {T:.1f} s, {len(blinks)} blinks ({60 * len(blinks) / T:.0f} a minute), {shut} of them shut on a whole frame, longest stare {gaps.max():.1f} s")
    print(f"  {len(jumps)} eye jumps, the largest {max([x[1] for x in jumps], default=0):.0f} deg; eyes turn up to {np.abs(eye[:, 0]).max():.0f} deg sideways, {eye[:, 1].min():.0f}..{eye[:, 1].max():.0f} up; head up to {np.abs(headed).max():.0f}; {len(stress)} accents; {keys} keys")
    far = np.abs(eye[:, 0]) > 32
    run = max((sum(1 for _ in g) for v, g in itertools.groupby(far) if v), default=0) / fps
    if run > 0.4:
        print(f"  << the eyes stay in their corners for {run:.1f} s: nobody holds that. Turn the head (--head Neck,Head) or the body")
    if not has_look and not eyes and not eb:
        print("  << nothing turns the eyes: no eyeLook shapes in the map, no --eye-bones, no --eye-objects")
    if verge.max() > 8:
        print(f"  << the target comes so close that each eye turns in by {verge.max():.0f} deg: cross-eyed")
    bl.set_frame(a.start)
    bl.save(a.out)
    print("SAVED " + a.out)


if __name__ == "__main__":
    main()
