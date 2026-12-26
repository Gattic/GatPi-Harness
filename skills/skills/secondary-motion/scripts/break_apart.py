"""Break an object into pieces, let them fall, and store the whole collapse in one skinned mesh with a bone per piece.

    blender -b --python break_apart.py -- scene.blend out.blend --object Wall [--pieces 24] [--at x,y,z] [--push 4] [--grain z:4] [--frames 60] [--fps 30]
        [--on Floor[,Crate]] [--density 2000] [--seed 1] [--settle] [--action collapse]
    blender -b --python break_apart.py -- scene.blend out.blend --objects "Chunk*"      pieces that are already simulated or animated: only pack them

--at is where it is hit: pieces are smaller there and fly away from it at --push metres a second (0 = it only falls). The object must be a
closed mesh; every piece is closed too. The result is exported like a character: one mesh, one skeleton, one clip. Pieces that never move
share the bone "still". Checked: volume kept, pieces closed, pieces through the floor, rest at the end, skinned mesh against the simulation.
"""
import argparse
import fnmatch
import math
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
sys.dont_write_bytecode = True  # skills are installed by digest: leave no __pycache__ beside the scripts
import bpy
import bmesh
import numpy as np
from mathutils import Matrix, Vector

import bl


def volume(bm):
    return abs(bm.calc_volume())


