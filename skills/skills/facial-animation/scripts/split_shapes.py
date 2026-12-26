"""Edit the shapes of a face: split left and right, mirror, clean, carry lids over the eyeball, repair pairs, rename.

    blender -b --python split_shapes.py -- face.blend out.blend [operations, done in this order]
      --clean 0.0002                       forget movements smaller than this share of the head (dust)
      --drop-empty                         remove shapes that move nothing
      --split Smile[,Frown]  [--soft 0.12] Smile_L and Smile_R that add up to Smile exactly; soft = width of the blend, in head widths
      --mirror Smile_L[,Blink_L]           make or replace the partner on the other side
      --roll eyeBlink_L[,eyeBlink_R] --eyes EyeL[,EyeR]    half-way shape that carries the lid over the ball, driven by the blink
      --combine "jawOpen*mouthSmile=Sculpt"  Sculpt is the finished look with both at 1: stored as a corrective driven by the product
      --fix "jawOpen*mouthSmile"           the same, with a first look made here by relaxing the folded skin
      --between "browDown_L@0.5=Sculpt"    Sculpt is the finished look at half strength
      --names arkit | short                rename to eyeBlinkLeft (capture, engines) or eyeBlink_L (mirroring in Blender)
"""
import argparse
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
sys.dont_write_bytecode = True  # skills are installed by digest: leave no __pycache__ beside the scripts
import bpy  # noqa: F401  (has to be imported before mathutils)
import numpy as np
from mathutils import Vector
from mathutils.bvhtree import BVHTree
from mathutils.interpolate import poly_3d_calc

import bl
import face_audit as fa
import facemap as fm


class Face:
    def __init__(self, ob):
        self.ob, self.key = ob, ob.data.shape_keys
        self.n = len(ob.data.vertices)
        self.B = self.get(self.key.reference_key.name)
        self.W = np.array(ob.matrix_world)[:3, :3]
        P = self.B @ self.W.T
        self.size = np.ptp(P, axis=0)
        self.scale = np.linalg.norm(self.W[:, 0])

    def get(self, name):
        c = np.zeros(self.n * 3)
        self.block(name).data.foreach_get("co", c)
        return c.reshape(-1, 3)

    def block(self, name):
        return self.key.key_blocks.get(name) or sys.exit(f"STOP: no shape {name!r}; there are {', '.join(k.name for k in self.key.key_blocks[1:])[:400]}")

    def delta(self, name):
        return self.get(name) - self.get(self.block(name).relative_key.name)

    def put(self, name, delta):
        """Shape `name` = basis + delta, created if missing."""
        kb = self.key.key_blocks.get(name)
        if kb is None:
            kb = self.ob.shape_key_add(name=name, from_mix=False)
        kb.relative_key = self.key.reference_key
        kb.data.foreach_set("co", (self.B + delta).ravel())
        kb.value = 0.0
        return kb

    def drive(self, name, expression, **sources):
        self.block(name).driver_remove("value")
        d = self.block(name).driver_add("value").driver
        d.type = "SCRIPTED"
        for v, shape in sources.items():
            x = d.variables.new()
            x.name, x.type = v, "SINGLE_PROP"
            t = x.targets[0]
            t.id_type, t.id = "KEY", self.key
            t.data_path = f'key_blocks["{shape}"].value'
        d.expression = expression


def other_side(name):
    for a, b in (("Left", "Right"), ("left", "right"), ("_L", "_R"), (".L", ".R"), ("_l", "_r"), (".l", ".r")):
        if name.endswith(a):
            return name[:-len(a)] + b
        if name.endswith(b):
            return name[:-len(b)] + a
    return None


