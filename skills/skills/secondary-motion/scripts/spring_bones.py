"""Hair, tails, ears, skirts, chains: bones that swing after the body, do not go through it, and close a loop. Baked to plain keys.

    blender -b --python spring_bones.py -- char.blend out.blend --chains "Hair*,Tail" [--kind hair] [--loop] [--action NAME]
        [--swing 1.6] [--damp 0.25] [--weight 1.0] [--air 0.4] [--limit 70] [--collide auto|none|Head,Spine...] [--margin 0.01] [--floor 0] [--web [--closed]] [--wind 0,3,0]

--chains names the first bone of each chain (patterns allowed); everything below it belongs to the chain. Kinds are starting values:
  hair long hair   ponytail tied hair   ear stiff ear   tail held by muscle   skirt panels (--web)   cape (--web)   chain loose links
  antenna whip     jiggle belly, pouch (one bone)
What the numbers mean: swing = how many times a second the root would swing back to its pose (higher is stiffer), damp = 1 stops without
overshoot, 0.1 swings on and on, weight = share of gravity that is not already in the pose, air = how much still air holds it back.
The result is keys on the same bones, on top of the clip that is there. Everything is simulated at 240 steps a second or more and measured.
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
from mathutils import Matrix, Vector

import bl

#          swing  damp  weight air  limit  softer towards the tip
KINDS = {"hair": (1.5, 0.35, 0.8, 0.5, 80, 0.55), "ponytail": (1.3, 0.22, 1.0, 0.35, 100, 0.6), "ear": (3.2, 0.3, 0.3, 0.2, 45, 0.8), "tail": (1.6, 0.4, 0.4, 0.2, 60, 0.7), "skirt": (1.8, 0.5, 0.8, 0.6, 65, 0.7),
         "cape": (0.9, 0.4, 1.0, 0.8, 90, 0.6), "chain": (0.35, 0.12, 1.0, 0.05, 150, 1.0), "antenna": (4.5, 0.08, 0.1, 0.1, 40, 0.9), "jiggle": (3.5, 0.18, 0.5, 0.0, 25, 1.0)}


def chain_from(arm, root):
    """Bone names from root down; at a fork the longest line goes on, the others are returned as roots of their own."""
    def depth(b):
        return 1 + max((depth(c) for c in b.children), default=0)
    out, forks, b = [], [], arm.data.bones[root]
    while b:
        out.append(b.name)
        kids = sorted(b.children, key=depth, reverse=True)
        forks += [k.name for k in kids[1:]]
        b = kids[0] if kids else None
    return out, forks


def body_capsules(arm, names, skip):
    """[(bone, a, b, radius)] in the bone's own rest space, measured from the skin each bone carries."""
    cloud = {}
    for me in bl.skinned_meshes(arm):
        groups = {g.index: g.name for g in me.vertex_groups}
        W = arm.matrix_world.inverted() @ me.matrix_world
        for v in me.data.vertices:
            if v.groups:
                g = max(v.groups, key=lambda g: g.weight)
                n = groups.get(g.group)
                if n in arm.data.bones and n not in skip and g.weight > 0.4:
                    cloud.setdefault(n, []).append(W @ v.co)
    out = []
    for n, P in cloud.items():
        if (names and n not in names) or len(P) < 12:
            continue
        inv = arm.data.bones[n].matrix_local.inverted()
        Q = np.array([list(inv @ p) for p in P])
        # own axis: the longest direction of the skin, not of the bone (heads and hands point anywhere)
        c = Q.mean(0)
        ax = np.linalg.svd(Q - c, full_matrices=False)[2][0]
        t = (Q - c) @ ax
        r = np.percentile(np.linalg.norm(Q - c - t[:, None] * ax, axis=1), 70)
        lo, hi = np.percentile(t, 3) + r, np.percentile(t, 97) - r
        lo, hi = (lo, hi) if lo < hi else ((lo + hi) / 2,) * 2
        out.append((n, c + lo * ax, c + hi * ax, float(r)))
    return out


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("file")
    ap.add_argument("out")
    ap.add_argument("--chains", required=True)
    ap.add_argument("--kind", default="hair", choices=list(KINDS))
    for x in ("swing", "damp", "weight", "air", "limit"):
        ap.add_argument("--" + x, type=float)
    ap.add_argument("--armature")
    ap.add_argument("--action")
    ap.add_argument("--range", help="first,last frame (default: the action's)")
    ap.add_argument("--loop", action="store_true")
    ap.add_argument("--collide", default="auto")
    ap.add_argument("--margin", type=float, default=0.0, help="thickness kept between chain and body, as a share of the figure (0.005 to 0.015 for cloth)")
    ap.add_argument("--floor", type=float)
    ap.add_argument("--web", action="store_true", help="neighbouring chains keep their distance: skirts, capes")
    ap.add_argument("--closed", action="store_true", help="with --web: the last chain is the neighbour of the first (skirt all round)")
    ap.add_argument("--wind", help="metres per second x,y,z")
    a = ap.parse_args(bl.script_args())
    swing, damp, weight, air, limit, soft = KINDS[a.kind]
    swing, damp, weight, air, limit = (x if y is None else y for x, y in zip((swing, damp, weight, air, limit), (a.swing, a.damp, a.weight, a.air, a.limit)))
    bl.open_file(a.file)
    sc = bpy.context.scene
    fps = sc.render.fps / sc.render.fps_base
    arm = bl.armature(a.armature)
    if a.action:
        bl.assign_action(arm, bpy.data.actions.get(a.action) or sys.exit(f"STOP: no action {a.action!r}; there are {[x.name for x in bpy.data.actions]}"))
    act = arm.animation_data.action if arm.animation_data else None
    if a.range:
        lo, hi = map(int, a.range.split(","))
    elif act:
        lo, hi = (round(x) for x in act.frame_range)
    else:
        lo, hi = sc.frame_start, sc.frame_end
    if act is None:
        act = bpy.data.actions.new("swing")
        bl.assign_action(arm, act)
    names = [b.name for b in arm.data.bones]
    pats = [p.strip() for p in a.chains.split(",")]
    first = [n for p in pats for n in names if fnmatch.fnmatchcase(n, p)]
    if not first:
        sys.exit(f"STOP: no bone matches {a.chains!r}. Bones: {', '.join(names)[:600]}")
    first = [n for n in dict.fromkeys(first) if not any(p.name in first for p in arm.data.bones[n].parent_recursive)]
    chains, todo = [], list(first)
    while todo:
        c, more = chain_from(arm, todo.pop(0))
        chains.append(c)
        todo += more
    mine = {n for c in chains for n in c}
    size = max(np.ptp(np.array([list(arm.matrix_world @ p) for b in arm.data.bones for p in (b.head_local, b.tail_local)]), axis=0).max(), 1e-6)
    metre = size / 1.7 if size > 5 or size < 0.4 else 1.0             # a figure 170 units high still falls like a person
    caps = [] if a.collide == "none" else body_capsules(arm, None if a.collide == "auto" else set(a.collide.split(",")), mine)

    # ---- the animation as it is, every frame. A bone's tip is the joint of the next one, whatever its tail points at
    N = hi - lo + 1
    K, depth = len(chains), max(map(len, chains))
    there = np.zeros((K, depth), bool)
    head_, tip_, rot_ = np.zeros((N, K, depth, 3)), np.zeros((N, K, depth, 3)), np.zeros((N, K, depth, 3, 3))
    capA, capB = np.zeros((N, len(caps), 3)), np.zeros((N, len(caps), 3))
    base = np.zeros((N, K, 3, 3))
    scale = np.linalg.norm(np.array(arm.matrix_world)[:3, 0])
    calm = np.tile(np.eye(3), (K, depth, 1, 1))
    for f in range(N):
        bl.set_frame(lo + f)
        A = arm.matrix_world.copy()
        W = {n: np.array(A @ arm.pose.bones[n].matrix) for n in {*mine, *(k[0] for k in caps)}}
        for k, c in enumerate(chains):
            p = arm.data.bones[c[0]].parent
            base[f, k] = np.array(A @ arm.pose.bones[p.name].matrix)[:3, :3] / scale if p else np.eye(3)
            for i, n in enumerate(c):
                M = W[n]
                there[k, i] = True
                head_[f, k, i], rot_[f, k, i] = M[:3, 3], M[:3, :3] / np.linalg.norm(M[:3, :3], axis=0)
                tip_[f, k, i] = W[c[i + 1]][:3, 3] if i + 1 < len(c) else M[:3, 3] + M[:3, 1] * arm.data.bones[n].length
                if np.linalg.norm(tip_[f, k, i] - head_[f, k, i]) < 1e-6 * size:
                    tip_[f, k, i] = M[:3, 3] + M[:3, 1] * arm.data.bones[n].length
        for j, (n, p, q, r) in enumerate(caps):
            capA[f, j], capB[f, j] = (W[n] @ [*p, 1])[:3], (W[n] @ [*q, 1])[:3]
    for k, c in enumerate(chains):
        for i, n in enumerate(c):
            R = np.array(bl.rest_world(arm, n))[:3, :3]
            calm[k, i] = np.linalg.inv(R / np.linalg.norm(R, axis=0))
    capR = np.array([c[3] for c in caps]) * scale
    period = N - 1
    if a.loop and (odd := np.abs(base[0] - base[-1]).max()) > 0.02:
        print(f"  << the clip itself does not loop: the bones under the chains differ by {odd:.2f} between first and last frame")
    travel = head_[-1, 0, 0] - head_[0, 0, 0]
    travel = np.zeros(3) if np.linalg.norm(travel) < 0.02 * size or not a.loop else travel
    laps = 5 if a.loop else 1

    def between(T, x, turn=False):
        """Table at a fractional frame; over laps of a loop that may travel."""
        lap = 0
        if a.loop:
            lap, x = divmod(x, period)
        x = min(max(x, 0), N - 1)
        i = min(int(x), max(N - 2, 0))
        y = (1 - (x - i)) * T[i] + (x - i) * T[min(i + 1, N - 1)]
        return y if turn else y + lap * travel

    level = np.arange(depth)
    size_of = np.array([len(c) for c in chains])
    om = 2 * math.pi * swing * soft ** (level[None] / np.maximum(size_of[:, None] - 1, 1))
    # a lock that stands up or sticks out in the pose is stiff enough to do so: otherwise it would fall over in the first second
    stood = 0
    for k, c in enumerate(chains):
        B = [arm.matrix_world @ arm.data.bones[n].head_local for n in c] + [arm.matrix_world @ arm.data.bones[c[-1]].tail_local]
        for i in range(len(c)):
            d = B[i + 1] - B[i]
            need = 2.0 * 9.81 * metre * weight * ((1 + d.normalized().z) / 2) ** 2 * sum((b - B[i]).length for b in B[i + 1:]) / max(d.length, 1e-9) ** 2
            if need > om[k, i] ** 2:
                om[k, i], stood = min(math.sqrt(need), 2 * math.pi * 12), stood + 1
    sub = max(int(math.ceil(240 / fps)), 4, int(math.ceil(om.max() * 6.5 / fps)))
    dt = 1 / (fps * sub)
    down = np.array([0, 0, -9.81 * metre]) * weight
    # the pose at rest is in balance, as the artist made it: what the bones there hold up across their length (a lock that sticks out,
    # with all that hangs from it) is a load they carry; along their length they pull like a rope. Everything else is felt
    load = np.zeros((K, depth, 3))
    for k, c in enumerate(chains):
        S = np.zeros(3)
        for i in range(len(c))[::-1]:
            b0 = arm.data.bones[c[i]]
            end = arm.data.bones[c[i + 1]].head_local if i + 1 < len(c) else b0.tail_local
            d = np.array((arm.matrix_world @ end - arm.matrix_world @ b0.head_local).normalized())
            S = S + down
            load[k, i] = S - (S @ d) * d
            S = S - load[k, i]
    carried = np.einsum("fkiab,kibc,kic->fkia", rot_, calm, load)
    wind = np.array([float(x) for x in a.wind.split(",")]) * metre if a.wind else np.zeros(3)
    drag = air * 6.0 * (0.3 + 0.7 * (level[None] + 1) / size_of[:, None])
    cosl, sinl = math.cos(math.radians(limit)), math.sin(math.radians(limit))

    def off_axis(P, A, B):
        """Vector from the nearest point of every capsule's axis: points x capsules x 3."""
        d = B - A
        t = np.clip(((P[:, None] - A) * d).sum(-1) / np.maximum((d * d).sum(-1), 1e-12), 0, 1)
        return P[:, None] - A - t[..., None] * d
    # hair on a head lies inside the head's capsule: what is that deep in the rest pose may stay that deep, legs through a skirt may not
    allowed = np.ones((K, depth, len(caps)))
    if caps:
        at_rest = [np.array(bl.rest_world(arm, n)) for n, *_ in caps]
        rA, rB = (np.array([(M @ [*c[j], 1])[:3] for M, c in zip(at_rest, caps)]) for j in (1, 2))
        for k, c in enumerate(chains):
            for i, n in enumerate(c):
                end = arm.data.bones[c[i + 1]].head_local if i + 1 < len(c) else arm.data.bones[n].tail_local
                allowed[k, i] = np.minimum(1, 0.98 * np.linalg.norm(off_axis(np.array(arm.matrix_world @ end)[None], rA, rB), axis=2)[0] / capR)
    limit_r = allowed * (capR + a.margin * size)
    # only bodies that a chain can reach
    X, V = tip_[0].copy(), np.zeros((K, depth, 3))
    web = []
    if a.web and K > 1:
        order, heads = list(range(K)), head_[0, :, 0]
        mid = heads.mean(0)
        if a.closed:                                                  # round the body: by angle
            order.sort(key=lambda i: math.atan2(*(heads[i] - mid)[[1, 0]]))
        else:
            ax = np.linalg.svd(heads - mid, full_matrices=False)[2][0]
            order.sort(key=lambda i: (heads[i] - mid) @ ax)
        for i, j in zip(order, order[1:] + ([order[0]] if a.closed else [])):
            n = min(size_of[i], size_of[j])
            web.append((i, j, n, np.linalg.norm(X[i, :n] - X[j, :n], axis=1)))
    total, warm = (N - 1) * laps * sub, 0 if a.loop else int(1.5 / dt)          # one-shot clips hang for a moment before the first frame
    rec, root0 = {}, None
    unit = lambda v: v / np.maximum(np.linalg.norm(v, axis=-1, keepdims=True), 1e-12)

    def swing_to(w, d):
        """The smallest turn from direction w to direction d."""
        c, cc = np.cross(w, d), (w * d).sum(1)
        Q = np.zeros((K, 3, 3))
        Q[:, 0, 1], Q[:, 0, 2], Q[:, 1, 2] = -c[:, 2], c[:, 1], -c[:, 0]
        Q -= np.transpose(Q, (0, 2, 1))
        return np.eye(3) + Q + Q @ Q / np.maximum(1 + cc, 1e-6)[:, None, None]
    for s in range(-warm, total + 1):
        x = max(s, 0) / sub
        h, t = between(head_, x), between(tip_, x)
        G = between(carried, x, True)
        cA, cB = (between(capA, x), between(capB, x)) if caps else (None, None)
        # 1 forces: every bone pulls its tip towards where the bent chain above it points, and pushes back on the joint it hangs from.
        #   Without that reaction energy comes from nowhere and long chains start to whip by themselves
        turn = np.tile(np.eye(3), (K, 1, 1))
        root = h[:, 0]
        vroot = (root - root0) / dt if root0 is not None else np.zeros((K, 3))
        F, W3, Ls = np.zeros((K, depth, 3)), np.zeros((K, depth, 3)), np.ones((K, depth, 1))
        for i in range(depth):
            on = there[:, i, None]
            hd, hv = (X[:, i - 1], V[:, i - 1]) if i else (root, vroot)
            want = np.einsum("kab,kb->ka", turn, t[:, i] - h[:, i])
            L = np.maximum(np.linalg.norm(want, axis=1), 1e-9)[:, None]
            w = want / L
            W3[:, i], Ls[:, i] = w, L
            o = om[:, i, None]
            d = unit(X[:, i] - hd)
            f = o * o * (hd + want - X[:, i])
            f = f - (f * d).sum(1, keepdims=True) * d                 # bends, does not stretch
            rv = V[:, i] - hv
            f = (f - 2 * damp * o * (rv - (rv * d).sum(1, keepdims=True) * d)) * on
            F[:, i] += f
            if i:
                F[:, i - 1] -= f * 0.5
            F[:, i] += down - np.einsum("kab,kb->ka", turn, G[:, i]) - drag[:, i, None] * (V[:, i] - wind)
            turn = np.where(there[:, i, None, None], swing_to(w, d) @ turn, turn)
        old = X.copy()
        X = X + (V + F * dt) * dt
        # 2 lengths: all joints of a chain at once (three rounds of an exact solve), the root does not give way
        for _ in range(3):
            up = np.concatenate([root[:, None], X[:, :-1]], 1)
            d = X - up
            ln = np.maximum(np.linalg.norm(d, axis=2), 1e-12)
            d = np.where(there[..., None], d / ln[..., None], 0)
            c = np.where(there, ln - Ls[..., 0], 0)
            JJ = np.zeros((K, depth, depth))
            JJ[:, level, level] = np.where(level > 0, 2.0, 1.0)
            if depth > 1:
                JJ[:, level[:-1], level[1:]] = JJ[:, level[1:], level[:-1]] = -(d[:, :-1] * d[:, 1:]).sum(2)
            lam = np.linalg.solve(JJ, c[..., None])
            X = X - lam * d
            X[:, :-1] += lam[:, 1:] * d[:, 1:]
        # 3 joint limits, bodies, floor: from root to tip, lengths kept
        for it in range(3 if caps and web else 2 if caps or a.floor is not None else 1):
            for i, j, n, _ in web if caps else ():                    # the cloth between two chains must not let a knee through either
                for u in (0.25, 0.5, 0.75):
                    e = off_axis((1 - u) * X[i, :n] + u * X[j, :n], cA, cB)
                    dist = np.linalg.norm(e, axis=2)
                    deep = np.minimum(limit_r[i, :n], limit_r[j, :n]) - dist
                    c = deep.argmax(1)
                    r_ = np.arange(n)
                    push = e[r_, c] / np.maximum(dist[r_, c], 1e-12)[:, None] * np.maximum(deep[r_, c], 0)[:, None]
                    X[i, :n] += push
                    X[j, :n] += push
            hd = root
            for i in range(depth):
                on = there[:, i, None]
                d = unit(X[:, i] - hd)
                ca = (d * W3[:, i]).sum(1)
                if (over := (ca < cosl) & there[:, i]).any():
                    d = np.where(over[:, None], cosl * W3[:, i] + sinl * unit(d - ca[:, None] * W3[:, i]), d)
                X[:, i] = np.where(on, hd + d * Ls[:, i], hd)
                for _ in range(3 if caps else 0):
                    e = off_axis(X[:, i], cA, cB)
                    dist = np.linalg.norm(e, axis=2)
                    deep = limit_r[:, i] - dist
                    j = deep.argmax(1)
                    k = np.nonzero((deep[np.arange(K), j] > 0) & there[:, i])[0]
                    if not len(k):
                        break
                    X[k, i] += e[k, j[k]] / np.maximum(dist[k, j[k]], 1e-12)[:, None] * deep[k, j[k]][:, None]
                    X[k, i] = hd[k] + unit(X[k, i] - hd[k]) * Ls[k, i]
                if a.floor is not None:
                    low = (X[:, i, 2] < a.floor) & there[:, i]
                    X[low, i, 2] = a.floor
                    X[low, i] = hd[low] + unit(X[low, i] - hd[low]) * Ls[low, i]
                hd = X[:, i]
        V = (X - old) / dt
        sp = np.linalg.norm(V - vroot[:, None], axis=2, keepdims=True)
        V = np.where(sp > 40 * metre, vroot[:, None] + (V - vroot[:, None]) * 40 * metre / np.maximum(sp, 1e-9), V)
        root0 = root
        for i, j, n, rest in web:
            d = X[j, :n] - X[i, :n]
            ln = np.linalg.norm(d, axis=1)
            fix = (np.where(ln > rest * 1.12, ln - rest * 1.12, np.where(ln < rest * 0.6, ln - rest * 0.6, 0)) / np.maximum(ln, 1e-12) * 0.35)[:, None] * d
            X[i, :n] += fix
            X[j, :n] -= fix
            V[i, :n] += fix / dt * 0.3
            V[j, :n] -= fix / dt * 0.3
        if s >= 0 and s % sub == 0:
            rec[s // sub] = X.copy()
    if a.loop:
        last = (laps - 1) * period
        drift = rec[last + period] - rec[last] - travel
        seam = float(np.linalg.norm(drift, axis=2)[there].max())
        kept = np.array([rec[last + f] - (laps - 1) * travel - drift * f / period for f in range(N)])      # what is left of the seam is spread over the loop
    else:
        seam, kept = None, np.array([rec[f] for f in range(N)])

    # ---- back onto the bones: the smallest turn that points each bone at its simulated tip
    lag, most = 0.0, {}
    keys = {n: [] for n in mine}
    for f in range(N):
        bl.set_frame(lo + f)
        inv = arm.matrix_world.inverted()
        done = {}
        for k, c in enumerate(chains):
            for i, n in enumerate(c):
                pb = arm.pose.bones[n]
                par = pb.parent
                Pm = done.get(par.name) if par else Matrix.Identity(4)
                if Pm is None:
                    Pm = arm.pose.bones[par.name].matrix.copy()
                rest = (par.bone.matrix_local.inverted() @ pb.bone.matrix_local) if par else pb.bone.matrix_local
                now = Pm @ rest @ pb.matrix_basis
                own = pb.matrix.inverted() @ inv @ Vector(tip_[f, k, i])                  # the tip in the bone's own space
                cur, aim = (now @ own) - now.translation, inv @ Vector(kept[f, k, i]) - now.translation
                q = cur.normalized().rotation_difference(aim.normalized())
                turnd = math.degrees(2 * math.acos(min(1, abs(q.w))))
                most[n] = max(most.get(n, 0), turnd)
                done[n] = Matrix.Translation(now.translation) @ q.to_matrix().to_4x4() @ Matrix.Translation(-now.translation) @ now
                keys[n].append((Pm @ rest).inverted() @ done[n])
    for n, Ms in keys.items():
        pb = arm.pose.bones[n]
        if pb.rotation_mode == "QUATERNION":
            q = [M.to_quaternion() for M in Ms]
            for x, y in zip(q, q[1:]):
                if x.dot(y) < 0:
                    y.negate()
            bl.write_curves(arm, pb, "rotation_quaternion", [list(x) for x in q], lo)
        else:
            e, last_ = [], None
            for M in Ms:
                last_ = M.to_euler(pb.rotation_mode, last_) if last_ else M.to_euler(pb.rotation_mode)
                e.append(list(last_))
            bl.write_curves(arm, pb, "rotation_euler", e, lo)
    # ---- measured on the finished rig
    P = np.zeros((N, K, depth, 3))
    deepest, worst, jerk = 0.0, "", 0.0
    for f in range(N):
        bl.set_frame(lo + f)
        for k, c in enumerate(chains):
            for i, n in enumerate(c):
                nxt = arm.pose.bones[c[i + 1]].head if i + 1 < len(c) else arm.pose.bones[n].tail
                P[f, k, i] = arm.matrix_world @ nxt
            P[f, k, len(c):] = P[f, k, len(c) - 1]
        if caps:
            for i in range(depth):
                e = (limit_r[:, i] - np.linalg.norm(off_axis(P[f, :, i], capA[f], capB[f]), axis=2)) * there[:, i, None]
                if e.max() > deepest:
                    k, j = np.unravel_index(e.argmax(), e.shape)
                    deepest, worst = float(e.max()), f"{chains[k][i]} in {caps[j][0]} at frame {lo + f}"
    off = float(np.linalg.norm(P - kept, axis=3)[:, there].max())
    if N > 4:
        jerk = float((np.linalg.norm(np.diff(P, 2, axis=0), axis=3) * fps * fps / (9.81 * metre))[:, there].max())
    bl.set_frame(lo)
    print(f"SWING {act.name}: {K} chains, {len(mine)} bones, frames {lo}-{hi}, {sub} steps a frame; {len(caps)} body parts to collide with")
    lag = max(most.values())
    print(f"  swings up to {lag:.0f} deg away from the pose ({max(most, key=most.get)}; half of the bones stay under {np.median(list(most.values())):.0f}), hardest pull {jerk:.1f} g; bones meet the simulation to {100 * off / size:.3f}% of the figure")
    if stood:
        print(f"  {stood} bones stand up or stick out in the pose and were made stiff enough to carry themselves")
    if caps:
        print(f"  goes into the body by at most {100 * deepest / size:.2f}% of the figure" + (f"  << {worst}: raise --swing or name fewer bodies" if deepest > 0.006 * size else ""))
    if seam is not None:
        print(f"  loop: the {laps}th lap meets itself to {100 * seam / size:.2f}% of the figure" + (", spread over the loop" if seam < 0.02 * size else "  << it never settles: more --damp or more --swing"))
        end = float(np.linalg.norm(P[0] + travel - P[-1], axis=2)[there].max())
        print(f"  first and last frame now differ by {100 * end / size:.3f}%")
    if lag > 0.97 * limit:
        print("  << it hits the joint limit: more --swing, less --weight, or a larger --limit")
    bl.save(a.out)
    print("SAVED " + a.out)


if __name__ == "__main__":
    main()
