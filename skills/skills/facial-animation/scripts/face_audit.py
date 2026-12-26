"""Check a face before animating it: neutral, sides, strays, blinks through the eyeball, lips that do not meet, pairs that break.

    blender -b --python face_audit.py -- face.(blend|glb|fbx) [--mesh NAME] [--map facemap.json] [--eyes A,B] [--sheet faults.png] [--json x.json]

All lengths are in percent of the head's height. FIX = will be seen in animation, NOTE = decide. Every finding names the shape and the repair.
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
from mathutils import Vector
from mathutils.bvhtree import BVHTree
from mathutils.kdtree import KDTree

import bl
import facemap as fm

# movements that occur together all the time: each pair is added up and looked at
PAIRS = [("jawOpen", "mouthSmile"), ("jawOpen", "mouthPucker"), ("jawOpen", "mouthFunnel"), ("mouthSmile", "mouthPucker"), ("eyeBlink", "eyeSquint"), ("eyeBlink", "cheekSquint"), ("eyeBlink", "eyeLookDown"),
         ("eyeBlink", "eyeLookUp"), ("browDown", "browInnerUp"), ("mouthSmile", "cheekSquint"), ("mouthSmile", "mouthStretch"), ("jawOpen", "mouthStretch"), ("noseSneer", "mouthUpperUp"), ("eyeWide", "browOuterUp")]


def coords(ob):
    kb = ob.data.shape_keys.key_blocks
    n = len(ob.data.vertices)
    W = np.array(ob.matrix_world)
    out = {}
    for k in kb:
        c = np.zeros(n * 3)
        k.data.foreach_get("co", c)
        out[k.name] = c.reshape(-1, 3) @ W[:3, :3].T + W[:3, 3]
    return out


def posed(ob, C, values):
    """World positions of the face with these shapes set, with in-betweens and correctives that drivers switch on."""
    key = ob.data.shape_keys
    for k in key.key_blocks[1:]:
        if not (key.animation_data and any(d.data_path == k.path_from_id("value") for d in key.animation_data.drivers)):
            k.slider_max = max(k.slider_max, 1.0)
            k.value = values.get(k.name, 0.0)
    key.update_tag()
    bpy.context.view_layer.update()
    ev = ob.evaluated_get(bpy.context.evaluated_depsgraph_get()).data.shape_keys or key
    ref = key.reference_key.name
    out = C[ref].copy()
    for k in key.key_blocks[1:]:
        v = ev.key_blocks[k.name].value
        if v and not k.mute:
            out += v * (C[k.name] - C[k.relative_key.name])
    return out


def triangles(ob):
    ob.data.calc_loop_triangles()
    T = np.zeros(len(ob.data.loop_triangles) * 3, int)
    ob.data.loop_triangles.foreach_get("vertices", T)
    return T.reshape(-1, 3)


def folds(P0, P, T):
    """Triangles that turned over by more than 100 degrees against rest, weighted by nothing: their indices."""
    def nrm(Q):
        n = np.cross(Q[T[:, 1]] - Q[T[:, 0]], Q[T[:, 2]] - Q[T[:, 0]])
        a = np.linalg.norm(n, axis=1)
        return n / np.maximum(a, 1e-20)[:, None], a
    n0, a0 = nrm(P0)
    n1, a1 = nrm(P)
    ok = a0 > np.median(a0) * 0.02
    return np.nonzero(ok & ((n0 * n1).sum(1) < -0.17) & (a1 > a0 * 0.05))[0]


def eyeballs(ob, names=None):
    """Objects that are eyeballs: named, or round, a tenth of the head, in the upper front half, on either side."""
    if names:
        return [bpy.data.objects.get(n) or sys.exit(f"STOP: no object {n!r}") for n in names.split(",")]
    P = np.array([list(ob.matrix_world @ v.co) for v in ob.data.vertices])
    lo, hi, H = P.min(0), P.max(0), np.ptp(P[:, 2])
    out = []
    for o in bpy.context.scene.objects:
        if o.type != "MESH" or o == ob or len(o.data.vertices) < 12:
            continue
        Q = np.array([list(o.matrix_world @ v.co) for v in o.data.vertices])
        c, s = (Q.min(0) + Q.max(0)) / 2, np.ptp(Q, axis=0)
        if np.all(c > lo) and np.all(c < hi) and 0.05 * H < s.max() < 0.3 * H and s.min() > 0.7 * s.max():
            out.append(o)
    return out


def sphere(o):
    """Centre and radius of the ball of an eye mesh (least squares, the cornea's bulge does not count)."""
    Q = np.array([list(o.matrix_world @ v.co) for v in o.data.vertices])
    for _ in range(3):
        A = np.c_[2 * Q, np.ones(len(Q))]
        x = np.linalg.lstsq(A, (Q ** 2).sum(1), rcond=None)[0]
        c, r = x[:3], math.sqrt(max(x[3] + (x[:3] ** 2).sum(), 1e-12))
        d = np.abs(np.linalg.norm(Q - c, axis=1) - r)
        keep = d <= max(np.percentile(d, 85), 1e-9)
        if keep.all():
            break
        Q = Q[keep]
    return c, r


def lids(B, D, c, r):
    """Vertices of the lids in front of this eye that a blink moves."""
    m = np.linalg.norm(D, axis=1)
    near = np.linalg.norm(B - c, axis=1) < 1.35 * r
    return np.nonzero(near & (m > 0.15 * m[near].max(initial=0)) & (m > 1e-9))[0]


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("file")
    ap.add_argument("--mesh")
    ap.add_argument("--map")
    ap.add_argument("--eyes")
    ap.add_argument("--sheet")
    ap.add_argument("--json")
    a = ap.parse_args(bl.script_args())
    bl.open_file(a.file)
    ob = fm.face_mesh(a.mesh)
    key = ob.data.shape_keys
    shapes, vis = fm.load(ob, a.map)
    C = coords(ob)
    basis = key.reference_key.name
    B = C[basis]
    D = {k: C[k] - C[key.key_blocks[k].relative_key.name] for k in C if k != basis}
    # the head: the part of the mesh above the neck would need a rig; the box of what any shape moves is what matters here
    H = np.ptp(B[:, 2]) if np.ptp(B[:, 2]) < 2.5 * np.ptp(B[:, 0]) else np.ptp(B[np.max([np.linalg.norm(d, axis=1) for d in D.values()], axis=0) > 1e-6][:, 2]) * 1.3
    T = triangles(ob)
    found, faults = [], []

    def say(level, text, repair="", show=None):
        found.append((level, text, repair))
        if show:
            faults.append((text, show))
    pc = lambda x: 100 * x / H
    print(f"FACE {ob.name}: {len(B)} vertices, {len(D)} shapes, {sum(c in shapes for c in fm.ARKIT)} of 52 ARKit movements, head {H:.3g} units high")

    # ---- the neutral
    on = {k.name: k.value for k in key.key_blocks[1:] if k.value}
    if on and not key.animation_data:
        say("NOTE", "shapes that are on in the neutral: " + ", ".join(f"{k}={v:.2f}" for k, v in on.items())[:160], "set them to 0, or apply them to the basis first")
    if any(k.relative_key.name != basis for k in key.key_blocks[1:]):
        say("NOTE", "shapes measured from another shape than the basis: " + ", ".join(k.name for k in key.key_blocks[1:] if k.relative_key.name != basis)[:160], "exporters write them against the basis: set relative key to the basis")
    if len(ob.modifiers) and any(m.type in ("MIRROR", "SUBSURF", "DECIMATE", "WELD") for m in ob.modifiers):
        say("NOTE", "modifiers that change the vertex count: " + ", ".join(m.type for m in ob.modifiers if m.type in ("MIRROR", "SUBSURF", "DECIMATE", "WELD")), "they cannot be applied while shapes exist; export without them or bake every shape")

    if key.animation_data:
        key.animation_data.action = None
    driven = {d.data_path.split('"')[1] for d in key.animation_data.drivers if '"' in d.data_path} if key.animation_data else set()
    if driven:
        print(f"  {len(driven)} shapes are driven by others and tested together with them")
    # ---- each shape by itself
    tree = KDTree(len(B))
    mid = float(np.median(B[:, 0][np.max([np.linalg.norm(d, axis=1) for d in D.values()], axis=0) > 1e-9])) if D else 0.0
    xs = np.sort(B[:, 0])
    mid = 0.0 if abs(xs[0] + xs[-1]) < 0.02 * (xs[-1] - xs[0]) else (xs[0] + xs[-1]) / 2
    for i, p in enumerate(B):
        tree.insert(p, i)
    tree.balance()
    twin = np.array([tree.find(Vector((2 * mid - p[0], p[1], p[2]))) [1] for p in B])
    twin_far = np.linalg.norm(B[twin] - np.c_[2 * mid - B[:, 0], B[:, 1:]], axis=1)
    symmetric = np.mean(twin_far < 0.003 * H)
    empty, dusty = [], []
    for k, d in D.items():
        m = np.linalg.norm(d, axis=1)
        if m.max() < 1e-5 * H:
            empty.append(k)
            continue
        tiny = np.mean((m > 0) & (m < 2e-4 * H))
        if tiny > 0.25 and np.mean(m > 2e-3 * H) < 0.5:
            dusty.append((k, tiny))
        if k in driven or re.search(r"(?i)hide|vanish", k):
            continue
        under = shapes["jawOpen"][0][0] if shapes.get("jawOpen") and k in [s for s, _ in shapes.get("mouthClose", [])] else None      # made to work on an open jaw only
        f = folds(B, posed(ob, C, {k: 1.0, **({under: 1.0} if under else {})}), T)
        if len(f) > max(3, 0.002 * len(T)):
            say("FIX", f"{k}: {len(f)} triangles turn over at full strength", "smooth it there, or halve its range: folded skin shades black", {k: 1.0})
    if empty:
        say("NOTE", f"{len(empty)} shapes move nothing: {', '.join(empty)[:200]}", "drop them before export, or sculpt them")
    if dusty:
        say("NOTE", f"{len(dusty)} shapes carry dust: a quarter or more of the vertices moves by less than 0.02% ({', '.join(k for k, _ in dusty)[:140]})", "split_shapes.py --clean 0.0002: dust costs memory in every engine and wrecks normals")

    # ---- sides
    canon = {s: c for c, r in shapes.items() for s, _ in r if not c.startswith("_")}
    left = 1 if [c for c in canon.values() if c.endswith("Left") and c not in ("jawLeft", "mouthLeft")] else 0
    if left:
        L = [s for s, c in canon.items() if c.endswith("Left") and c not in ("jawLeft", "mouthLeft")]
        side = np.mean([np.average(B[:, 0] - mid, weights=np.linalg.norm(D[s], axis=1) + 1e-12) for s in L if s in D])
        left = 1 if side > 0 else -1
        if left < 0:
            say("NOTE", "the shapes called Left move the side at -X: the character looks along +Y, or left means the viewer's left", "capture data will come out mirrored: check with one wink")
    for s, c in canon.items():
        if not c.endswith("Left") or c in ("jawLeft", "mouthLeft"):          # those two are directions
            continue
        r = next((x for x, y in canon.items() if y == c[:-4] + "Right"), None)
        if r is None:
            say("NOTE", f"{s} has no partner for the right side", "split_shapes.py --mirror " + s)
            continue
        if s not in D or r not in D or s in empty or r in empty:
            continue
        dl, dr = D[s], D[r]
        m = np.linalg.norm(dl, axis=1)
        wrong = (B[:, 0] - mid) * left < -0.04 * H
        leak = np.linalg.norm(dl[wrong], axis=1).max(initial=0) / m.max()
        if leak > 0.12:
            say("NOTE", f"{s}: {100 * leak:.0f}% of its strength reaches the other half of the face", "split_shapes.py --split on the two-sided shape with a softer middle")
        if symmetric > 0.8:
            ok = twin_far < 0.003 * H
            err = np.linalg.norm(dl[ok] * (-1, 1, 1) - dr[twin[ok]], axis=1)
            if np.percentile(err, 99) > 0.25 * max(m.max(), np.linalg.norm(dr, axis=1).max()):
                say("NOTE", f"{s} and {r} differ by up to {pc(np.percentile(err, 99)):.2f}% of the head", "fine if sculpted that way; else split_shapes.py --mirror " + s)
    if symmetric < 0.8:
        print(f"  (only {100 * symmetric:.0f}% of the vertices have a mirror partner: left and right were not compared)")

    # ---- eyes: does the blink close, and does it go round the eyeball or through it
    balls = eyeballs(ob, a.eyes)
    if not balls:
        print("  (no eyeballs found as separate round objects: give --eyes LEFT,RIGHT to test the blinks)")
    for o in balls:
        c, r = sphere(o)
        which = "Left" if (c[0] - mid) * left > 0 else "Right"
        row = shapes.get("eyeBlink" + which) or shapes.get("_both_blink")
        if not row or row[0][0] not in D:
            say("NOTE", f"no blink for {o.name}", "without one the eyes stare: sculpt eyeBlink" + which)
            continue
        d = sum(D[s] * w for s, w in row)
        V = lids(B, d, c, r)
        if len(V) < 4:
            continue
        # nearest vertices of the lid edge to the ball in the front, at rest
        at = lambda t: posed(ob, C, {s: w * t for s, w in row})
        deep = {t: float((r - np.linalg.norm(at(t)[V] - c, axis=1)).max()) for t in (0, 0.25, 0.5, 0.75, 1.0)}
        worst = max((0.25, 0.5, 0.75, 1.0), key=lambda t: deep[t])
        if deep[worst] - max(deep[0], 0) > 0.02 * r and deep[worst] > 0.03 * r:
            say("FIX", f"{row[0][0]}: at {worst:.2f} the lid is {100 * deep[worst] / r:.0f}% of the eye's radius inside {o.name}", f"split_shapes.py --roll {row[0][0]} --eyes {o.name}: a half-way shape that carries the lid over the ball", {row[0][0]: worst})
        # opening: along columns in front of the eye, gap between upper and lower lid edge
        def opening(P):
            F = P[np.linalg.norm(B - c, axis=1) < 1.35 * r]
            idx = np.nonzero(np.linalg.norm(B - c, axis=1) < 1.35 * r)[0]
            bv = BVHTree.FromPolygons([Vector(p) for p in P], [tuple(t) for t in T[np.isin(T, idx).any(1)]])
            free = 0
            for x in np.linspace(-0.35, 0.35, 5):
                run = 0
                for z in np.linspace(-0.6, 0.6, 49):
                    org = Vector((c[0] + x * r, c[1] - 3 * r, c[2] + z * r))
                    if bv.ray_cast(org, Vector((0, 1, 0)), 3 * r)[0] is None:
                        run += 1
                free = max(free, run)
            return free * 1.2 * r / 48 if len(F) else 0
        o0, o1 = opening(B), opening(at(1.0))
        print(f"  {o.name}: radius {pc(r):.1f}%, open {100 * o0 / (2 * r):.0f}% of its height; blink leaves {100 * o1 / max(o0, 1e-9):.0f}% open; lid inside the ball at most {100 * max(0, *deep.values()) / r:.0f}% of the radius (rest {100 * max(deep[0], 0) / r:.0f}%)")
        if o0 > 0.05 * r and o1 > 0.08 * o0:
            say("FIX", f"{row[0][0]}: at full strength {100 * o1 / o0:.0f}% of the eye is still open", "sculpt on until the lids meet; the seam sits low, a third up from the lower lid", {row[0][0]: 1.0})

    # ---- lips
    pairs = fm.lips(ob, {**shapes, **({"AA": vis["AA"]} if vis.get("AA") else {})})
    if pairs is None:
        say("NOTE", "upper and lower lip could not be told apart", "the mouth may be a closed skin (no slit), or jawOpen is missing")
    else:
        gap = lambda P: float(np.median(np.linalg.norm(P[pairs[:, 0]] - P[pairs[:, 1]], axis=1)))
        g0 = gap(B)
        jaw = [s for s, _ in shapes.get("jawOpen", [])]
        if jaw and shapes.get("mouthClose"):
            wide = gap(B + D[jaw[0]])
            cl = shapes["mouthClose"][0][0]
            for w in (0.3, 1.0):
                left_ = min(gap(B + w * D[jaw[0]] + x * D[cl]) for x in np.linspace(0, 1, 21))
                if left_ - g0 > 0.08 * (wide - g0) * w:
                    say("FIX", f"mouthClose does not bring the lips together over jawOpen {w}: {100 * (left_ - g0) / ((wide - g0) * w):.0f}% of the gap stays", "sculpt mouthClose on top of jawOpen=1: it exists only for that", {jaw[0]: w, cl: w})
                    break
            if gap(B + D[cl]) - g0 > 0 and np.linalg.norm(D[cl], axis=1).max() > 1e-6 and (D[cl][pairs[:, 1], 2] - D[cl][pairs[:, 0], 2]).mean() < 0:
                say("NOTE", "mouthClose opens the mouth on its own", "its sign is reversed")

    # ---- pairs of movements
    def both(base):
        if base + "Left" in shapes and base + "Right" in shapes:
            return shapes[base + "Left"] + shapes[base + "Right"]
        return shapes.get(base) or []
    tested = 0
    for x, y in PAIRS:
        rx, ry = both(x), both(y)
        if not rx or not ry or any(s not in D for s, _ in rx + ry):
            continue
        tested += 1
        dx, dy = sum(D[s] * w for s, w in rx), sum(D[s] * w for s, w in ry)
        fx, fy, f = (folds(B, posed(ob, C, {s: w for s, w in r_}), T) for r_ in (rx, ry, rx + ry))
        new = set(f) - set(fx) - set(fy)
        # doubling: both push the same skin the same way
        mx, my = np.linalg.norm(dx, axis=1), np.linalg.norm(dy, axis=1)
        same = (dx * dy).sum(1) > 0.6 * mx * my
        twice = np.where(same, np.minimum(mx, my) / max(mx.max(), my.max(), 1e-12), 0)
        show = {s: w for s, w in rx + ry}
        if len(new) > max(4, 0.002 * len(T)):
            say("FIX", f"{x} + {y}: {len(new)} triangles fold that are fine in each alone", f"split_shapes.py --fix \"{rx[0][0]}*{ry[0][0]}\" and sculpt the shape it makes", show)
        elif np.percentile(twice, 99.5) > 0.6:
            say("NOTE", f"{x} + {y} push the same skin twice ({100 * np.percentile(twice, 99.5):.0f}% of the larger one)", "keep their sum under 1 in animation, or add a corrective", show)
    if tested:
        print(f"  {tested} pairs of movements added up and looked at")
    order = {"FIX": 0, "NOTE": 1}
    found.sort(key=lambda x: order[x[0]])
    for lv, t, rep in found:
        print(f"{lv:4}  {t}" + (f"\n      -> {rep}" if rep else ""))
    print(f"{sum(x[0] == 'FIX' for x in found)} FIX, {sum(x[0] == 'NOTE' for x in found)} NOTE")
    if a.json:
        bl.write_json(a.json, [{"level": x, "finding": y, "repair": z} for x, y, z in found])
    if a.sheet and faults:
        sc = bpy.context.scene
        bl.mute_animation(key)
        for k in key.key_blocks:
            k.driver_remove("value")
        for i, (_, show) in enumerate(faults[:24]):
            for k in key.key_blocks[1:]:
                k.value = show.get(k.name, 0.0)
                k.slider_max = max(1.0, k.slider_max)
                k.keyframe_insert("value", frame=i + 1)
        sc.frame_start, sc.frame_end = 1, len(faults[:24])
        tmp = os.path.splitext(a.sheet)[0] + "_faults.blend"
        bl.save(tmp)
        print(f"  for the picture: preview.py {tmp} {a.sheet} --frames 1-{len(faults[:24])}:1 --view front --size 300   (frame n = finding n with a picture: {'; '.join(f'{i + 1} {t[:40]}' for i, (t, _) in enumerate(faults[:24]))})")
    sys.exit(1 if any(x[0] == "FIX" for x in found) else 0)


if __name__ == "__main__":
    main()
