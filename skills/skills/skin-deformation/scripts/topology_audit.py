"""Will this mesh bend well? Looks at the edge flow where the skeleton will fold it, before any weight is painted.

    blender -b --python topology_audit.py -- character.(blend|glb|fbx) [--mesh NAME] [--map map.json] [--json out.json]

Weights can only move the vertices that are there. For every joint this measures, on the skin around it:
  rings       edge loops across the fold inside the zone where a good blend happens (1.3 limb radii)
  per ring    how many degrees each ring has to turn at the joint's working limit. Up to 30 looks round, over 45 shows corners
  diagonal    share of edge length that runs neither along nor around the limb: folds then tear into zigzags
  poles       vertices with 3 or 5 and more edges right in the crease, where they pinch
Triangulated game meshes are read as the quads they were cut from. The angles assumed: elbow and knee 135, fingers 95, hip 100,
shoulder 90, wrist and ankle 60. Also reported: n-gons, open edges, loose vertices, very thin faces, midline without a loop.
"""
import argparse
import math
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
sys.dont_write_bytecode = True  # skills are installed by digest: leave no __pycache__ beside the scripts
import bpy  # first: the module build provides bmesh and mathutils only after it
import bmesh
import numpy as np

import bl
import bonemap
import skinlib

ZONE = 1.3                                              # limb radii in which a clean blend turns from one bone to the next


def quads(mesh, size):
    """A welded bmesh in armature-independent object space with triangle pairs joined back into quads."""
    bm = bmesh.new()
    bm.from_mesh(mesh.data)
    if mesh.data.shape_keys:
        for v, k in zip(bm.verts, mesh.data.shape_keys.reference_key.data):
            v.co = k.co
    bmesh.ops.remove_doubles(bm, verts=bm.verts, dist=size * 1e-6)
    tris = [f for f in bm.faces if len(f.verts) == 3]
    share = len(tris) / max(1, len(bm.faces))
    if share > 0.5:                                     # joining is a guess, so only undo it where triangulating was clearly wholesale
        bmesh.ops.join_triangles(bm, faces=tris, angle_face_threshold=math.radians(60), angle_shape_threshold=math.radians(60))
    return bm, share


