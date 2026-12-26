"""Where does it turn? Finds axes, centres, radii, gear teeth and contact edges from the geometry of machine parts.

    blender -b --python find_pivots.py -- machine.(blend|glb|fbx) [--only A,B] [--split OBJECT --out parts.blend] [--json pivots.json]

Object origins in delivered models are seldom where the thing turns. This reads the shape instead:
  round     parts that are the same all the way round an axis: wheels, pulleys, shafts, knobs, gears (with the number of teeth)
  edge      where two parts touch along a line: the likely hinge between them
  inside    a round part inside another on the same axis: a piston in its cylinder, a shaft in its bearing. It slides or turns along that axis
--split separates one object into its loose parts first, for models that arrive as a single mesh.
Take the results as proposals: check them against what the machine is for, then put them in the spec for build_mechanism.py ("at", "axis").
"""
import argparse
import math
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
sys.dont_write_bytecode = True  # skills are installed by digest: leave no __pycache__ beside the scripts
import bpy
import numpy as np
from mathutils.bvhtree import BVHTree

import bl


def unit(v):
    return np.asarray(v, float) / max(np.linalg.norm(v), 1e-12)


def world_points(ob):
    me = ob.data
    v = np.empty(len(me.vertices) * 3, np.float32)
    me.vertices.foreach_get("co", v)
    M = np.array(ob.matrix_world)
    return v.reshape(-1, 3) @ M[:3, :3].T + M[:3, 3]


def circle(p):
    """Least squares circle through 2D points: centre, radius, spread of the radius."""
    A = np.c_[2 * p, np.ones(len(p))]
    sol = np.linalg.lstsq(A, (p ** 2).sum(1), rcond=None)[0]
    c = sol[:2]
    r = np.linalg.norm(p - c, axis=1)
    return c, float(r.mean()), float(r.std())


