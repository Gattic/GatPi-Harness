"""Hit shapes and a ragdoll for a skinned character, fitted to the skin and limited to how the character really moves.

    blender -b --python make_colliders.py -- game.blend --json colliders.json [--out colliders.blend] [--style hitbox|ragdoll]
        [--mass 75] [--ucx MESH] [--also weapon_r:box] [--map map.json]

One shape per body part, stored in the space of its joint, so an engine parents it and is done:
  capsules on limbs, a sphere or capsule for the head, boxes for hands and feet, boxes or capsules on the torso
Sizes come from the skin each joint moves, at the 85th percentile: a shape round the outermost vertex hits air, and players notice.
  hitbox    every part, as tight as the body. For traces and damage
  ragdoll   12 to 16 parts, shrunk until neighbours do not overlap at rest (overlap makes a ragdoll explode), with masses and joint limits.
            Limits are read from the clips in the file: the widest swing and twist actually used plus a margin, elbows and knees as hinges
--ucx MESH writes convex pieces named UCX_MESH_01... for Unreal's static mesh import (props, vehicles); skeletons use the JSON.
Checked at the end: how much of the skin is covered, how far shapes stick out of it, which pairs overlap at rest.
"""
import argparse
import math
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
sys.dont_write_bytecode = True  # skills are installed by digest: leave no __pycache__ beside the scripts
import bpy
import numpy as np
from mathutils import Matrix, Quaternion

import bl
import bonemap

SHARE = {"head": 0.0694, "hips": 0.14, "spine": 0.295, "upper_arm": 0.0271, "forearm": 0.0162, "hand": 0.0061, "thigh": 0.1416, "shin": 0.0433, "foot": 0.0137}


def skin(arm):
    """World positions at rest and the strongest bone of every vertex, over all meshes."""
    pos, who = [], []
    for ob in bl.skinned_meshes(arm):
        names = {g.index: g.name for g in ob.vertex_groups}
        src = ob.data.shape_keys.reference_key.data if ob.data.shape_keys else ob.data.vertices
        M = np.array(ob.matrix_world)
        for v, s in zip(ob.data.vertices, src):
            best = max(v.groups, key=lambda g: g.weight, default=None)
            if best is not None and names[best.group] in arm.data.bones:
                pos.append((M @ np.array([*s.co, 1.0]))[:3])
                who.append(names[best.group])
    return np.array(pos), np.array(who)


def capsule(P, a, b):
    """Capsule along a-b round the points P: radius at the 85th percentile, ends pulled in so the caps reach the skin and no further."""
    y = b - a
    L = np.linalg.norm(y)
    y = y / L
    t = (P - a) @ y
    off = P - a - t[:, None] * y
    mid = (t > 0.1 * L) & (t < 0.9 * L)
    use = mid if mid.sum() > 8 else np.ones(len(P), bool)
    c = off[use].mean(0)                                # flesh is not centred on the bone: calves sit behind, bellies in front
    r = float(np.percentile(np.linalg.norm(off[use] - c, axis=1), 85))
    lo, hi = max(np.percentile(t, 3), -0.35 * r), min(np.percentile(t, 97), L + 0.35 * r)
    half = max(0.0, (hi - lo) / 2 - r)
    return a + y * (lo + hi) / 2 + c, y, r, half


def box(P, y, z):
    """Oriented box with y and roughly z given."""
    y = y / np.linalg.norm(y)
    z = z - (z @ y) * y
    z = z / np.linalg.norm(z)
    R = np.stack([np.cross(y, z), y, z], 1)
    q = P @ R
    lo, hi = np.percentile(q, 4, axis=0), np.percentile(q, 96, axis=0)
    return R @ ((lo + hi) / 2), R, (hi - lo) / 2


def inside(P, s):
    q = (P - s["c"]) @ s["R"]
    if s["type"] == "box":
        return np.max(np.abs(q) - s["half"], axis=1)
    if s["type"] == "sphere":
        return np.linalg.norm(q, axis=1) - s["r"]
    q[:, 1] = np.maximum(0, np.abs(q[:, 1]) - s["h"])
    return np.linalg.norm(q, axis=1) - s["r"]