def split(ob, n, at, rng, grain=None):
    """Voronoi pieces: every piece keeps what is nearer to its own seed than to any other. Faces of the cuts get the last material slot."""
    bm = bmesh.new()
    bm.from_mesh(ob.data)
    bm.transform(ob.matrix_world)
    bmesh.ops.triangulate(bm, faces=bm.faces)
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    open_ = sum(not e.is_manifold for e in bm.edges)
    if open_:
        sys.exit(f"STOP: {ob.name} is not closed ({open_} open edges): fill the holes, or give a wall some thickness (Solidify)")
    whole = volume(bm)
    P = np.array([v.co[:] for v in bm.verts])
    lo, hi = P.min(0), P.max(0)
    size = np.ptp(P, axis=0).max()
    G = np.ones(3)                                                    # along the grain distances count less: long splinters
    if grain:
        ax, _, k = grain.partition(":")
        G["xyz".index(ax)] = 1 / float(k or 4) ** 2
    dist = lambda v: np.sqrt((v * v * G).sum(-1))
    from mathutils.bvhtree import BVHTree
    bv = BVHTree.FromBMesh(bm)

    def inside(p):
        hits, o = 0, Vector(p)
        for _ in range(64):
            h = bv.ray_cast(o, Vector((0.0123, 0.0456, 1)).normalized())
            if h[0] is None:
                break
            hits, o = hits + 1, h[0] + Vector((0.0123, 0.0456, 1)).normalized() * 1e-5 * size
        return hits % 2 == 1
    seeds = []
    while len(seeds) < n:
        best, far = None, -1
        for _ in range(12):                                           # the loneliest of a few candidates: no slivers
            for _ in range(60):
                p = lo + rng.random(3) * (hi - lo)
                if at is not None and rng.random() < 0.6:
                    p = np.clip(at + rng.normal(0, 0.18 * size, 3), lo, hi)
                if inside(p):
                    break
            else:
                continue
            d = min((dist(p - s) for s in seeds), default=1.0) * (1 if at is None else 1 / (0.15 * size + np.linalg.norm(p - at)))
            if d > far:
                best, far = p, d
        if best is None:
            sys.exit("STOP: found no inside: are the normals and the volume of this mesh in order?")
        seeds.append(best)
    S = np.array(seeds)
    slot = len(ob.data.materials)
    out = []
    for i, s in enumerate(S):
        b = bm.copy()
        for j in np.argsort(dist(S - s))[1:]:
            mid, nrm = (S[j] + s) / 2, (S[j] - s) * G
            far = max((((v.co - Vector(mid)).dot(Vector(nrm)) for v in b.verts)), default=-1)
            if far <= 0:
                continue
            g = bmesh.ops.bisect_plane(b, geom=[*b.verts, *b.edges, *b.faces], plane_co=mid, plane_no=nrm, clear_outer=True, dist=1e-6 * size)
            edges = [e for e in g["geom_cut"] if isinstance(e, bmesh.types.BMEdge) and e.is_boundary]
            if edges:
                f = bmesh.ops.holes_fill(b, edges=edges, sides=0)["faces"]
                for x in f:
                    x.material_index = slot
                    x.smooth = False
            if not b.verts:
                break
        if len(b.verts) < 4:
            b.free()
            continue
        bmesh.ops.triangulate(b, faces=[f for f in b.faces if len(f.verts) > 4])
        bmesh.ops.recalc_face_normals(b, faces=b.faces)
        out.append((b, volume(b), sum(not e.is_manifold for e in b.edges)))
    bm.free()
    return out, whole, slot


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("file")
    ap.add_argument("out")
    ap.add_argument("--object")
    ap.add_argument("--objects")
    ap.add_argument("--pieces", type=int, default=24)
    ap.add_argument("--at")
    ap.add_argument("--grain", help="wood: axis of the grain and how long the splinters are, e.g. z:4")
    ap.add_argument("--push", type=float, default=3.0)
    ap.add_argument("--frames", type=int, default=60)
    ap.add_argument("--fps", type=int)
    ap.add_argument("--on", default="")
    ap.add_argument("--density", type=float, default=2000)
    ap.add_argument("--seed", type=int, default=1)
    ap.add_argument("--settle", action="store_true", help="the last quarter is eased into rest, so that the clip can end there")
    ap.add_argument("--action", default="collapse")
    ap.add_argument("--range")
    a = ap.parse_args(bl.script_args())
    bl.open_file(a.file)
    sc = bpy.context.scene
    if a.fps:
        sc.render.fps, sc.render.fps_base = a.fps, 1.0
    fps = sc.render.fps / sc.render.fps_base
    rng = np.random.default_rng(a.seed)
    floor = [bpy.data.objects.get(n) or sys.exit(f"STOP: no object {n!r}") for n in a.on.split(",") if n]
    made = False
    if a.object:
        src = bpy.data.objects.get(a.object) or sys.exit(f"STOP: no object {a.object!r}")
        at = np.array([float(x) for x in a.at.split(",")]) if a.at else None
        parts, whole, _ = split(src, a.pieces, at, rng, a.grain)
        kept, holes = sum(v for _, v, _ in parts), sum(h > 0 for *_, h in parts)
        print(f"BREAK {src.name}: {len(parts)} pieces, volume kept {100 * kept / whole:.2f}%, smallest piece {100 * min(v for _, v, _ in parts) / whole:.2f}%, {holes} not closed")
        if abs(kept / whole - 1) > 0.01 or holes:
            print("  << the cuts did not close everywhere: self-intersections or doubled faces in the object")
        mats = [s.material for s in src.material_slots]
        inner = bpy.data.materials.get(src.name + "_inside") or bpy.data.materials.new(src.name + "_inside")
        obs = []
        for i, (b, v, _) in enumerate(parts):
            c = sum((x.co for x in b.verts), Vector()) / len(b.verts)
            b.transform(Matrix.Translation(-c))
            me = bpy.data.meshes.new(f"{src.name}_piece.{i:03}")
            b.to_mesh(me)
            b.free()
            for m in [*mats, inner]:
                me.materials.append(m)
            o = bpy.data.objects.new(me.name, me)
            o.location = c
            sc.collection.objects.link(o)
            obs.append(o)
        src.hide_set(True)
        src.hide_render = True
        # ---- let it fall
        lo, hi = 1, a.frames
        sc.frame_set(1)
        if sc.rigidbody_world is None:
            bpy.ops.rigidbody.world_add()
        rw = sc.rigidbody_world
        rw.substeps_per_frame, rw.solver_iterations = max(10, int(600 / fps)), 30
        rw.point_cache.frame_start, rw.point_cache.frame_end = 1, a.frames + 12
        size = max(src.dimensions)
        for o in [*obs, *floor]:
            bl.activate(o)
            if o.rigid_body is None:
                bpy.ops.rigidbody.object_add(type="ACTIVE" if o in obs else "PASSIVE")
            r = o.rigid_body
            r.collision_shape = "CONVEX_HULL" if o in obs else "MESH"
            r.use_margin, r.collision_margin = True, 0.0004 * size
            r.friction, r.restitution = 0.7, 0.05
            if o in obs:
                r.mass = max(parts[obs.index(o)][1] * a.density, 1e-3)
                r.linear_damping, r.angular_damping = 0.04, 0.2
        if a.push and at is not None:                                 # a shove is a short stretch of keyed motion that the simulation takes over
            for o in obs:
                d = np.array(o.location) - at
                r = np.linalg.norm(d)
                v = d / max(r, 1e-6) * a.push * math.exp(-(r / (0.45 * size)) ** 2)
                o.rigid_body.kinematic = True
                o.rigid_body.keyframe_insert("kinematic", frame=1)
                o.keyframe_insert("location", frame=1)
                o.location = Vector(np.array(o.location) + v * 2 / fps)
                o.keyframe_insert("location", frame=3)
                o.rigid_body.keyframe_insert("kinematic", frame=2)
                o.rigid_body.kinematic = False
                o.rigid_body.keyframe_insert("kinematic", frame=3)
                for fc in bl.fcurves(o):
                    for k in fc.keyframe_points:
                        k.interpolation = "LINEAR" if fc.data_path == "location" else "CONSTANT"
        made = True
    elif a.objects:
        obs = [o for o in sc.objects if o.type == "MESH" and any(fnmatch.fnmatchcase(o.name, p) for p in a.objects.split(","))]
        if len(obs) < 1:
            sys.exit(f"STOP: no mesh matches {a.objects!r}")
        lo, hi = map(int, a.range.split(",")) if a.range else (sc.frame_start, sc.frame_end)
    else:
        sys.exit("STOP: --object to break, or --objects to pack")
    # ---- watch every piece
    track = {o: [] for o in obs}
    for f in range(min(1, lo), hi + 1):
        sc.frame_set(f)
        dep = bpy.context.evaluated_depsgraph_get()
        if f >= lo:
            for o in obs:
                track[o].append(np.array(o.evaluated_get(dep).matrix_world))
    M = np.array([track[o] for o in obs])                             # pieces x frames x 4 x 4
    F = M.shape[1]
    cloud = [np.array([v.co[:] for v in o.data.vertices]) for o in obs]
    where = lambda i, f: cloud[i] @ M[i, f, :3, :3].T + M[i, f, :3, 3]
    size = np.ptp(np.concatenate([where(i, 0) for i in range(len(obs))]), axis=0).max()
    if a.settle:
        n = max(2, F // 4)
        u = np.linspace(0, 1, n) ** 2 * (3 - 2 * np.linspace(0, 1, n))
        for i in range(len(obs)):
            a1 = Matrix(M[i, -1])
            for j, k in enumerate(u):
                was = Matrix(M[i, F - n + j])
                q = was.to_quaternion().slerp(a1.to_quaternion(), k)
                M[i, F - n + j] = np.array(Matrix.LocRotScale(was.translation.lerp(a1.translation, k), q, was.to_scale()))
    path = np.array([max(np.linalg.norm(where(i, f) - where(i, 0), axis=1).max() for f in range(0, F, max(1, F // 20))) for i in range(len(obs))])
    still = path < 0.001 * size
    speed = np.array([np.linalg.norm(where(i, F - 1) - where(i, F - 2), axis=1).max() * fps for i in range(len(obs))]) if F > 1 else np.zeros(len(obs))
    # ---- one mesh, one skeleton
    data = bpy.data.armatures.new((a.object or "Pieces") + "_rig")
    rig = bpy.data.objects.new(data.name, data)
    sc.collection.objects.link(rig)
    bl.activate(rig, "EDIT")
    root = data.edit_bones.new("root")
    root.head, root.tail = (0, 0, 0), (0, 0, 0.1 * size)
    root.use_deform = bool(still.any())
    names = []
    for i, o in enumerate(obs):
        if still[i]:
            names.append("root")
            continue
        c = where(i, 0).mean(0)
        e = data.edit_bones.new(f"piece.{i:03}")
        e.head, e.tail = Vector(c), Vector(c + [0, 0, 0.05 * size])
        e.parent = root
        names.append(e.name)
    bl.activate(rig, "OBJECT")
    bm = bmesh.new()
    mats, owner = [], []
    for i, o in enumerate(obs):
        me = o.data.copy()
        me.transform(Matrix(M[i, 0]))
        order = {}
        for k, m in enumerate(o.data.materials):
            if m not in mats:
                mats.append(m)
            order[k] = mats.index(m)
        first = len(bm.faces)
        bm.from_mesh(me)
        bm.faces.ensure_lookup_table()
        for f in bm.faces[first:]:
            f.material_index = order.get(f.material_index, 0)
        owner += [i] * len(me.vertices)
        bpy.data.meshes.remove(me)
    me = bpy.data.meshes.new((a.object or "Pieces") + "_broken")
    bm.to_mesh(me)
    bm.free()
    for m in mats:
        me.materials.append(m)
    skin = bpy.data.objects.new(me.name, me)
    sc.collection.objects.link(skin)
    skin.parent = rig
    owner = np.array(owner)
    for i, n in enumerate(names):
        g = skin.vertex_groups.get(n) or skin.vertex_groups.new(name=n)
        g.add([int(x) for x in np.nonzero(owner == i)[0]], 1.0, "REPLACE")
    skin.modifiers.new("Armature", "ARMATURE").object = rig
    rig.animation_data_create()
    bl.assign_action(rig, bpy.data.actions.new(a.action))
    keys = 0
    for i, n in enumerate(names):
        if n == "root":
            continue
        pb = rig.pose.bones[n]
        pb.rotation_mode = "QUATERNION"
        rest = np.array(rig.data.bones[n].matrix_local)
        inv0 = np.linalg.inv(M[i, 0])
        L = [Matrix((np.linalg.inv(rest) @ M[i, f] @ inv0 @ rest).tolist()) for f in range(F)]
        q = [m.to_quaternion() for m in L]
        for x, y in zip(q, q[1:]):
            if x.dot(y) < 0:
                y.negate()
        bl.write_curves(rig, pb, "location", [list(m.translation) for m in L], lo)
        bl.write_curves(rig, pb, "rotation_quaternion", [list(x) for x in q], lo)
        keys += 7 * F
    # ---- check on the finished mesh
    deep, off = 0.0, 0.0
    from mathutils.bvhtree import BVHTree
    trees = []
    for o in floor:
        o.data.calc_loop_triangles()
        trees.append(BVHTree.FromPolygons([o.matrix_world @ v.co for v in o.data.vertices], [p.vertices[:] for p in o.data.polygons]))
    for f in np.unique(np.linspace(0, F - 1, min(F, 15)).astype(int)):
        sc.frame_set(lo + int(f))
        ev = skin.evaluated_get(bpy.context.evaluated_depsgraph_get()).to_mesh()
        P = np.array([list(skin.matrix_world @ v.co) for v in ev.vertices])
        want = np.concatenate([where(i, f) for i in range(len(obs))])
        off = max(off, float(np.linalg.norm(P - want, axis=1).max()))
        for t in trees:
            for p in P[:: max(1, len(P) // 3000)]:
                h = t.find_nearest(Vector(p), 0.2 * size)
                if h[0] is not None and (Vector(p) - h[0]).dot(h[1]) < 0:
                    deep = max(deep, h[3])
    if made and sc.rigidbody_world:
        sc.frame_set(1)
        for o in [*obs]:
            bpy.data.objects.remove(o)
        bpy.ops.rigidbody.world_remove()
    else:
        for o in obs:
            o.hide_set(True)
            o.hide_render = True
    sc.frame_start, sc.frame_end = lo, hi
    print(f"PACKED {skin.name}: {len(obs)} pieces, {int((~still).sum())} bones that move, {int(still.sum())} pieces never move, {F} frames, {keys} keys; mesh against the simulation {100 * off / size:.3f}%")
    print(f"  deepest through {a.on or 'nothing to stand on'}: {100 * deep / size:.2f}% of the size" + ("  << more substeps or a thicker floor" if deep > 0.02 * size else "") + f"; fastest piece at the end {speed.max():.2f} units a second" + ("  << still moving: more --frames or --settle" if speed.max() > 0.1 * size and not a.settle else ""))
    if int((~still).sum()) > 250:
        print("  << more than about 250 bones do not fit one draw call in many engines: fewer --pieces, or two objects")
    bl.set_frame(lo)
    bl.save(a.out)
    print("SAVED " + a.out)


if __name__ == "__main__":
    main()