def revolve(V, extra=()):
    """The axis about which a part looks the same all round, or None. Judged on its outermost ring only, so spokes and bolts do no harm."""
    c0 = (V.min(0) + V.max(0)) / 2
    _, _, vt = np.linalg.svd(V - V.mean(0), full_matrices=False)
    best = None
    for a in [*vt, *np.eye(3), *extra]:
        a = unit(a)
        u = unit(np.cross(a, [1, 0, 0] if abs(a[0]) < 0.9 else [0, 1, 0]))
        w = np.cross(a, u)
        p = (V - c0) @ np.stack([u, w], 1)
        centre = np.zeros(2)
        for _ in range(3):                              # the outer ring, by direction, about the current centre
            ang = np.arctan2(*(p - centre).T[::-1])
            rad = np.linalg.norm(p - centre, axis=1)
            bins = ((ang + math.pi) / (2 * math.pi) * 24).astype(int) % 24
            rim = np.array([rad[bins == b].max() if (bins == b).any() else np.nan for b in range(24)])
            full = np.mean([(ang[rad > 0.94 * np.nanmax(rim)] // (math.pi / 4) == b).any() for b in range(-4, 4)])    # rim present in all eight directions
            idx = [np.flatnonzero(bins == b)[rad[bins == b].argmax()] for b in range(24) if (bins == b).any()]
            if len(idx) < 3:
                break
            centre, r, sd = circle(p[idx])
        if len(idx) < 3 or r <= 0:
            continue
        width = np.ptp((V - c0) @ a)
        miss = sd / r + 0.6 * (1 - full)
        if best is None or miss < best["miss"] - 1e-4:
            best = {"miss": float(miss), "axis": a, "centre": c0 + centre[0] * u + centre[1] * w, "radius": r, "width": float(width), "u": u, "w": w}
    if best is None or best["miss"] > 0.045 or len(V) < 12:
        return None
    a = best["axis"]
    k = int(np.argmax(np.abs(a)))
    if a[k] < 0:
        best["axis"] = -a
    s = (V - best["centre"]) @ best["axis"]
    best["centre"] = best["centre"] + best["axis"] * (s.min() + s.max()) / 2
    return best


def teeth(V, rev):
    """Number of teeth of a gear, read from the outline. 0 for smooth rims."""
    p = V - rev["centre"]
    x, y = p @ rev["u"], p @ rev["w"]
    r, ang = np.hypot(x, y), np.arctan2(y, x)
    far = r > 0.6 * rev["radius"]
    n = 720
    rim = np.zeros(n)
    order = np.argsort(ang[far])
    a, q = ang[far][order], r[far][order]
    if len(a) < 24:
        return 0
    grid = np.linspace(-math.pi, math.pi, n, endpoint=False)
    bins = {}
    for t, v in zip(np.round(a, 4), q):
        bins.setdefault(t, []).append(v)
    t = np.array(sorted(bins))
    lo = np.array([max(bins[k]) for k in t])
    rim = np.interp(grid, np.r_[t - 2 * math.pi, t, t + 2 * math.pi], np.tile(lo, 3))
    f = np.abs(np.fft.rfft(rim - rim.mean()))
    f[:5] = 0
    k = int(f[:200].argmax())
    depth = (np.percentile(rim, 95) - np.percentile(rim, 5)) / rev["radius"]
    return k if depth > 0.04 and f[k] > 6 * np.median(f[5:200] + 1e-9) and f[k] * 2 / n > 0.012 * rev["radius"] else 0


def tree(ob):
    ob.data.calc_loop_triangles()
    M = ob.matrix_world
    return BVHTree.FromPolygons([M @ v.co for v in ob.data.vertices], [t.vertices[:] for t in ob.data.loop_triangles])


def sample(ob, n=1500, seed=0):
    ob.data.calc_loop_triangles()
    V = world_points(ob)
    F = np.array([t.vertices[:] for t in ob.data.loop_triangles])
    t = V[F]
    area = np.linalg.norm(np.cross(t[:, 1] - t[:, 0], t[:, 2] - t[:, 0]), axis=1)
    rng = np.random.default_rng(seed)
    k = rng.choice(len(F), n, p=area / area.sum())
    u, v = rng.random((2, n, 1))
    u, v = np.where(u + v > 1, 1 - u, u), np.where(u + v > 1, 1 - v, v)
    return t[k, 0] + u * (t[k, 1] - t[k, 0]) + v * (t[k, 2] - t[k, 0])


def touching(a, b, ta, tb, near):
    """Points where two parts come within `near` of each other."""
    pts = []
    for ob, other in ((a, tb), (b, ta)):
        for p in np.concatenate([sample(ob), world_points(ob)[:3000]]):
            hit = other.find_nearest(p, near)
            if hit[0] is not None:
                pts.append((np.array(hit[0]) + p) / 2)
    return np.array(pts)


def describe(obs, near=None):
    out, trees = {}, {o.name: tree(o) for o in obs}
    size = max(np.ptp(np.concatenate([world_points(o) for o in obs]), axis=0).max(), 1e-9)
    near = near or 0.004 * size
    for o in obs:
        V = world_points(o)
        rev = revolve(V, [np.array(o.matrix_world)[:3, k] for k in range(3)])
        row = {"centre": ((V.min(0) + V.max(0)) / 2).tolist(), "size": np.ptp(V, axis=0).tolist()}
        if rev:
            row["round"] = {"at": rev["centre"].tolist(), "axis": rev["axis"].tolist(), "radius": rev["radius"], "width": rev["width"], "off_round": rev["miss"], "teeth": teeth(V, rev)}
        out[o.name] = row
    contacts = []
    for i, a in enumerate(obs):
        for b in obs[i + 1:]:
            A, B = world_points(a), world_points(b)
            if (A.min(0) > B.max(0) + near).any() or (B.min(0) > A.max(0) + near).any():
                continue
            ra, rb = out[a.name].get("round"), out[b.name].get("round")
            if ra and rb and abs(np.dot(ra["axis"], rb["axis"])) > 0.995:
                d = np.array(ra["at"]) - np.array(rb["at"])
                off = np.linalg.norm(d - np.dot(d, ra["axis"]) * np.array(ra["axis"]))
                if off < 0.05 * max(ra["radius"], rb["radius"]):
                    thin, thick = sorted((a.name, b.name), key=lambda n: out[n]["round"]["radius"])
                    contacts.append({"parts": [thin, thick], "kind": "inside", "axis": ra["axis"], "at": out[thin]["round"]["at"]})
                    continue
            p = touching(a, b, trees[a.name], trees[b.name], near)
            if len(p) < 3:
                continue
            c = p.mean(0)
            _, s, vt = np.linalg.svd(p - c, full_matrices=False)
            s = s / math.sqrt(len(p))
            row = {"parts": [a.name, b.name], "at": c.tolist(), "kind": "face"}
            small = min(np.linalg.norm(np.ptp(A, axis=0)), np.linalg.norm(np.ptp(B, axis=0)))
            if s[0] > 3 * s[1] and s[0] * 3.4 > 0.15 * small:
                ax = vt[0] * (1 if vt[0][np.argmax(np.abs(vt[0]))] > 0 else -1)
                row.update(kind="edge", axis=ax.tolist(), length=float(s[0] * 3.46))
            elif s[0] * 3.4 < 0.12 * small:
                row["kind"] = "point"
            contacts.append(row)
    return out, contacts


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("file")
    ap.add_argument("--only")
    ap.add_argument("--split", help="separate this object into loose parts first")
    ap.add_argument("--out", help=".blend with the separated parts")
    ap.add_argument("--near", type=float, help="distance that still counts as touching (default 0.4 %% of the machine)")
    ap.add_argument("--json")
    a = ap.parse_args(bl.script_args())
    bl.open_file(a.file)
    if a.split:
        ob = bpy.data.objects.get(a.split) or sys.exit(f"STOP: no object {a.split!r}")
        bl.activate(ob, "EDIT")
        bpy.ops.mesh.select_all(action="SELECT")
        bpy.ops.mesh.remove_doubles(threshold=1e-6)      # split normals would otherwise make every face its own part
        bpy.ops.mesh.separate(type="LOOSE")
        bpy.ops.object.mode_set(mode="OBJECT")
        if a.out:
            bl.save(a.out)
    want = set(a.only.split(",")) if a.only else None
    obs = [o for o in bpy.context.scene.objects if o.type == "MESH" and len(o.data.polygons) and not o.name.startswith("WGT") and (not want or o.name in want)]
    if not obs:
        sys.exit("STOP: no mesh objects")
    parts, contacts = describe(obs, a.near)
    three = lambda v: "(" + ", ".join(f"{x:.3f}" for x in v) + ")"
    for n, r in parts.items():
        q = r.get("round")
        o = np.array(bpy.data.objects[n].matrix_world.translation)
        if q:
            off = np.linalg.norm(o - np.array(q["at"]) - np.dot(o - np.array(q["at"]), q["axis"]) * np.array(q["axis"]))
            print(f"{n[:22]:22s} round  at {three(q['at'])}  axis {three(q['axis'])}  radius {q['radius']:.3f}" + (f"  {q['teeth']} teeth" if q["teeth"] else "")
                  + (f"  (object origin is {off:.3f} off this axis)" if off > 0.02 * q["radius"] else ""))
        else:
            print(f"{n[:22]:22s} -      centre {three(r['centre'])}  size {three(r['size'])}")
    print()
    for c in contacts:
        x, y = c["parts"]
        if c["kind"] == "edge":
            print(f"{x} | {y}: touch along a line at {three(c['at'])}, direction {three(c['axis'])}, {c['length']:.3f} long: hinge?")
        elif c["kind"] == "inside":
            print(f"{x} | {y}: on one axis {three(c['axis'])}: slides or turns along it?")
        else:
            print(f"{x} | {y}: touch at {three(c['at'])} ({c['kind']})")
    if a.json:
        bl.write_json(a.json, {"parts": parts, "contacts": contacts})


if __name__ == "__main__":
    main()
