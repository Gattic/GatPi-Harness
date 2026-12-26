"""Simulate cloth, or take any deforming mesh, and turn it into a few bones with weights that a game engine can play.

    blender -b --python cloth_to_bones.py -- scene.blend out.blend --mesh Cape [--bones 16 | --try 6,12,24 [--good 1.0]] [--range 1,60] [--loop 20]
        [--cloth silk|cotton|wool|denim|leather|rubber --pin GROUP|top:0.06 [--on Body,Legs] [--preroll 30]] [--parent Spine]

Without --cloth the mesh is taken as it moves now: a cloth or soft body modifier, an Alembic cache, shape keys, anything that keeps its
vertex count. With --cloth the simulation is set up here, started from the rest pose --preroll frames before the clip and checked.
Then: the mesh is split into parts that move alike, every part gets a bone, and bones and weights are improved in turn until the skinned
mesh follows the simulated one (at most 4 bones a vertex). The error is measured on the result, in per cent of the mesh's size.
--loop N blends the last N frames into what came before the first one. --parent hangs the new bones under a bone of the character's rig, so that they export with it.
"""
import argparse
import math
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
sys.dont_write_bytecode = True  # skills are installed by digest: leave no __pycache__ beside the scripts
import bpy
import numpy as np
from mathutils import Matrix, Vector

import bl

#         kg/m2  tension shear bending damping air  (in Blender's cloth units)
FABRIC = {"silk": (0.12, 8, 5, 1.0, 2, 1.0), "cotton": (0.3, 18, 15, 3, 5, 1.0), "wool": (0.5, 25, 20, 8, 8, 1.2), "denim": (0.8, 45, 40, 20, 20, 1.0), "leather": (1.0, 80, 80, 60, 25, 1.0), "rubber": (1.2, 15, 15, 25, 25, 1.0)}


def shape_of(ob):
    ev = ob.evaluated_get(bpy.context.evaluated_depsgraph_get())
    me = ev.to_mesh()
    c = np.zeros(len(me.vertices) * 3)
    me.vertices.foreach_get("co", c)
    n = len(me.vertices)
    ev.to_mesh_clear()
    W = np.array(ob.matrix_world)
    return c.reshape(n, 3) @ W[:3, :3].T + W[:3, 3]


def dress(ob, kind, pin, bodies, lo, preroll):
    """Cloth modifier with a preset, collision on the bodies. Returns the pinned share."""
    mass, tension, shear, bend, dampen, air = FABRIC[kind]
    if pin.startswith("top:"):
        P = shape_of(ob)
        h = float(pin.split(":")[1]) * np.ptp(P[:, 2])
        g = ob.vertex_groups.get("cloth_pin") or ob.vertex_groups.new(name="cloth_pin")
        w = np.clip((P[:, 2] - (P[:, 2].max() - 2 * h)) / h, 0, 1)
        for i, x in enumerate(w):
            g.add([i], float(x), "REPLACE")
        pin = g.name
    if pin not in ob.vertex_groups:
        sys.exit(f"STOP: no vertex group {pin!r}; there are {[g.name for g in ob.vertex_groups]}. Or --pin top:0.06")
    for m in [m for m in ob.modifiers if m.type == "CLOTH"]:
        ob.modifiers.remove(m)
    m = ob.modifiers.new("Cloth", "CLOTH")
    s, c = m.settings, m.collision_settings
    ob.data.update()
    area = sum(p.area for p in ob.data.polygons) * abs(ob.matrix_world.determinant()) ** (2 / 3)
    s.quality = 8
    s.mass = mass * area / len(ob.data.vertices)
    s.tension_stiffness = s.compression_stiffness = tension
    s.shear_stiffness, s.bending_stiffness = shear, bend
    s.tension_damping = s.compression_damping = s.shear_damping = dampen
    s.bending_damping = 0.5
    s.air_damping = air
    s.vertex_group_mass = pin
    size = np.ptp(shape_of(ob), axis=0).max()
    c.collision_quality = 4
    c.distance_min = 0.006 * size
    c.use_self_collision = False
    for n in bodies:
        b = bpy.data.objects.get(n) or sys.exit(f"STOP: no object {n!r}")
        if not any(x.type == "COLLISION" for x in b.modifiers):
            b.modifiers.new("Collision", "COLLISION")
        b.collision.thickness_outer = 0.006 * size
        b.collision.cloth_friction = 8
    m.point_cache.frame_start, m.point_cache.frame_end = lo - preroll, bpy.context.scene.frame_end + 1
    return m