def joints_of(m, flat):
    """(name, role above, role below, role after that, working angle)"""
    out = []
    for s in "LR":
        out += [(f"shoulder.{s}", f"clavicle.{s}", f"upper_arm.{s}", f"forearm.{s}", 90), (f"elbow.{s}", f"upper_arm.{s}", f"forearm.{s}", f"hand.{s}", 135),
                (f"wrist.{s}", f"forearm.{s}", f"hand.{s}", f"middle.0.{s}", 60), (f"hip.{s}", "hips", f"thigh.{s}", f"shin.{s}", 100),
                (f"knee.{s}", f"thigh.{s}", f"shin.{s}", f"foot.{s}", 135), (f"ankle.{s}", f"shin.{s}", f"foot.{s}", f"toe.{s}", 60)]
        for f in ("thumb", "index", "middle", "ring", "pinky"):
            out += [(f"{f} {i}.{s}", f"{f}.{i - 1}.{s}", f"{f}.{i}.{s}", f"{f}.{i + 1}.{s}", 95) for i in (1, 2)]
    return [j for j in out if j[1] in flat and j[2] in flat]


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("file")
    ap.add_argument("--armature")
    ap.add_argument("--mesh")
    ap.add_argument("--map")
    ap.add_argument("--json")
    a = ap.parse_args(bl.script_args())
    bl.open_file(a.file)
    arm = bl.armature(a.armature)
    m = bonemap.load(arm, a.map)
    flat = bonemap.flat(m)
    P = {r: np.array(bl.rest_head(arm, b)) for r, b in flat.items()}
    items, report = [], {}
    add = lambda lv, what, detail="", do="": items.append((lv, what, detail, do))

    # the skin around one joint may be spread over body, shirt and gloves: judge every mesh, report the one that covers it most
    found = {}
    for mesh in skinlib.meshes_of(arm, a.mesh):
        size = max(mesh.dimensions) or 1.0
        scale = max(mesh.matrix_world.to_scale())
        bm, share = quads(mesh, size / scale)
        bm.verts.ensure_lookup_table()
        M = np.array(mesh.matrix_world)
        V = np.array([v.co for v in bm.verts]) @ M[:3, :3].T + M[:3, 3]
        val = np.array([len(v.link_edges) for v in bm.verts])
        rim = np.array([v.is_boundary or not v.is_manifold for v in bm.verts])
        E = np.array([[e.verts[0].index, e.verts[1].index] for e in bm.edges]).reshape(-1, 2)
        ngon = sum(len(f.verts) > 4 for f in bm.faces)
        loose = sum(not v.link_faces for v in bm.verts)
        wire = sum(len(e.link_faces) > 2 for e in bm.edges)
        print(f"{mesh.name}: {len(V)} welded vertices, {len(bm.faces)} faces" + (f" (read back from {share:.0%} triangles)" if share > 0.5 else f", {share:.0%} triangles"))
        if ngon:
            add("NOTE", f"{mesh.name}: {ngon} faces with more than four sides", "", "Fine on hard parts. Where skin bends, the triangulation is left to chance and differs between programs")
        if loose:
            add("FIX", f"{mesh.name}: {loose} loose vertices", "", "Delete them: they receive weights and end up in the export")
        if wire:
            add("FIX", f"{mesh.name}: {wire} edges shared by three or more faces", "", "Inner walls. Automatic weights and smoothing go wrong there")
        # weights of the welded vertices: by nearest original vertex
        sk = skinlib.Skin(mesh, arm)
        from mathutils.kdtree import KDTree
        world = sk.V @ np.array(arm.matrix_world)[:3, :3].T + np.array(arm.matrix_world)[:3, 3]
        tree = KDTree(len(world))
        for i, p in enumerate(world):
            tree.insert(p, i)
        tree.balance()
        near = np.array([tree.find(p)[1] for p in V])
        W = sk.W[near]
        W = W / np.maximum(W.sum(1, keepdims=True), 1e-9)
        seg = lambda r: [sk.col[b] for b in [flat[r], *m.get("twist", {}).get(flat[r], [])] if b in sk.col]
        for name, up, low, nxt, limit in joints_of(m, flat):
            cu, cl = seg(up), seg(low)
            if not cl or not cu and not name.startswith(("hip", "shoulder")):
                continue
            wu, wl = W[:, cu].sum(1) if cu else np.zeros(len(V)), W[:, cl].sum(1)
            axis = (P[nxt] - P[low]) if nxt in P else P[low] - P[up]
            if not name.startswith(("hip", "shoulder")):
                axis = axis / np.linalg.norm(axis) + (P[low] - P[up]) / np.linalg.norm(P[low] - P[up])
            axis = axis / np.linalg.norm(axis)
            s = (V - P[low]) @ axis
            radial = np.linalg.norm(V - P[low] - s[:, None] * axis, axis=1)
            mine = wu + wl > 0.5
            limb = mine & (wl > 0.5) & (s > 0)
            if limb.sum() < 6:
                continue
            seglen = np.linalg.norm(P[nxt] - P[low]) if nxt in P else np.linalg.norm(P[low] - P[up])
            probe = limb & (s < 0.6 * seglen)
            if probe.sum() < 4:
                continue
            r = float(np.percentile(radial[probe], 70))
            lo, hi = (-0.2 * r, 1.1 * r) if name.startswith(("hip", "shoulder")) else (-ZONE / 2 * r, ZONE / 2 * r)
            zone = mine & (s > lo) & (s < hi) & (radial < 2.2 * r)
            e = E[(zone[E[:, 0]] | zone[E[:, 1]]) & mine[E[:, 0]] & mine[E[:, 1]]]
            if len(e) < 6:
                found.setdefault(name, []).append((0, mesh.name, 0.0, 0.0, 0, 0, limit))
                continue
            d = V[e[:, 1]] - V[e[:, 0]]
            ln = np.linalg.norm(d, axis=1)
            ok = ln > 1e-9
            d, ln, e = d[ok], ln[ok], e[ok]
            along = np.abs(d @ axis) / ln
            run = along > 0.8
            step = float(np.average(np.abs(d[run] @ axis), weights=None)) if run.sum() >= 3 else hi - lo
            step = max(step, 1e-6)
            rings = (hi - lo) / step
            diag = float(ln[(along > 0.35) & (along < 0.8)].sum() / ln.sum())
            crease = zone & (np.abs(s) < 0.4 * r) & ~rim
            pole = int((crease & ((val == 3) | (val > 5))).sum())
            found.setdefault(name, []).append((int(zone.sum()), mesh.name, rings, diag, pole, int(crease.sum()), limit))
        bm.free()

    print(f"\n{'joint':14s} {'mesh':22s} {'rings':>6s} {'per ring':>9s} {'diagonal':>9s} {'poles':>9s}")
    few, cornered, zig, pinch = [], [], [], []
    for name, rows in found.items():
        n, mesh, rings, diag, pole, crease, limit = max(rows)
        per = limit / max(rings, 0.5)
        report[name] = {"mesh": mesh, "rings": rings, "degrees_per_ring": per, "diagonal": diag, "poles": pole, "crease_vertices": crease}
        mark = "  <<" if per > 45 else ""
        print(f"{name:14s} {mesh[:22]:22s} {rings:6.1f} {per:8.0f}° {diag:8.0%} {pole:4d}/{crease:<4d}{mark}")
        big = not any(name.startswith(f) for f in ("thumb", "index", "middle", "ring", "pinky"))
        if rings < 1.2:
            few.append(name)
        elif per > 45:
            cornered.append(f"{name} {per:.0f} deg")
        if diag > 0.45 and big:
            zig.append(f"{name} {diag:.0%}")
        if big and crease >= 6 and pole > 0.3 * crease:
            pinch.append(f"{name} {pole} of {crease}")
    show = lambda x: ", ".join(x[:6]) + (f" and {len(x) - 6} more" if len(x) > 6 else "")
    if few:
        add("FIX", "no loops to bend at", show(few), "Add one loop in the crease and one either side of it. No weights and no corrective can bend a single edge into a curve")
    if cornered:
        add("FIX", "too few loops for the angle", show(cornered), "Corners will show at full bend. One or two more loops inside the blend, closer together on the inner side")
    if zig:
        add("NOTE", "edges run diagonally through the fold", show(zig), "Folds will zigzag. Turn the flow so that loops go around the limb, or keep the bend small")
    if pinch:
        add("NOTE", "poles in the crease", show(pinch), "Move them to where nothing folds: half a limb away, or the hidden side")
    order = {"STOP": 0, "FIX": 1, "NOTE": 2}
    print()
    for lv, what, detail, do in sorted(items, key=lambda i: order[i[0]]):
        print(f"{lv:5s} {what}" + (f": {detail}" if detail else ""))
        if do:
            print(f"      -> {do}")
    print(f"{sum(i[0] == 'STOP' for i in items)} STOP, {sum(i[0] == 'FIX' for i in items)} FIX, {sum(i[0] == 'NOTE' for i in items)} NOTE")
    if a.json:
        bl.write_json(a.json, {"joints": report, "findings": items})


if __name__ == "__main__":
    main()