def cloud(s):
    """Points on the shape's surface, for overlap tests."""
    rng = np.random.default_rng(0)
    d = rng.normal(size=(500, 3))
    d /= np.linalg.norm(d, axis=1, keepdims=True)
    if s["type"] == "box":
        q = d / np.max(np.abs(d), axis=1, keepdims=True) * s["half"]
    else:
        q = d * s["r"]
        if s["type"] == "capsule":
            q[:, 1] += np.sign(q[:, 1]) * s["h"] * np.where(np.abs(d[:, 1]) < 0.35, rng.random(500), 1)
    return s["c"] + q @ s["R"].T


def limits(arm, parts, acts):
    """Largest swing and twist of each part against its parent part over all clips, in degrees, about the rest pose."""
    out, bend = {b: [0.0, 0.0, 0.0] for b in parts}, {b: [0.0, np.zeros(3)] for b in parts}
    rest = {b: bl.rest_world(arm, b).to_3x3().normalized() for b in parts}
    for act in acts:
        bl.assign_action(arm, act)
        lo, hi = act.frame_range
        for f in np.linspace(lo, hi, min(40, int(hi - lo) + 1)):
            bl.set_frame(float(f))
            for b, up in parts.items():
                if not up:
                    continue
                now = bl.world(arm, up).to_3x3().normalized().inverted() @ bl.world(arm, b).to_3x3().normalized()
                was = rest[up].inverted() @ rest[b]
                q = (was.inverted() @ now).to_quaternion()
                if q.w < 0:
                    q.negate()
                twist = 2 * math.atan2(q.y, q.w)
                sw = q @ Quaternion((0, 1, 0), -twist)
                ang = 2 * math.acos(max(-1, min(1, sw.w)))
                n = math.hypot(sw.x, sw.z) or 1
                r = out[b]
                bend[b][0] = max(bend[b][0], ang)
                bend[b][1] += np.array([sw.x, 0.0, sw.z]) / n * ang * (1 if np.dot([sw.x, 0, sw.z], bend[b][1]) >= 0 else -1)
                r[0], r[1], r[2] = max(r[0], abs(ang * sw.x / n)), max(r[1], abs(ang * sw.z / n)), max(r[2], abs(twist))
    axis = {b: v / (np.linalg.norm(v) or 1) for b, (_, v) in bend.items()}
    return {b: [*(math.degrees(x) for x in v), math.degrees(bend[b][0]), axis[b].tolist()] for b, v in out.items()}


def hull(points):
    """Convex hull of points as a bmesh, and its volume."""
    import bmesh
    bm = bmesh.new()
    for q in points:
        bm.verts.new(q)
    r = bmesh.ops.convex_hull(bm, input=bm.verts)
    junk = {g for g in r["geom_unused"] + r["geom_interior"] if isinstance(g, bmesh.types.BMVert)}
    bmesh.ops.delete(bm, geom=list(junk), context="VERTS")
    return bm, abs(bm.calc_volume())