def play(ob, lo, hi, preroll, arm):
    """World positions of every vertex, frames x vertices x 3. Frames are stepped one by one: a simulation cannot jump."""
    sc = bpy.context.scene
    if preroll and arm and arm.animation_data and arm.animation_data.action:      # from the rest pose into the first frame
        start = {}
        bl.set_frame(lo)
        for pb in arm.pose.bones:
            start[pb.name] = pb.matrix_basis.copy()
        act = arm.animation_data.action
        slot = getattr(arm.animation_data, "action_slot", None)
        arm.animation_data.action = None
        for f in range(lo - preroll, lo):
            u = (f - lo + preroll) / preroll
            u = u * u * (3 - 2 * u)
            for pb in arm.pose.bones:
                M = start[pb.name]
                pb.matrix_basis = Matrix.LocRotScale(M.translation * u, Matrix.Identity(3).to_quaternion().slerp(M.to_quaternion(), u), Vector((1, 1, 1)).lerp(M.to_scale(), u))
            sc.frame_set(f)
            shape_of(ob)
        arm.animation_data.action = act
        if slot is not None:
            arm.animation_data.action_slot = slot
    out = []
    for f in range(lo, hi + 1):
        sc.frame_set(f)
        out.append(shape_of(ob))
    if len({len(x) for x in out}) > 1:
        sys.exit("STOP: the vertex count changes from frame to frame (remesh, fluid): this cannot be skinned")
    return np.array(out)


# ------------------------------------------------------------------ smooth skinning decomposition

def rigid(P, Q, w=None):
    """Best turn and shift from P to Q: R, t with Q = P R^T + t. Batched over frames: Q is F x n x 3."""
    w = np.ones(len(P)) if w is None else w
    s = max(w.sum(), 1e-12)
    p = (w[:, None] * P).sum(0) / s
    q = (w[None, :, None] * Q).sum(1) / s
    H = np.einsum("n,na,fnb->fab", w, P - p, Q - q[:, None])
    U, _, Vt = np.linalg.svd(H)
    D = np.tile(np.eye(3), (len(Q), 1, 1))
    D[:, 2, 2] = np.sign(np.linalg.det(np.einsum("fba,fcb->fac", Vt, U)))
    R = np.einsum("fba,fbc,fdc->fad", Vt, D, U)
    return R, q - np.einsum("fab,b->fa", R, p)