def relax(ob, P, T, rounds=60, around=3):
    """Unfold: the delta of turned-over triangles and their neighbourhood is evened out until nothing is turned over."""
    n = len(P)
    P0 = np.array([list(v.co) for v in ob.data.vertices])
    link = np.array([e.vertices[:] for e in ob.data.edges])
    deg = np.bincount(link.ravel(), minlength=n).astype(float)
    D, bad = P - P0, fa.folds(P0, P, T)
    first = len(bad)
    for turn in range(6):
        if not len(bad):
            break
        w = np.zeros(n)
        w[np.unique(T[bad])] = 1
        for _ in range(around + turn):
            m = np.zeros(n)
            np.maximum.at(m, link[:, 0], w[link[:, 1]])
            np.maximum.at(m, link[:, 1], w[link[:, 0]])
            w = np.maximum(w, 0.75 * m)
        for _ in range(rounds):
            s = np.zeros((n, 3))
            np.add.at(s, link[:, 0], D[link[:, 1]])
            np.add.at(s, link[:, 1], D[link[:, 0]])
            D = D + 0.6 * w[:, None] * (s / np.maximum(deg, 1)[:, None] - D)
        bad = fa.folds(P0, P0 + D, T)
    return P0 + D, first, len(bad)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("file")
    ap.add_argument("out")
    ap.add_argument("--mesh")
    for x in ("split", "mirror", "roll", "eyes", "names"):
        ap.add_argument("--" + x)
    ap.add_argument("--soft", type=float, default=0.12)
    ap.add_argument("--clean", type=float)
    ap.add_argument("--drop-empty", action="store_true")
    for x in ("combine", "fix", "between"):
        ap.add_argument("--" + x, action="append", default=[])
    a = ap.parse_args(bl.script_args())
    bl.open_file(a.file)
    ob = fm.face_mesh(a.mesh)
    F = Face(ob)
    each = lambda s: [x.strip() for x in (s or "").split(",") if x.strip()]
    H = F.size[2] / F.scale
    if a.clean:
        gone = 0
        for k in F.key.key_blocks[1:]:
            d = F.delta(k.name)
            m = np.linalg.norm(d, axis=1)
            t = a.clean * H
            keep = np.clip((m - t) / t, 0, 1)                         # fades in between one and two thresholds, so no step is left
            gone += int(((m > 0) & (keep == 0)).sum())
            F.put(k.name, d * keep[:, None])
        print(f"CLEAN {gone} movements below {100 * a.clean:g}% of the head forgotten")
    if a.drop_empty:
        dead = [k.name for k in F.key.key_blocks[1:] if np.abs(F.delta(k.name)).max() < 1e-6 * H]
        for k in dead:
            ob.shape_key_remove(F.key.key_blocks[k])
        print(f"DROP {len(dead)}: {', '.join(dead)}")
    P = F.B @ F.W.T + np.array(ob.matrix_world)[:3, 3]
    lo, hi = P[:, 0].min(), P[:, 0].max()
    mid = 0.0 if abs(lo + hi) < 0.02 * (hi - lo) else (lo + hi) / 2
    left = 1.0
    if L := [k.name for k in F.key.key_blocks[1:] if fm.split_side(k.name)[1] == "Left" and "jaw" not in k.name.lower() and not re.fullmatch(r"(?i)mouth[_. ]?left", k.name)]:
        w = sum(np.linalg.norm(F.delta(k), axis=1) for k in L)
        left = 1.0 if ((P[:, 0] - mid) * w).sum() > 0 else -1.0
    for name in each(a.split):
        d = F.delta(name)
        t = np.clip(0.5 + (P[:, 0] - mid) * left / (a.soft * F.size[0]), 0, 1)
        t = t * t * (3 - 2 * t)
        F.put(name + "_L", d * t[:, None])
        F.put(name + "_R", d * (1 - t)[:, None])
        err = np.abs(F.delta(name + "_L") + F.delta(name + "_R") - d).max()
        print(f"SPLIT {name}: {name}_L + {name}_R = {name} to {err / H:.1e} of the head")
    for name in each(a.mirror):
        o = other_side(name) or sys.exit(f"STOP: {name!r} has no side in its name")
        ob.data.calc_loop_triangles()
        T = fa.triangles(ob)
        bv = BVHTree.FromPolygons([Vector(p) for p in P], [tuple(map(int, t)) for t in T])
        d = F.delta(name) @ F.W.T
        new, far = np.zeros_like(d), 0.0
        for i, p in enumerate(P):
            hit, _, tri, dist = bv.find_nearest(Vector((2 * mid - p[0], p[1], p[2])))
            w = poly_3d_calc([Vector(P[j]) for j in T[tri]], hit)
            new[i] = sum(x * d[j] for x, j in zip(w, T[tri])) * (-1, 1, 1)
            far = max(far, dist)
        F.put(o, new @ np.linalg.inv(F.W).T)
        print(f"MIRROR {name} -> {o}" + (f"  << the halves differ by up to {100 * far / F.size[2]:.1f}% of the head: look at it" if far > 0.01 * F.size[2] else ""))
    balls = [fa.sphere(o) for o in fa.eyeballs(ob, a.eyes)] if a.roll else []
    for name in each(a.roll):
        d = F.delta(name) @ F.W.T
        m = np.linalg.norm(d, axis=1)
        if not balls:
            sys.exit("STOP: --roll needs --eyes with the eyeball objects")
        ctr = np.average(P, axis=0, weights=m)
        c, r = min(balls, key=lambda x: np.linalg.norm(x[0] - ctr))
        half = P + 0.5 * d
        r0, r1, now = (np.linalg.norm(Q - c, axis=1) for Q in (P, P + d, half))
        near = (m > 0.02 * m.max()) & (r0 < 1.6 * r)
        want = np.maximum((r0 + r1) / 2, r * 1.01)                    # half-way round the ball, never inside it
        lift = np.where(near, want - now, 0)
        lift = np.where((r0 < r * 0.995) & (r1 < r * 0.995), 0, np.maximum(lift, 0))      # skin that lives behind the lid edge stays there
        mid_ = (half - c) / np.maximum(now, 1e-12)[:, None] * lift[:, None]
        n2 = f"{name}_half"
        F.put(n2, mid_ @ np.linalg.inv(F.W).T)
        F.drive(n2, "4*a*(1-a)", a=name)
        print(f"ROLL {name}: {n2} lifts the lid by up to {100 * lift.max() / r:.1f}% of the eye's radius at half strength, driven")
    T = fa.triangles(ob)
    for spec in [*a.combine, *(x for x in a.fix)]:
        pair, _, sculpt = spec.partition("=")
        parts = [x.strip() for x in pair.split("*")]
        both = F.B + sum(F.delta(p) for p in parts)
        if sculpt:
            goal = F.get(sculpt.strip())
            text = f"from {sculpt.strip()}"
        else:
            goal, n0, n1 = relax(ob, both, T)
            text = f"{n0} folded triangles before, {n1} after"
        n2 = "_x_".join(parts)
        F.put(n2, goal - both)
        F.drive(n2, "*".join("abcd"[:len(parts)]), **dict(zip("abcd", parts)))
        print(f"PAIR {n2}: {text}; driven by the product, so it is absent whenever one of them is")
    for spec in a.between:
        m = re.match(r"(.+)@([\d.]+)=(.+)$", spec) or sys.exit(f"STOP: --between wants name@0.5=Sculpt, not {spec!r}")
        name, at, sculpt = m.group(1).strip(), float(m.group(2)), m.group(3).strip()
        n2 = f"{name}_at{round(at * 100)}"
        F.put(n2, F.get(sculpt) - F.B - at * F.delta(name))
        F.drive(n2, f"min(a/{at:g},(1-a)/{1 - at:g})", a=name)
        print(f"BETWEEN {n2}: exact at {at:g}, gone at 0 and 1")
    if a.names:
        n = 0
        for c, row in fm.load(ob)[0].items():
            if c.startswith("_") or len(row) != 1:
                continue
            new = c if a.names == "arkit" else re.sub("Left$", "_L", re.sub("Right$", "_R", c)) if c not in ("jawLeft", "jawRight", "mouthLeft", "mouthRight") else c
            if new != row[0][0] and new not in F.key.key_blocks:
                F.key.key_blocks[row[0][0]].name = new                # drivers and curves follow
                n += 1
        print(f"NAMES {n} renamed to the {a.names} spelling")
    bl.refresh()
    bl.save(a.out)
    print("SAVED " + a.out)


if __name__ == "__main__":
    main()