def convex_pieces(ob, count):
    """Cover a mesh with at most `count` convex hulls: cut where it saves most empty volume, join where joining costs least."""
    import bmesh
    from mathutils import Vector
    bm = bmesh.new()
    bm.from_mesh(ob.data)
    bmesh.ops.remove_doubles(bm, verts=bm.verts, dist=1e-6)
    bm.verts.ensure_lookup_table()
    seen, pieces = set(), []
    for v in bm.verts:                                   # loose parts first: a mirror or an axle is its own piece
        if v.index in seen or not v.link_edges:
            continue
        todo, isle = [v], []
        while todo:
            w = todo.pop()
            if w.index in seen:
                continue
            seen.add(w.index)
            isle.append(w)
            todo += [e.other_vert(w) for e in w.link_edges]
        pts = np.array([list(w.co) for w in isle])
        if len(pts) > 3 and np.linalg.matrix_rank(pts - pts.mean(0), tol=1e-5 * max(ob.dimensions)) == 3:
            idx = {w: i for i, w in enumerate(isle)}
            pieces.append((pts, np.array([[idx[e.verts[0]], idx[e.verts[1]]] for w in isle for e in w.link_edges if e.verts[0] is w])))
    bm.free()

    def volume(p):
        h, v = hull(p[0])
        h.free()
        return v

    def cut(p, k, at):
        """Points of both halves, with the crossing points of edges added to each."""
        pts, ed = p
        s = pts[:, k] - at
        cross = ed[s[ed[:, 0]] * s[ed[:, 1]] < 0]
        t = (s[cross[:, 0]] / (s[cross[:, 0]] - s[cross[:, 1]]))[:, None]
        new = pts[cross[:, 0]] + t * (pts[cross[:, 1]] - pts[cross[:, 0]])
        out = []
        for side in (s <= 0, s >= 0):
            keep = np.flatnonzero(side)
            number = -np.ones(len(pts), int)
            number[keep] = np.arange(len(keep))
            e = ed[side[ed[:, 0]] & side[ed[:, 1]]]
            out.append((np.concatenate([pts[keep], new]), number[e] if len(e) else np.zeros((0, 2), int)))
        return out

    vols = [volume(p) for p in pieces]
    while len(pieces) > count:
        best = None
        big = sorted(range(len(pieces)), key=lambda i: vols[i])[:12]         # the smallest look for a host
        for i in big:
            for j in range(len(pieces)):
                if i != j:
                    v = volume((np.concatenate([pieces[i][0], pieces[j][0]]), None))
                    if best is None or v - vols[i] - vols[j] < best[0]:
                        best = (v - vols[i] - vols[j], i, j, v)
        _, i, j, v = best
        pieces[j] = (np.concatenate([pieces[j][0], pieces[i][0]]), np.concatenate([pieces[j][1], pieces[i][1] + len(pieces[j][0])]))
        vols[j] = v
        del pieces[i], vols[i]
    total = sum(vols)
    while len(pieces) < count:
        best = None
        for i, p in enumerate(pieces):
            lo, hi = p[0].min(0), p[0].max(0)
            for k in range(3):
                for u in (0.25, 0.4, 0.5, 0.6, 0.75):
                    halves = cut(p, k, lo[k] + u * (hi[k] - lo[k]))
                    if min(len(h[0]) for h in halves) < 4 or any(np.linalg.matrix_rank(h[0] - h[0].mean(0), tol=1e-5 * max(ob.dimensions)) < 3 for h in halves):
                        continue
                    vv = [volume(h) for h in halves]
                    if best is None or vols[i] - sum(vv) > best[0]:
                        best = (vols[i] - sum(vv), i, halves, vv)
        if best is None or best[0] < 0.02 * total:       # another piece would save less than 2 % of the volume
            break
        _, i, halves, vv = best
        pieces[i:i + 1], vols[i:i + 1] = halves, vv
    out = []
    for k, p in enumerate(pieces, 1):
        bm, _ = hull(p[0])
        me = bpy.data.meshes.new(f"UCX_{ob.name}_{k:02d}")
        bm.to_mesh(me)
        bm.free()
        o = bpy.data.objects.new(me.name, me)
        o.matrix_world = ob.matrix_world.copy()
        bpy.context.scene.collection.objects.link(o)
        out.append(o)
    whole = volume((np.concatenate([p[0] for p in pieces]), None))
    print(f"{len(out)} pieces enclose {sum(vols) / whole:.0%} of the volume a single hull would")
    return out


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("file")
    ap.add_argument("--json")
    ap.add_argument("--out", help="a .blend with the shapes as wire objects parented to the bones, for looking at them")
    ap.add_argument("--style", choices=("hitbox", "ragdoll"), default="hitbox")
    ap.add_argument("--mass", type=float, default=75.0)
    ap.add_argument("--margin", type=float, default=10.0, help="degrees added to the limits seen in the clips")
    ap.add_argument("--also", default="", help="extra joints: name:box or name:capsule, comma separated")
    ap.add_argument("--ucx", help="object to wrap in convex pieces instead of a skeleton")
    ap.add_argument("--pieces", type=int, default=6)
    ap.add_argument("--armature")
    ap.add_argument("--map")
    a = ap.parse_args(bl.script_args())
    bl.open_file(a.file)
    if a.ucx:
        ob = bpy.data.objects.get(a.ucx) or sys.exit(f"STOP: no object {a.ucx!r}; there are {[o.name for o in bpy.data.objects if o.type == 'MESH']}")
        made = convex_pieces(ob, a.pieces)
        for o in made:
            print(f"{o.name}: {len(o.data.vertices)} vertices, {len(o.data.polygons)} faces")
            if len(o.data.vertices) > 255:
                print("  NOTE over 255 vertices: PhysX refuses it. Decimate the hull")
        bl.save(a.out or os.path.splitext(a.file)[0] + "_ucx.blend")
        return
    arm = bl.armature(a.armature)
    m = bonemap.load(arm, a.map)
    flat = bonemap.flat(m)
    was = arm.data.pose_position
    arm.data.pose_position = "REST"
    bl.refresh(arm)
    V, who = skin(arm)
    H = {r: np.array(bl.rest_head(arm, b)) for r, b in flat.items()}
    P = {b.name: b.parent.name if b.parent else None for b in arm.data.bones}
    kids = {}
    for b, p in P.items():
        kids.setdefault(p, []).append(b)
    height = float(np.ptp(V[:, 2]))
    up = np.array([0, 0, 1.0])
    left = H["thigh.L"] - H["thigh.R"]
    left[2] = 0
    left /= np.linalg.norm(left)
    fwd = np.cross(left, up)

    # which joint carries which shape; everything below a carrier that carries nothing itself belongs to it
    want = [("hips", "box"), ("head", "head")]
    n = len(m["spine"])
    if n:
        pick = range(n) if a.style == "hitbox" and n <= 3 else sorted({n - 1, *( [n // 2] if n > 1 and a.style == "hitbox" else [])}) if a.style == "ragdoll" else sorted({0, n // 2, n - 1})
        want += [(f"spine.{i}", "box") for i in pick]
    if a.style == "hitbox":
        want += [(f"neck.{0}", "capsule")] if m["neck"] else []
    for s in "LR":
        want += [(f"{x}.{s}", "capsule") for x in ("upper_arm", "forearm", "thigh", "shin")] + [(f"{x}.{s}", "box") for x in ("hand", "foot")]
    carriers = {flat[r]: (r, k) for r, k in want if r in flat}
    for x in [x for x in a.also.split(",") if x]:
        b, k = x.split(":")
        carriers[b] = (b, k)
    order = [b.name for b in arm.data.bones if b.name in carriers]

    def owner(b):
        while b and b not in carriers:
            b = P[b]
        return b or flat["hips"]

    own = np.array([owner(b) for b in who])
    shapes = {}
    for b in order:
        r, kind = carriers[b]
        pts = V[own == b]
        if len(pts) < 6:
            print(f"NOTE {b} moves too little skin for a shape")
            continue
        kindname, _, s = r.partition(".")
        nxt = {"upper_arm": f"forearm.{s}", "forearm": f"hand.{s}", "thigh": f"shin.{s}", "shin": f"foot.{s}"}.get(kindname)
        h0 = np.array(bl.rest_head(arm, b))
        if kind == "head":
            c, y, rad, half = capsule(pts, np.percentile(pts, 0.5, axis=0) * [0, 0, 1] + [*pts.mean(0)[:2], 0], np.percentile(pts, 99.5, axis=0) * [0, 0, 1] + [*pts.mean(0)[:2], 0])
            shape = {"type": "capsule" if half > 0.15 * rad else "sphere", "c": c, "R": np.stack([np.cross(y, fwd), y, np.cross(np.cross(y, fwd), y)], 1), "r": rad, "h": half}
        elif kind == "capsule":
            end = H.get(nxt) if nxt in H else np.array(bl.rest_tail(arm, b)) if kindname != "neck" else H["head"]
            c, y, rad, half = capsule(pts, h0, end)
            x = np.cross(y, fwd if abs(y @ fwd) < 0.9 else up)
            x /= np.linalg.norm(x)
            shape = {"type": "capsule", "c": c, "R": np.stack([x, y, np.cross(x, y)], 1), "r": rad, "h": half}
        else:
            y = {"hand": lambda: H.get(f"middle.0.{s}", np.array(bl.rest_tail(arm, b))) - h0, "foot": lambda: (H.get(f"toe.{s}", np.array(bl.rest_tail(arm, b))) - h0) * [1, 1, 0]}.get(kindname, lambda: up)()
            c, R, half3 = box(pts, y, {"foot": up}.get(kindname, fwd) if kindname != "hand" else np.cross(y, H.get(f"index.0.{s}", h0 + up) - H.get(f"pinky.0.{s}", h0)))
            shape = {"type": "box", "c": c, "R": R, "half": half3}
        shape["role"], shape["parent"] = r, owner(P[b]) if P[b] and owner(P[b]) != b else None
        if b == flat["hips"]:
            shape["parent"] = None
        shapes[b] = shape

    def overlaps():
        bad = []
        names = list(shapes)
        for i, x in enumerate(names):
            for y in names[i + 1:]:
                d = -min(inside(cloud(shapes[x]), shapes[y]).min(), inside(cloud(shapes[y]), shapes[x]).min())
                if d > 0.002 * height:
                    bad.append((x, y, float(d), shapes[x]["parent"] == y or shapes[y]["parent"] == x))
        return bad

    def trim(b, other):
        """Give way only on the side where the other shape is, so a thigh gets shorter at the hip and not at the knee."""
        s, q = shapes[b], cloud(shapes[other])
        deep = q[np.argmin(inside(q, s))]
        l = (deep - s["c"]) @ s["R"]
        near = s["parent"] == other or shapes[other]["parent"] == b
        cut = 0.006 * height
        if s["type"] == "box":
            k = int(np.argmax(np.abs(l) / s["half"]))
            s["half"] = s["half"] - np.eye(3)[k] * cut / 2
            s["c"] = s["c"] - s["R"][:, k] * math.copysign(cut / 2, l[k])
        elif s["type"] == "capsule" and near and s["h"] > cut:
            s["h"] -= cut / 2
            s["c"] = s["c"] - s["R"][:, 1] * math.copysign(cut / 2, l[1])
        else:
            s["r"] -= cut / 3

    if a.style == "ragdoll":
        for _ in range(60):
            bad = overlaps()
            if not bad:
                break
            for x, y, *_ in bad:
                trim(x, y)
                trim(y, x)
    bad = overlaps()
    dist = np.min([inside(V, s) for s in shapes.values()], axis=0)
    covered = float((dist < 0.012 * height).mean())
    from mathutils.bvhtree import BVHTree
    stick = {}
    trees = []
    for ob in bl.skinned_meshes(arm):
        ob.data.calc_loop_triangles()
        M = ob.matrix_world
        trees.append(BVHTree.FromPolygons([M @ v.co for v in ob.data.vertices], [t.vertices[:] for t in ob.data.loop_triangles]))
    for b, s in shapes.items():
        far = []
        for p in cloud(s)[::4]:
            hits = [h for h in (t.find_nearest(p) for t in trees) if h[0] is not None]
            loc, nor, _, d = min(hits, key=lambda h: h[3])
            if (np.array(p) - np.array(loc)) @ np.array(nor) > 0:
                far.append(d)
        stick[b] = float(np.percentile(far, 90)) if far else 0.0
    arm.data.pose_position = was

    lim = {}
    acts = [x for x in bpy.data.actions if any(fc.data_path.startswith("pose.bones") for fc in bl.fcurves(arm, x))]
    if arm.animation_data:
        for t in arm.animation_data.nla_tracks:
            t.mute = True
    if a.style == "ragdoll" and acts:
        lim = limits(arm, {b: s["parent"] for b, s in shapes.items()}, acts)
    total = sum(SHARE.get(s["role"].split(".")[0], 0.02) / max(1, sum(q["role"].split(".")[0] == "spine" for q in shapes.values()) if s["role"].startswith("spine") else 1) for s in shapes.values())
    data = {"height": height, "space": "each shape in the rest space of its joint: position, then quaternion (x y z w); the long axis of capsules is local Y; metres as in the file", "shapes": []}
    print(f"\n{'joint':18s} {'shape':8s} {'size':28s} {'sticks out':>10s}" + ("   swing x / z, twist (deg)" if lim else ""))
    for b, s in shapes.items():
        rest = np.array(bl.rest_world(arm, b).normalized())
        L = np.linalg.inv(rest) @ np.block([[s["R"], s["c"][:, None]], [np.zeros((1, 3)), np.ones((1, 1))]])
        q = Matrix(L[:3, :3].tolist()).to_quaternion()
        row = {"joint": b, "parent": s["parent"], "type": s["type"], "position": L[:3, 3].tolist(), "rotation": [q.x, q.y, q.z, q.w]}
        if s["type"] == "box":
            row["half_extents"] = s["half"].tolist()
            size = " x ".join(f"{2 * x:.3f}" for x in s["half"])
        else:
            row["radius"], row["half_height"] = s["r"], s["h"] if s["type"] == "capsule" else 0.0
            size = f"r {s['r']:.3f}" + (f", length {2 * (s['h'] + s['r']):.3f}" if s["type"] == "capsule" else "")
        tail = ""
        if a.style == "ragdoll":
            k = s["role"].split(".")[0]
            row["mass"] = a.mass * SHARE.get(k, 0.02) / (max(1, sum(q["role"].startswith("spine") for q in shapes.values())) if k == "spine" else 1) / total
            if b in lim and s["parent"]:
                hinge = k in ("forearm", "shin")
                sx, sz, tw, most = (min(175.0, x + a.margin) for x in lim[b][:4])
                row["joint_type"] = "hinge" if hinge else "cone"
                row["limits_deg"] = {"swing_x": sx, "swing_z": sz, "twist": tw} if not hinge else {"bend": min(150.0, most), "axis": lim[b][4]}
                tail = f"   hinge, 0 to {min(150.0, most):.0f}" if hinge else f"   {sx:.0f} / {sz:.0f}, {tw:.0f}"
        data["shapes"].append(row)
        print(f"{b[:18]:18s} {s['type']:8s} {size:28s} {stick[b] / height:10.1%}{tail}")
    print(f"\n{covered:.0%} of the skin lies in or within 1.2 % of height of a shape")
    if covered < 0.85:
        print("NOTE uncovered skin: hats, hair, skirts or gear. Add their joints with --also, or leave them out on purpose")
    for b, d in stick.items():
        if d > 0.03 * height:
            print(f"NOTE {b}: the shape stands {d / height:.1%} of height off the skin; a split into two shapes would fit better")
    if a.style == "ragdoll":
        print("overlaps at rest: " + (", ".join(f"{x} with {y}" for x, y, *_ in bad) if bad else "none") + (f". Mass {sum(r['mass'] for r in data['shapes']):.1f}" ))
        if bad:
            print("  << a ragdoll with overlapping shapes jumps apart on its first frame. Exclude these pairs from colliding, or shrink them by hand")
        if not acts:
            print("NOTE no clips in the file, so no joint limits: bake clips in first, or set them by hand")
    if a.json:
        bl.write_json(a.json, data)
        print("SAVED " + a.json)
    if a.out:
        import bmesh
        col = bpy.data.collections.new("Colliders")
        bpy.context.scene.collection.children.link(col)
        for b, s in shapes.items():
            bm = bmesh.new()
            if s["type"] == "box":
                bmesh.ops.create_cube(bm, size=2.0)
                for v in bm.verts:
                    v.co = [c * h for c, h in zip(v.co, s["half"])]
            else:
                bmesh.ops.create_uvsphere(bm, u_segments=16, v_segments=9, radius=s["r"])
                for v in bm.verts:                       # poles along local Y
                    x, y, z = v.co
                    v.co = (x, z + (math.copysign(s["h"], z) if abs(z) > 1e-6 else 0.0), -y)
            me = bpy.data.meshes.new(f"COL_{b}")
            bm.to_mesh(me)
            bm.free()
            ob = bpy.data.objects.new(me.name, me)
            col.objects.link(ob)
            ob.display_type = "WIRE"
            ob.hide_render = True
            ob.parent, ob.parent_type, ob.parent_bone = arm, "BONE", b
            W = Matrix(np.block([[s["R"], s["c"][:, None]], [np.zeros((1, 3)), np.ones((1, 1))]]).tolist())
            bone = arm.data.bones[b]
            ob.matrix_parent_inverse = (arm.matrix_world @ bone.matrix_local @ Matrix.Translation((0, bone.length, 0))).inverted()
            ob.matrix_basis = W
        bl.save(a.out)
        print("SAVED " + a.out)


if __name__ == "__main__":
    main()
