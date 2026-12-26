"""Measure an animation: the defects an eye misses on stills and a viewer feels at speed.

    blender -b --python anim_probe.py -- shot.(blend|glb|fbx) [--range 1-48] [--loop] [--action NAME] [--map map.json] [--json out.json]

Works on evaluated deform bones and the skinned sole, at half frames, so constraints, IK and motion between keys are included.
  contacts   when each foot is down, how far the planted part really slides, how deep it sinks. For a cycle on the spot the
             ground speed is estimated from the feet themselves and slide is measured against that moving ground
  pops       joints that leave their path for one frame, and moves that arrive in one frame and stop dead
  limbs      elbows and knees that lock past 98 % extension, fold the wrong way, or change length
  rhythm     the frame where each body part starts, peaks and stops in the biggest move. All equal = a block, not a body
  flight     airborne spans: does the centre of mass fall like one? Reports the gravity it implies
  twins      left and right limbs doing the same thing at the same time
  loop       position and velocity mismatch across the seam (--loop)
  keys       controls keyed on almost every frame, which nobody can edit
These are measurements, not a verdict. A spike on an impact, a slide on ice and a twin in a cheer are correct: read each line
against what the shot is supposed to do.
"""
import argparse
import math
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
sys.dont_write_bytecode = True  # skills are installed by digest: leave no __pycache__ beside the scripts
import bpy
import numpy as np

import bl
import bonemap
import feet
from feet import spans

# segment masses as shares of body mass and centre of mass along the segment (de Leva 1996, male), good enough for plausibility
MASS = {"head": 0.0694, "trunk": 0.4346, "upper_arm": 0.0271, "forearm": 0.0162, "hand": 0.0061, "thigh": 0.1416, "shin": 0.0433, "foot": 0.0137}
ALONG = {"upper_arm": 0.577, "forearm": 0.457, "thigh": 0.410, "shin": 0.446}