def groups(P, Q, k, link, rng):
    """Vertices split into k parts that move alike: start with one, split the worst, reassign."""
    n = len(P)
    lab = np.zeros(n, int)

    def error(R, t):
        return ((np.einsum("fab,nb->fna", R, P) + t[:, None] - Q) ** 2).sum(2).sum(0)
    T = [rigid(P, Q)]
    while True:
        E = np.stack([error(*x) for x in T], 1)
        for _ in range(4):
            lab = E.argmin(1)
            T = [rigid(P[lab == j], Q[:, lab == j]) if (lab == j).sum() >= 3 else T[j] for j in range(len(T))]
            E = np.stack([error(*x) for x in T], 1)
        if len(T) >= k:
            return E.argmin(1), T
        lab = E.argmin(1)
        e = E[np.arange(n), lab]
        room = k - len(T)
        order = np.argsort([-e[lab == j].sum() for j in range(len(T))])[:max(1, min(room, len(T)))]
        for j in order:
            idx = np.nonzero(lab == j)[0]
            if len(idx) < 8:
                continue
            a = idx[e[idx].argmax()]                                  # the vertex that fits worst, and its neighbourhood, become a part
            d = np.linalg.norm(P[idx] - P[a], axis=1)
            near = idx[np.argsort(d)[:max(4, len(idx) // 4)]]
            T.append(rigid(P[near], Q[:, near]))
        if len(T) < k and all((lab == j).sum() < 8 for j in range(len(T))):
            return lab, T


def weights(P, Q, T, most, smooth, link):
    """Non-negative weights that add up to 1, at most `most` a vertex: projected gradient on the small normal equations."""
    n, k = len(P), len(T)
    A = np.stack([np.einsum("fab,nb->fna", R, P) + t[:, None] for R, t in T], 3)      # F n 3 k
    M = np.einsum("fnai,fnaj->nij", A, A)
    b = np.einsum("fnai,fna->ni", A, Q)
    scale = np.trace(M, axis1=1, axis2=2)[:, None, None] / k
    M = M / scale + 1e-7 * np.eye(k)
    b = b / scale[:, :, 0]

    def solve(M, b, W):
        """Exact minimum on the simplex by active sets, all vertices at once."""
        on = np.ones(b.shape, bool) if W is None else W.copy()
        kk = b.shape[1]
        for _ in range(kk + 2):
            K = np.zeros((len(b), kk + 1, kk + 1))
            K[:, :kk, :kk] = np.where(on[:, :, None] & on[:, None], M, 0)
            i = np.arange(kk)
            K[:, i, i] += ~on
            K[:, :kk, kk] = K[:, kk, :kk] = on
            r = np.concatenate([np.where(on, b, 0), np.ones((len(b), 1))], 1)
            x = np.linalg.solve(K, r[..., None])[:, :kk, 0]
            x = np.where(on, x, 0)
            bad = x < -1e-9
            if not bad.any():
                break
            worst = x.argmin(1)
            hit = bad.any(1)
            on[np.nonzero(hit)[0], worst[hit]] = False
        return np.clip(x, 0, None)
    W = solve(M, b, None)
    for _ in range(smooth):                                           # neighbours agree: no speckled weights
        s = np.zeros_like(W)
        c = np.bincount(link.ravel(), minlength=n)[:, None]
        np.add.at(s, link[:, 0], W[link[:, 1]])
        np.add.at(s, link[:, 1], W[link[:, 0]])
        W = 0.7 * W + 0.3 * s / np.maximum(c, 1)
    if k > most:
        keep = np.zeros_like(W, bool)
        np.put_along_axis(keep, np.argsort(-W, 1)[:, :most], True, 1)
        W = solve(M, b, keep)
    return W / np.maximum(W.sum(1, keepdims=True), 1e-12)


def improve(P, Q, W, T):
    """Each bone in turn: the rigid move that best explains what the others leave over."""
    out = list(T)
    S = sum(W[None, :, j, None] * (np.einsum("fab,nb->fna", R, P) + t[:, None]) for j, (R, t) in enumerate(out))
    for j, (R, t) in enumerate(out):
        w = W[:, j]
        if (w ** 2).sum() < 1e-6:
            continue
        S = S - w[None, :, None] * (np.einsum("fab,nb->fna", R, P) + t[:, None])
        rest = Q - S                                                  # = w * (P R + t)
        w2 = (w * w).sum()
        p = (w[:, None] ** 2 * P).sum(0) / w2
        q = (w[None, :, None] * rest).sum(1) / w2
        H = np.einsum("na,fnb->fab", w[:, None] * (P - p), rest - w[None, :, None] * q[:, None])
        U, _, Vt = np.linalg.svd(H)
        D = np.tile(np.eye(3), (len(Q), 1, 1))
        D[:, 2, 2] = np.sign(np.linalg.det(np.einsum("fba,fcb->fac", Vt, U)))
        R = np.einsum("fba,fbc,fdc->fad", Vt, D, U)
        t = q - np.einsum("fab,b->fa", R, p)
        out[j] = (R, t)
        S = S + w[None, :, None] * (np.einsum("fab,nb->fna", R, P) + t[:, None])
    return out, S


def fit(P, Q, k, link, most=4, rounds=12, seed=0):
    rng = np.random.default_rng(seed)
    idx = np.arange(len(Q))
    if len(Q) > 48:                                                   # weights are learnt on the frames that differ most, bones on all
        idx = np.unique(np.linspace(0, len(Q) - 1, 48).astype(int))
    _, T = groups(P, Q[idx], k, link, rng)
    size = np.ptp(P, axis=0).max()
    last = 1e9
    for r in range(rounds):
        W = weights(P, Q[idx], T, most, 1 if r < rounds - 3 else 0, link)
        T, S = improve(P, Q[idx], W, T)
        e = math.sqrt(((S - Q[idx]) ** 2).sum(2).mean())
        if r > 5 and last - e < 0.002 * last:
            break
        last = e
    if len(idx) < len(Q):
        T = [rigid(P, Q, W[:, j] ** 2 + 1e-9) for j in range(len(T))]
        for _ in range(6):
            T, S = improve(P, Q, W, T)
    err = np.linalg.norm(S - Q, axis=2)
    return W, T, 100 * math.sqrt((err ** 2).mean()) / size, 100 * float(np.percentile(err, 99)) / size, 100 * float(err.max()) / size


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("file")
    ap.add_argument("out")
    ap.add_argument("--mesh", required=True)
    ap.add_argument("--bones", type=int, default=16)
    ap.add_argument("--try", dest="tries")
    ap.add_argument("--good", type=float, default=1.0, help="with --try: stop at the first number of bones whose 99th percentile error is under this")
    ap.add_argument("--influences", type=int, default=4)
    ap.add_argument("--range")
    ap.add_argument("--loop", type=int, default=0)
    ap.add_argument("--cloth", choices=list(FABRIC))
    ap.add_argument("--pin", default="top:0.06")
    ap.add_argument("--on", default="")
    ap.add_argument("--preroll", type=int, default=30)
    ap.add_argument("--armature")
    ap.add_argument("--parent")
    ap.add_argument("--action", default="cloth")
    a = ap.parse_args(bl.script_args())
    bl.open_file(a.file)
    sc = bpy.context.scene
    ob = bpy.data.objects.get(a.mesh) or sys.exit(f"STOP: no mesh {a.mesh!r}")
    arm = next((o for o in sc.objects if o.type == "ARMATURE" and (not a.armature or o.name == a.armature)), None)
    act = arm.animation_data.action if arm and arm.animation_data else None
    lo, hi = map(int, a.range.split(",")) if a.range else (round(act.frame_range[0]), round(act.frame_range[1])) if act else (sc.frame_start, sc.frame_end)
    cyc = hi - lo if a.loop else 0
    # a rest pose for the skin: the mesh without simulation, on the unposed rig
    bl.set_frame(lo)
    pose = arm.data.pose_position if arm else None
    if arm:
        arm.data.pose_position = "REST"
    sims = [m for m in ob.modifiers if m.type in ("CLOTH", "SOFT_BODY", "MESH_SEQUENCE_CACHE", "MESH_CACHE", "NODES")]
    shown = [(m, m.show_viewport) for m in sims]
    for m in sims:
        m.show_viewport = False
    bl.refresh()
    P = shape_of(ob)
    for m, s in shown:
        m.show_viewport = s
    if arm:
        arm.data.pose_position = pose
    if a.cloth:
        dress(ob, a.cloth, a.pin, [x for x in a.on.split(",") if x], lo, a.preroll)
    Q = play(ob, lo, hi, a.preroll if a.cloth else 0, arm)
    if len(Q[0]) != len(P):
        P = Q[0].copy()
        print("  the rest mesh has another vertex count: the first frame is used as rest")
    size = np.ptp(P, axis=0).max()
    link = np.array([e.vertices[:] for e in ob.data.edges]) if len(ob.data.vertices) == len(P) else None
    if link is None:
        dep = ob.evaluated_get(bpy.context.evaluated_depsgraph_get()).to_mesh()
        link = np.array([e.vertices[:] for e in dep.edges])
    # ---- is the simulation itself sane
    L0 = np.linalg.norm(P[link[:, 0]] - P[link[:, 1]], axis=1)
    Lt = np.linalg.norm(Q[:, link[:, 0]] - Q[:, link[:, 1]], axis=2)
    ratio = Lt / np.maximum(L0, 1e-9 * size)
    jump = np.linalg.norm(np.diff(Q, axis=0), axis=2).max() / size if len(Q) > 1 else 0
    print(f"MOVE {ob.name}: {len(P)} vertices, frames {lo}-{hi}; edges stretch to {np.percentile(ratio, 99.5):.2f} times their length, fastest vertex {100 * jump:.0f}% of the size a frame")
    if np.percentile(ratio, 99.5) > 1.35:
        print("  << the cloth is being pulled apart: stiffer fabric, more quality steps, or the pins are torn from each other")
    if jump > 1.0:
        print("  << it explodes: collision objects start inside each other, or the body moves too far in one frame (--preroll)")
    if a.on:
        from mathutils.bvhtree import BVHTree
        deep = 0.0
        for f in np.unique(np.linspace(0, len(Q) - 1, min(len(Q), 12)).astype(int)):
            sc.frame_set(lo + int(f))
            for n in [x for x in a.on.split(",") if x]:
                b = bpy.data.objects[n]
                ev = b.evaluated_get(bpy.context.evaluated_depsgraph_get())
                me = ev.to_mesh()
                t = BVHTree.FromPolygons([b.matrix_world @ v.co for v in me.vertices], [p.vertices[:] for p in me.polygons])
                for v in Q[f]:
                    h = t.find_nearest(Vector(v), 0.1 * size)
                    if h[0] is not None and (Vector(v) - h[0]).dot(h[1]) < 0:
                        deep = max(deep, h[3])
                ev.to_mesh_clear()
        print(f"  deepest into the body {100 * deep / size:.1f}% of its size" + ("  << visible" if deep > 0.02 * size else ""))
    if a.loop:
        N = min(a.loop, cyc)
        # the frames before the first one are not known: the last N lean towards the first frame plus the motion it starts with
        u = np.arange(1, N + 1) / N
        u = u * u * (3 - 2 * u)
        gap = Q[-1] - Q[0]
        carry = gap.mean(0) if np.linalg.norm(gap.mean(0)) > 0.02 * size else np.zeros(3)
        Q[-N:] = Q[-N:] - u[:, None, None] * (gap - carry)[None]
        print(f"  loop: ends met after shifting the last {N} frames by up to {100 * np.linalg.norm(gap - carry, axis=1).max() / size:.1f}% of the size")
    # ---- how many bones
    tries = [int(x) for x in a.tries.split(",")] if a.tries else [a.bones]
    got = None
    for k in tries:
        W, T, rms, p99, top = fit(P, Q, k, link, a.influences)
        print(f"  {len(T):3} bones: error {rms:.2f}% on average, {p99:.2f}% at the 99th percentile, {top:.2f}% at worst")
        if got is None or p99 < got[3]:
            got = (W, T, rms, p99, top)
        if p99 <= a.good:                                             # the fewest bones that are good enough
            break
    W, T, rms, p99, top = got
    used = W.max(0) > 0.02
    W, T = W[:, used] / W[:, used].sum(1, keepdims=True), [t for t, u in zip(T, used) if u]
    # ---- bones, weights, keys
    if a.parent and (arm is None or a.parent not in arm.data.bones):
        sys.exit(f"STOP: no bone {a.parent!r} to hang the cloth on")
    if a.parent:
        rig = arm
    else:
        data = bpy.data.armatures.new(ob.name + "_bones")
        rig = bpy.data.objects.new(ob.name + "_bones", data)
        sc.collection.objects.link(rig)
    bl.activate(rig, "EDIT")
    inv = rig.matrix_world.inverted()
    names = []
    for j in range(len(T)):
        w = W[:, j] ** 2
        c = (w[:, None] * P).sum(0) / w.sum()
        e = rig.data.edit_bones.new(f"{ob.name}.{j:02}")
        e.head, e.tail = inv @ Vector(c), inv @ Vector(c + [0, 0, 0.06 * size])
        e.use_deform = True
        if a.parent:
            e.parent = rig.data.edit_bones[a.parent]
        names.append(e.name)
    bl.activate(rig, "OBJECT")
    new = ob.data.copy() if len(ob.data.vertices) == len(P) else bpy.data.meshes.new_from_object(ob.evaluated_get(bpy.context.evaluated_depsgraph_get()))
    if new.shape_keys:
        tmp = bpy.data.objects.new("tmp", new)
        tmp.shape_key_clear()
        bpy.data.objects.remove(tmp)
    skin = bpy.data.objects.new(ob.name + "_skin", new)
    sc.collection.objects.link(skin)
    skin.parent = rig
    skin.matrix_world = Matrix.Identity(4)
    bl.refresh()
    B = np.array(skin.matrix_world.inverted())
    new.vertices.foreach_set("co", (P @ B[:3, :3].T + B[:3, 3]).ravel())
    skin.vertex_groups.clear()
    for j, n in enumerate(names):
        g = skin.vertex_groups.new(name=n)
        for i in np.nonzero(W[:, j] > 1e-4)[0]:
            g.add([int(i)], float(W[i, j]), "REPLACE")
    skin.modifiers.new("Armature", "ARMATURE").object = rig
    if not a.parent or not (rig.animation_data and rig.animation_data.action):
        rig.animation_data_create()
        bl.assign_action(rig, bpy.data.actions.new(a.action))
    tables = {n: ([], []) for n in names}
    rests = {n: bl.rest_world(rig, n) for n in names}
    for f in range(len(Q)):
        sc.frame_set(lo + f)
        par = (rig.matrix_world @ rig.pose.bones[a.parent].matrix @ rig.data.bones[a.parent].matrix_local.inverted()) if a.parent else rig.matrix_world
        for n, (R, t) in zip(names, T):
            G = Matrix.Translation(t[f].tolist()) @ Matrix(R[f].tolist()).to_4x4() @ rests[n]
            L = (par @ rig.data.bones[n].matrix_local).inverted() @ G
            tables[n][0].append(list(L.translation))
            tables[n][1].append(L.to_quaternion())
    for n, (loc, q) in tables.items():
        for x, y in zip(q, q[1:]):
            if x.dot(y) < 0:
                y.negate()
        pb = rig.pose.bones[n]
        pb.rotation_mode = "QUATERNION"
        bl.write_curves(rig, pb, "location", loc, lo)
        bl.write_curves(rig, pb, "rotation_quaternion", [list(x) for x in q], lo)
    ob.hide_set(True)
    ob.hide_render = True
    for m in [m for m in ob.modifiers if m.type == "CLOTH"]:
        ob.modifiers.remove(m)                                        # it would be simulated again on every playback
    if not (act or a.parent):
        sc.frame_start, sc.frame_end = lo, hi
    # ---- measured on the finished mesh
    worst = 0.0
    for f in range(len(Q)):
        sc.frame_set(lo + f)
        worst = max(worst, float(np.linalg.norm(shape_of(skin) - Q[f], axis=1).max()))
    print(f"CLOTH {skin.name}: {len(names)} bones, up to {int((W > 1e-4).sum(1).max())} a vertex, {'under ' + a.parent if a.parent else 'rig ' + rig.name}; finished mesh differs from the simulation by {100 * worst / size:.2f}% at worst")
    if p99 > 2.5:
        print("  << folds are lost: more bones (--try 16,24,32), or keep them in a normal map")
    bl.set_frame(lo)
    bl.save(a.out)
    print("SAVED " + a.out)


if __name__ == "__main__":
    main()