def quat_step(A, B):
    """Rotation vectors taking stacks of matrices A to B, degrees."""
    R = np.einsum("...ji,...jk->...ik", A, B)
    c = np.clip((np.trace(R, axis1=-2, axis2=-1) - 1) / 2, -1, 1)
    ang = np.arccos(c)
    axis = np.stack([R[..., 2, 1] - R[..., 1, 2], R[..., 0, 2] - R[..., 2, 0], R[..., 1, 0] - R[..., 0, 1]], -1)
    n = np.linalg.norm(axis, axis=-1, keepdims=True)
    return np.degrees(ang)[..., None] * np.divide(axis, n, out=np.zeros_like(axis), where=n > 1e-9)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("file")
    ap.add_argument("--armature")
    ap.add_argument("--action")
    ap.add_argument("--map")
    ap.add_argument("--range")
    ap.add_argument("--loop", action="store_true", help="last frame repeats the first (or range end + 1 does)")
    ap.add_argument("--json")
    a = ap.parse_args(bl.script_args())
    bl.open_file(a.file)
    arm = bl.armature(a.armature)
    if a.action:
        bl.assign_action(arm, bpy.data.actions[a.action])
    elif not (arm.animation_data and (arm.animation_data.action or arm.animation_data.nla_tracks)) and len(bpy.data.actions) == 1:
        bl.assign_action(arm, bpy.data.actions[0])
    m = bonemap.load(arm, a.map)
    sc = bpy.context.scene
    fps = sc.render.fps / sc.render.fps_base
    act = arm.animation_data.action if arm.animation_data else None
    if a.range:
        lo, hi = (float(x) for x in a.range.split("-"))
    elif act:
        lo, hi = act.frame_range
    else:
        lo, hi = sc.frame_start, sc.frame_end
    ts = np.arange(lo, hi + 1e-6, 0.5)
    if len(ts) < 7:
        sys.exit("Range too short to measure")
    dt = 0.5 / fps
    roles = {r: b for r, b in bonemap.flat(m).items() if not any(r.startswith(f) for f in ("thumb", "index", "middle", "ring", "pinky"))}

    pts, height = feet.sole(arm, m)
    pts = {k: (b, np.r_[p, 1.0]) for k, (b, p) in pts.items()}
    inv = {b: np.array(bl.rest_world(arm, b).inverted()) for b in set(roles.values()) | {b for b, _ in pts.values()}}
    W = {b: [] for b in inv}
    for t in ts:
        bl.set_frame(t)
        for b in inv:
            W[b].append(np.array(bl.world(arm, b)))
    W = {b: np.array(x) for b, x in W.items()}
    pos = {r: W[b][:, :3, 3] for r, b in roles.items()}
    track = {k: np.einsum("tij,j->ti", W[b] @ inv[b], p)[:, :3] for k, (b, p) in pts.items()}
    out = {"fps": fps, "range": [float(lo), float(hi)], "height": height}
    pc = lambda x: f"{100 * x / height:.1f} %"
    say = []

    # ---- ground speed and contacts
    hips = pos["hips"]
    travel = np.linalg.norm(hips[-1, :2] - hips[0, :2])
    ground, belt, on, contact = feet.contacts(track, dt, height, travel)
    out["belt_speed"] = float(np.linalg.norm(belt))
    for s in "LR":
        down = contact[s]
        rows = []
        for i, j in spans(down):
            if j - i < 2:
                continue
            slides = {}
            for k in track:
                if k[1] != s:
                    continue
                idx = np.flatnonzero(on[k][i:j + 1]) + i
                if len(idx) >= 3:
                    p = track[k][idx, :2] - belt * ((ts[idx] - ts[idx[0]]) / fps)[:, None]
                    slides[k[0]] = float(np.linalg.norm(p - p[0], axis=1).max())
            sink = float(min(track[k][i:j + 1, 2].min() for k in track if k[1] == s) - ground)
            if slides:
                part = min(slides, key=slides.get)
                rows.append({"from": float(ts[i]), "to": float(ts[j]), "slide": slides[part], "on": part, "sink": sink})
        out[f"contacts.{s}"] = rows
    print(f"\n{arm.name}: frames {lo:g} to {hi:g} at {fps:g} fps, character height {height:.3g}")
    if out["belt_speed"]:
        print(f"on the spot; the feet imply a ground speed of {out['belt_speed']:.3g} units/s ({out['belt_speed'] / height:.2f} heights/s)")
    for s in "LR":
        for r in out[f"contacts.{s}"]:
            bad = r["slide"] > 0.015 * height or r["sink"] < -0.01 * height
            print(f"  foot.{s} down {r['from']:g}-{r['to']:g}: {r['on']} slides {pc(r['slide'])}, lowest point {pc(r['sink'])} of height{'  <<' if bad else ''}")
            if bad:
                say.append(f"foot.{s} {'slides' if r['slide'] > 0.012 * height else 'sinks'} in {r['from']:g}-{r['to']:g}")
        # a sole that stays on the floor while moving over it is a skate, not a step
        touch = np.any([t[:, 2] < ground + 0.007 * height for k, t in track.items() if k[1] == s], 0)
        for i, j in spans(touch):
            for p, q in spans(~contact[s][i:j + 1]):
                p, q = p + i, q + i
                if q - p < 2 or not contact[s][i:j + 1].any() or p == i or q == j:
                    continue                            # touching down and leaving are allowed to brush
                k = min((k for k in track if k[1] == s), key=lambda k: track[k][p:q + 1, 2].mean())
                path = track[k][p:q + 1, :2] - belt * ((ts[p:q + 1] - ts[p]) / fps)[:, None]
                far = float(np.linalg.norm(path - path[0], axis=1).max())
                if far > 0.015 * height:
                    out.setdefault(f"skates.{s}", []).append({"from": float(ts[p]), "to": float(ts[q]), "distance": far})
                    print(f"  foot.{s} skates {pc(far)} of height on the floor, {ts[p]:g}-{ts[q]:g}  <<")
                    say.append(f"foot.{s} skates in {ts[p]:g}-{ts[q]:g}")
        contact[s] |= touch
    duty = {s: float(contact[s][:-1].mean()) for s in "LR"}
    both = float((contact["L"] & contact["R"])[:-1].mean())
    air = ~contact["L"] & ~contact["R"]
    print(f"  ground time L {duty['L']:.0%}, R {duty['R']:.0%}; both down {both:.0%}, neither {air[:-1].mean():.0%}")
    out["ground_time"], out["double_support"] = duty, both

    # ---- limbs
    for name, (p, q, r_) in {"elbow": ("upper_arm", "forearm", "hand"), "knee": ("thigh", "shin", "foot")}.items():
        for s in "LR":
            A, B, C = pos[f"{p}.{s}"], pos[f"{q}.{s}"], pos[f"{r_}.{s}"]
            l1, l2 = np.linalg.norm(B - A, axis=1), np.linalg.norm(C - B, axis=1)
            r1 = (bl.rest_head(arm, roles[f"{q}.{s}"]) - bl.rest_head(arm, roles[f"{p}.{s}"])).length
            r2 = (bl.rest_head(arm, roles[f"{r_}.{s}"]) - bl.rest_head(arm, roles[f"{q}.{s}"])).length
            stretch = max(np.abs(l1 / r1 - 1).max(), np.abs(l2 / r2 - 1).max())
            ext = np.linalg.norm(C - A, axis=1) / (l1 + l2)
            locked = spans(ext > 0.99)
            bend = np.degrees(np.arccos(np.clip(np.einsum("ti,ti->t", B - A, C - B) / (l1 * l2), -1, 1)))
            step = np.abs(np.diff(bend[::2]))
            out[f"{name}.{s}"] = {"bend": [float(bend.min()), float(bend.max())], "largest_step": float(step.max()), "locked": [[float(ts[i]), float(ts[j])] for i, j in locked], "stretch": float(stretch)}
            if stretch > 0.01:
                say.append(f"{name}.{s} limb changes length by {stretch:.1%}")
            long_lock = [f"{ts[i]:g}-{ts[j]:g}" for i, j in locked if j - i >= 2]
            print(f"  {name}.{s}: bend {bend.min():.0f} to {bend.max():.0f} deg, largest change {step.max():.0f} deg per frame"
                  + (f", fully straight {', '.join(long_lock[:4])}" if long_lock else "") + (f", LENGTH CHANGES {stretch:.1%}  <<" if stretch > 0.01 else ""))

    # ---- pops: one-frame spikes of angular speed relative to the parent
    P = {b.name: b.parent.name if b.parent else None for b in arm.data.bones}
    pops, speeds = [], {}
    for r, b in roles.items():
        up = P[b]
        while up and up not in W:
            up = P[up]
        R = W[b][::2, :3, :3]
        R = R / np.linalg.norm(R, axis=1, keepdims=True)
        if up:
            U = W[up][::2, :3, :3]
            U = U / np.linalg.norm(U, axis=1, keepdims=True)
            R = np.einsum("tji,tjk->tik", U, R)
        w = quat_step(R[:-1], R[1:])
        speeds[r] = np.linalg.norm(w, axis=1)
        size, change = speeds[r], np.diff(w, axis=0)
        bump = np.linalg.norm(change, axis=1)
        for i in range(1, len(w) - 1):
            # the turning speed jumps on one frame and jumps back on the next
            spike = float(min(bump[i - 1], bump[i]))
            around = np.median(np.r_[bump[max(0, i - 5):i - 1], bump[i + 1:i + 5]]) if len(w) > 6 else 0
            if spike < max(8.0, 5 * around) or np.dot(change[i - 1], change[i]) > -0.5 * bump[i - 1] * bump[i]:
                continue
            # a hit gathers speed one way and stops dead; a pop interrupts a motion or undoes itself
            on = float(np.dot(w[i], w[i + 1])) / max(size[i] ** 2, 1e-9)
            before = float(np.dot(w[i - 1], w[i])) / max(size[i] ** 2, 1e-9)
            alone = -0.12 < on < 0.35 and before > -0.12 and size[i + 1] < 0.4 * size[i]
            pops.append((spike, r, float(ts[::2][i + 1]), "one frame" if alone else "pop"))
    pops.sort(reverse=True)
    seen, listed = set(), []
    for size, r, f, kind in pops:
        if (r, round(f / 3)) not in seen:
            seen.add((r, round(f / 3)))
            listed.append({"joint": r, "frame": f, "size": size, "kind": kind})
    out["pops"] = listed
    true = [p for p in listed if p["kind"] == "pop"]
    snaps = {}
    for p in listed:
        if p["kind"] == "one frame":
            snaps.setdefault(p["frame"], []).append(p)
    for p in true[:8]:
        print(f"  pop: {p['joint']} at frame {p['frame']:g}, {p['size']:.0f} deg off its path for one frame  <<")
    for f, ps in sorted(snaps.items(), key=lambda i: -max(p["size"] for p in i[1]))[:6]:
        ps.sort(key=lambda p: -p["size"])
        print(f"  arrives on frame {f:g} and stops dead: " + ", ".join(f"{p['joint']} {p['size']:.0f} deg" for p in ps[:5]) + ". Right for a hit, wrong for anything else")
    if true:
        say.append(f"{len(true)} pops")
    if any(p["size"] > 100 for ps in snaps.values() for p in ps):
        say.append("a joint turns over 100 deg in a single frame")

    # ---- rhythm of the largest move
    chain = [r for r in ("hips", f"spine.{len(m['spine']) - 1}", "head", "upper_arm.L", "upper_arm.R", "forearm.L", "forearm.R", "hand.L", "hand.R", "thigh.L", "thigh.R", "shin.L", "shin.R") if r in speeds]
    total = np.sum([speeds[r] for r in chain], 0)
    k = int(np.argmax(np.convolve(total, np.ones(3) / 3, "same")))
    win = slice(max(0, k - int(0.5 * fps)), min(len(total), k + int(0.5 * fps) + 1))
    rows = []
    for r in chain:
        v = speeds[r][win]
        if v.max() < 2.0:
            continue
        on = np.flatnonzero(v > 0.2 * v.max())
        rows.append((r, float(ts[::2][win.start + on[0]]), float(ts[::2][win.start + int(v.argmax())]) + 1, float(ts[::2][win.start + on[-1]]) + 1, float(v.max())))
    out["rhythm"] = rows
    if rows and not a.loop:
        print("  rhythm of the biggest move (starts, fastest arriving at, stops):")
        for r, s0, pk, s1, v in sorted(rows, key=lambda i: i[2]):
            print(f"      {r:12s} {s0:5g} {pk:5g} {s1:5g}   {v:.0f} deg/frame")
        peaks = [r[2] for r in rows]
        if len(rows) >= 5 and max(peaks) - min(peaks) <= 1:
            say.append("every part peaks on the same frame: the body moves as one block")
            print("      all within one frame: the body moves as one block  <<")

    # ---- flight
    com = np.zeros((len(ts), 3))
    mass = 0.0
    for r, share in MASS.items():
        if r == "head":
            segs = [(pos["head"], 1.0)]
        elif r == "trunk":
            top = pos.get("neck.0", pos["head"])
            segs = [((hips + top) / 2, 1.0)]
        else:
            nxt = {"upper_arm": "forearm", "forearm": "hand", "thigh": "shin", "shin": "foot"}.get(r)
            segs = [(pos[f"{r}.{s}"] + (pos[f"{nxt}.{s}"] - pos[f"{r}.{s}"]) * ALONG[r] if nxt else pos[f"{r}.{s}"], 1.0) for s in "LR"]
        for p, _ in segs:
            com += share * p
            mass += share
    com /= mass
    for i, j in spans(air):
        if j - i < 5 or i == 0 or j == len(ts) - 1:
            continue
        t = (ts[i:j + 1] - ts[i]) / fps
        c = np.polyfit(t, com[i:j + 1, 2], 2)
        g = -2 * c[0]
        metres = 1.62 / height                          # assume an adult: ankle to head joint is about 1.5 m of a 1.75 m person
        rows = out.setdefault("flight", [])
        rows.append({"from": float(ts[i]), "to": float(ts[j]), "gravity": float(g), "rise": float(com[i:j + 1, 2].max() - com[i, 2])})
        few = j - i < 7                                 # three frames of flight cannot be fitted closely
        note = "" if (3 if few else 6.5) < g * metres < (18 if few else 13) else "  << floats" if g * metres < 6.5 else "  << yanked down"
        print(f"  airborne {ts[i]:g}-{ts[j]:g}: centre of mass accelerates {g:.3g} units/s2, about {g * metres:.1f} m/s2 for an adult-sized character (real: 9.8){note}")

    # ---- twins
    for r in ("upper_arm", "forearm", "thigh"):
        x, y = pos[{"upper_arm": "forearm", "forearm": "hand", "thigh": "shin"}[r] + ".L"] - hips, pos[{"upper_arm": "forearm", "forearm": "hand", "thigh": "shin"}[r] + ".R"] - hips
        side = np.array(bl.rest_head(arm, m["thigh.L"]) - bl.rest_head(arm, m["thigh.R"]))
        side /= np.linalg.norm(side)
        y = y - 2 * (y @ side)[:, None] * side
        spread = np.linalg.norm(x - x.mean(0), axis=1).mean()
        if spread > 0.02 * height and np.linalg.norm(x - y, axis=1).mean() < 0.2 * spread:
            print(f"  twins: both {r}s mirror each other throughout  <<")
            say.append(f"{r}s are twinned")

    # ---- seam
    if a.loop:
        # two honest conventions: the last frame repeats the first, or stops one frame short of it
        rel = {r: pos[r] - (pos["hips"] * [1, 1, 0] if travel > 0.35 * height else 0) for r in pos}
        gap = {r: float(np.linalg.norm(x[0] - x[-1])) for r, x in rel.items()}
        step = {r: float(np.linalg.norm(x[2] - x[0])) for r, x in rel.items()}
        who = max(gap, key=gap.get)
        short = gap[who] > 0.004 * height and 0.35 < gap[who] / max(step[who], 1e-9) < 1.9
        kick = 0.0
        for r, x in rel.items():
            wrap = np.concatenate([x[-5:: 2], x[0:5:2] if short else x[2:7:2]])
            v = np.linalg.norm(np.diff(wrap, axis=0), axis=1)
            change = np.linalg.norm(np.diff(wrap, 2, axis=0), axis=1)
            usual = float(np.percentile(np.linalg.norm(np.diff(x[::2], 2, axis=0), axis=1), 95))
            if v.max() > 0.004 * height:
                kick = max(kick, float(change[1:3].max()) / max(usual, 1e-3 * height))
        out["seam"] = {"gap": gap[who], "worst": who, "one_frame_short": short, "velocity_jump": kick}
        bad = (gap[who] > 0.01 * height and not short) or kick > 2.5
        print(f"  seam: " + (f"last frame stops one step short of the first, so loop it over {hi - lo + 1:g} frames" if short else f"positions differ by {pc(gap[who])} of height ({who})")
              + f", velocity change {kick:.1f} x the clip's own strongest{'  <<' if bad else ''}")
        if bad:
            say.append("the loop hitches at the seam")

    # ---- editability
    counts = {}
    for fc in bl.fcurves(arm):
        if '"' in fc.data_path:
            b = fc.data_path.split('"')[1]
            counts[b] = max(counts.get(b, 0), sum(lo <= k.co.x <= hi for k in fc.keyframe_points))
    dense = [b for b, c in counts.items() if c > 0.8 * (hi - lo) and hi - lo > 10]
    out["keys"] = counts
    if counts:
        print(f"  keys: {len(counts)} animated bones, median {int(np.median(list(counts.values())))} keys each" + (f"; {len(dense)} keyed on nearly every frame (baked)" if dense else ""))
    print("\n" + ("CHECK: " + "; ".join(say) if say else "Nothing out of the ordinary measured. Now watch it at speed."))
    out["check"] = say
    if a.json:
        bl.write_json(a.json, out)


if __name__ == "__main__":
    main()
