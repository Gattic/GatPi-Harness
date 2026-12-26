"""Push a clip away from realism: harder timing, larger poses, anticipation, overshoot. The feet stay where they stood.

    blender -b --python stylise.py -- in.blend out.blend [--action NAME] [--snap 0.6] [--push 1.25] [--overshoot 0.5] [--anticipate 0.5]
        [--loop] [--upper "Arm,Hand,Head"] [--name NAME] [--preset cartoon|anime|snappy|heavy|puppet]

  --snap        0..1.5  more time on the poses, less on the way: the same motion, its speed made more extreme. Length stays the same
  --push        1 = as it is; 1.2 clear, 1.5 broad: every joint turns further from the clip's average pose, the pelvis travels further up and down
  --overshoot   0..1    arms, neck and head shoot past and come back
  --anticipate  0..1    they first go a little the other way
Works on the baked skeleton of a character (deform bones with keys), before the clip is put on control rigs. Legs are solved again so that
feet keep the place they have in the clip. Everything can be looped. What changed, and what broke, is measured.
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

PRESETS = {"cartoon": dict(snap=0.7, push=1.3, overshoot=0.6, anticipate=0.6), "anime": dict(snap=1.1, push=1.15, overshoot=0.1, anticipate=0.3), "snappy": dict(snap=0.6, push=1.1, overshoot=0.3, anticipate=0.3),
           "heavy": dict(snap=0.35, push=1.1, overshoot=0.0, anticipate=0.7), "puppet": dict(snap=0.2, push=1.1, overshoot=0.0, anticipate=0.0)}


# ---- turns as arrays: quaternions w x y z, last axis
def qmul(a, b):
    w, x, y, z = np.moveaxis(a, -1, 0)
    W, X, Y, Z = np.moveaxis(b, -1, 0)
    return np.stack([w * W - x * X - y * Y - z * Z, w * X + x * W + y * Z - z * Y, w * Y - x * Z + y * W + z * X, w * Z + x * Y - y * X + z * W], -1)


def qinv(a):
    return a * (1, -1, -1, -1)


def qlog(q):
    q = np.where(q[..., :1] < 0, -q, q)
    v = np.linalg.norm(q[..., 1:], axis=-1, keepdims=True)
    return q[..., 1:] * np.where(v < 1e-9, 2.0, 2 * np.arctan2(v, q[..., :1]) / np.maximum(v, 1e-12))


def qexp(r):
    a = np.linalg.norm(r, axis=-1, keepdims=True)
    return np.concatenate([np.cos(a / 2), r * np.where(a < 1e-9, 0.5, np.sin(a / 2) / np.maximum(a, 1e-12))], -1)


def qmat(q):
    w, x, y, z = np.moveaxis(q / np.linalg.norm(q, axis=-1, keepdims=True), -1, 0)
    return np.stack([np.stack([1 - 2 * (y * y + z * z), 2 * (x * y - w * z), 2 * (x * z + w * y)], -1), np.stack([2 * (x * y + w * z), 1 - 2 * (x * x + z * z), 2 * (y * z - w * x)], -1),
                     np.stack([2 * (x * z - w * y), 2 * (y * z + w * x), 1 - 2 * (x * x + y * y)], -1)], -2)


def unroll(q):
    q = q.copy()
    for i in range(1, len(q)):
        q[i] *= np.where((q[i] * q[i - 1]).sum(-1, keepdims=True) < 0, -1, 1)
    return q


class Skeleton:
    """Rest matrices and order of the bones, and forward kinematics over all frames at once."""

    def __init__(self, arm):
        self.arm = arm
        self.names = []

        def walk(b):
            self.names.append(b.name)
            for c in b.children:
                walk(c)
        for b in arm.data.bones:
            if not b.parent:
                walk(b)
        self.i = {n: k for k, n in enumerate(self.names)}
        B = arm.data.bones
        self.parent = [self.i[B[n].parent.name] if B[n].parent else -1 for n in self.names]
        self.rest = np.array([np.array(B[n].parent.matrix_local.inverted() @ B[n].matrix_local if B[n].parent else B[n].matrix_local) for n in self.names])

    def world(self, q, loc, sc):
        T = len(q)
        M = np.zeros((T, len(self.names), 4, 4))
        L = np.zeros_like(M)
        L[..., :3, :3] = qmat(q) * sc[..., None, :]
        L[..., :3, 3], L[..., 3, 3] = loc, 1
        for k, p in enumerate(self.parent):
            X = self.rest[k] @ L[:, k]
            M[:, k] = X if p < 0 else M[:, p] @ X
        return M


def second_order(x, dt, f, z, r, loop):
    """A damped spring that chases x (frames x n x 3). r > 1 leaves early and overshoots, r < 0 first goes the other way."""
    k1, k2, k3 = z / (math.pi * f), 1 / (2 * math.pi * f) ** 2, r * z / (2 * math.pi * f)
    lead = (k1 - k3) / dt                                             # it lags by this many frames: read ahead by as much
    n = len(x)
    at = np.arange(n) + lead
    if loop:
        X = np.concatenate([x[:-1]] * 3 + [x[:1]])
        at = np.arange(len(X)) + lead
        X = np.stack([np.interp(np.mod(at, n - 1), np.arange(n), x[:, i, j]) for i in range(x.shape[1]) for j in range(3)], 1).reshape(len(X), -1, 3)
    else:
        X = np.stack([np.interp(at, np.arange(n), x[:, i, j]) for i in range(x.shape[1]) for j in range(3)], 1).reshape(n, -1, 3)
    sub = 8
    y, v, out = X[0].copy(), np.zeros_like(X[0]), [X[0].copy()]
    for i in range(1, len(X)):
        xd = (X[i] - X[i - 1]) / dt
        for s in range(sub):
            h = dt / sub
            xs = X[i - 1] + (X[i] - X[i - 1]) * (s + 1) / sub
            y = y + h * v
            v = v + h * (xs + k3 * xd - y - k1 * v) / k2
        out.append(y.copy())
    out = np.array(out)
    return out[2 * (n - 1):2 * (n - 1) + n] if loop else out


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("file")
    ap.add_argument("out")
    ap.add_argument("--action")
    ap.add_argument("--armature")
    ap.add_argument("--map")
    ap.add_argument("--preset", choices=list(PRESETS))
    for x, d in (("snap", 0.0), ("push", 1.0), ("overshoot", 0.0), ("anticipate", 0.0)):
        ap.add_argument("--" + x, type=float)
    ap.add_argument("--loop", action="store_true")
    ap.add_argument("--name")
    a = ap.parse_args(bl.script_args())
    base = dict(snap=0.0, push=1.0, overshoot=0.0, anticipate=0.0) | PRESETS.get(a.preset, {})
    snap, push, over, anti = (base[k] if getattr(a, k) is None else getattr(a, k) for k in ("snap", "push", "overshoot", "anticipate"))
    bl.open_file(a.file)
    sc = bpy.context.scene
    fps = sc.render.fps / sc.render.fps_base
    arm = bl.armature(a.armature)
    if a.action:
        bl.assign_action(arm, bpy.data.actions.get(a.action) or sys.exit(f"STOP: no action {a.action!r}; there are {[x.name for x in bpy.data.actions]}"))
    act = arm.animation_data and arm.animation_data.action or sys.exit("STOP: no action on the armature")
    if sum(len(pb.constraints) > 0 for pb in arm.pose.bones) > 0.3 * len(arm.pose.bones):
        sys.exit("STOP: this is a control rig. Stylise the baked skeleton (make_game_rig.py) and carry the result back with to_controls.py")
    lo, hi = (round(x) for x in act.frame_range)
    T = hi - lo + 1
    S = Skeleton(arm)
    N = len(S.names)
    q, loc, scl = np.zeros((T, N, 4)), np.zeros((T, N, 3)), np.ones((T, N, 3))
    A = []
    for f in range(T):
        bl.set_frame(lo + f)
        A.append(np.array(arm.matrix_world))
        for k, n in enumerate(S.names):
            pb = arm.pose.bones[n]
            l, r, s = pb.matrix_basis.decompose()
            q[f, k], loc[f, k], scl[f, k] = list(r), list(l), list(s)
    q = unroll(q)
    roles = bonemap.load(arm, a.map)
    roles = bonemap.flat(roles[0] if isinstance(roles, tuple) else roles)
    find = lambda *r: next((S.i[roles[x]] for x in r if x in roles), None)
    pel = find("pelvis", "hips")
    legs = [(find(f"thigh.{s}", f"upleg.{s}"), find(f"shin.{s}", f"calf.{s}"), find(f"foot.{s}")) for s in "LR"]
    height = float(np.ptp(np.array([list(b.head_local) for b in arm.data.bones]), axis=0).max())
    src = S.world(q, loc, scl)
    # ---- 1 timing: where the clip is fast it becomes faster, where it is slow slower
    t = np.arange(T, dtype=float)
    peak0 = peak1 = 0.0
    if snap:
        J = src[:, :, :3, 3] - src[:, pel:pel + 1, :3, 3]
        v = np.sqrt((np.diff(J, axis=0) ** 2).sum(2)).mean(1) + 0.3 * np.linalg.norm(np.diff(src[:, pel, :3, 3], axis=0), axis=1) + 1e-9
        k = np.hanning(7)[1:-1]
        k /= k.sum()
        pad = np.r_[v[-2:], v, v[:2]] if a.loop else np.pad(v, 2, mode="edge")
        v = np.convolve(pad, k, "valid")
        speed = np.clip((v / v.mean()) ** snap, 0.35, 2.8)            # how fast the clock runs over each source frame
        clock = np.r_[0, np.cumsum(1 / speed)]
        clock *= (T - 1) / clock[-1]
        t = np.interp(np.arange(T), clock, np.arange(T))
        i = np.minimum(t.astype(int), T - 2)
        u = (t - i)[:, None, None]

        def smooth(X):                                                # Catmull-Rom between source frames
            at = lambda j: X[np.mod(j, T - 1) if a.loop else np.clip(j, 0, T - 1)]
            p0, p1, p2, p3 = at(i - 1), at(i), at(i + 1), at(i + 2)
            if X.shape[-1] == 4:
                fix = lambda p: np.where((p * p1).sum(-1, keepdims=True) < 0, -p, p)
                p0, p2, p3 = fix(p0), fix(p2), fix(p3)
            return 0.5 * (2 * p1 + (p2 - p0) * u + (2 * p0 - 5 * p1 + 4 * p2 - p3) * u ** 2 + (3 * p1 - p0 - 3 * p2 + p3) * u ** 3)
        if a.loop and np.linalg.norm(loc[-1] - loc[0]) > 0.02 * height:       # a loop that travels: the last frame is not the first
            q = smooth(q)
            loc = np.stack([np.interp(t, np.arange(T), loc[:, x, y]) for x in range(N) for y in range(3)], 1).reshape(T, N, 3)
        else:
            q, loc = smooth(q), smooth(loc)
        q /= np.linalg.norm(q, axis=-1, keepdims=True)
        q = unroll(q)
        scl = scl[np.round(t).astype(int)]
        peak0, peak1 = v.max(), (np.interp(t, np.arange(T - 1) + 0.5, v) * np.gradient(t)).max()
    kept = S.world(q, loc, scl)                                       # the feet will be brought back to this
    # ---- 2 size of the poses, joint by joint round the average of the clip
    low = {x for leg in legs for x in leg if x is not None}
    below = lambda k: k in low or (S.parent[k] >= 0 and below(S.parent[k]))
    upper = [k for k in range(N) if not below(k) and S.parent[k] >= 0 and k != pel]
    main_ = [k for k in upper if S.names[k] in roles.values()]
    mean = q.mean(0)
    for _ in range(4):
        d = qlog(qmul(qinv(np.broadcast_to(mean, q.shape)), q))
        mean = qmul(mean, qexp(d.mean(0)))
    d = qlog(qmul(qinv(np.broadcast_to(mean, q.shape)), q))           # frames x bones x turn away from the average
    if push != 1:
        g = np.ones(N)
        g[main_] = push
        ang = np.linalg.norm(d, axis=-1, keepdims=True)
        want = ang * g[None, :, None]
        top = math.radians(130)
        want = np.where(want > 0.6 * top, 0.6 * top + 0.4 * top * np.tanh((want - 0.6 * top) / (0.4 * top)), want)      # large turns are pushed less: joints have ends
        d = d * np.where(ang > 1e-6, np.maximum(want, np.minimum(ang, want)) / np.maximum(ang, 1e-9), 1)
    # ---- 3 arms, neck and head on springs
    if over or anti:
        arms = [k for k in main_ if any(S.names[k] == b for r, b in roles.items() if r.split(".")[0] in ("upperarm", "upper_arm", "forearm", "lowerarm", "hand", "neck", "head", "clavicle", "shoulder"))] or main_
        r_ = 1.0 + 1.0 * over - 2.2 * anti
        d[:, arms] = second_order(d[:, arms], 1 / fps, 3.2, 0.75 - 0.4 * min(over, 1), r_, a.loop)
    q = qmul(np.broadcast_to(mean, q.shape), qexp(d))
    if push != 1:                                                     # the pelvis moves further, but never further than the legs reach
        z = loc[:, pel] - loc[:, pel].mean(0)
        line = np.outer(np.linspace(-0.5, 0.5, T), loc[-1, pel] - loc[0, pel])
        loc[:, pel] = loc[:, pel].mean(0) + line + (z - line) * (1 + 0.6 * (push - 1))
    # ---- 4 feet back to their places
    M = S.world(q, loc, scl)
    lost = 0.0
    dive = np.zeros(T)
    for th, sh, ft in legs:
        if None in (th, sh, ft):
            continue
        goal = kept[:, ft, :3, 3]
        a_, b_ = (np.linalg.norm(src[0, y, :3, 3] - src[0, x, :3, 3]) for x, y in ((th, sh), (sh, ft)))
        need = np.linalg.norm(goal - M[:, th, :3, 3], axis=1) - 0.9985 * (a_ + b_)
        before = np.linalg.norm(goal - kept[:, th, :3, 3], axis=1) - 0.9985 * (a_ + b_)
        dive = np.maximum(dive, np.maximum(need, 0) * (need > before + 1e-6))
    if dive.max() > 0:                                                # too far from a planted foot: the pelvis gives way, smoothly
        w = np.hanning(9)[1:-1]
        pad = np.r_[dive[-4:-1], dive, dive[1:4]] if a.loop else np.pad(dive, 3, mode="edge")
        soft = np.convolve(np.array([pad[max(0, i - 3):i + 4].max() for i in range(len(pad))]), w / w.sum(), "same")[3:-3]
        up = np.linalg.inv(A[0][:3, :3]) @ [0, 0, 1.0]
        up /= np.linalg.norm(up)
        P0 = M[:, S.parent[pel]] @ S.rest[pel] if S.parent[pel] >= 0 else np.broadcast_to(S.rest[pel], (T, 4, 4))
        loc[:, pel] -= np.einsum("fab,fa->fb", P0[:, :3, :3], np.outer(soft, up))
        M = S.world(q, loc, scl)
    unit = lambda v: v / np.maximum(np.linalg.norm(v, axis=-1, keepdims=True), 1e-12)

    def between(u, v):
        """Quaternion of the smallest turn from u to v."""
        u, v = unit(u), unit(v)
        w = 1 + (u * v).sum(-1, keepdims=True)
        return unit(np.concatenate([w, np.cross(u, v)], -1))

    def rot(k, turn, M):
        """Turn bone k in armature space by `turn` (frames x 4), as a change of its own rotation."""
        R = M[:, k, :3, :3] / np.linalg.norm(M[:, k, :3, :3], axis=1, keepdims=True)
        w = np.array([list(Quaternion(Matrix(r.tolist()).to_quaternion())) for r in R])
        q[:, k] = qmul(q[:, k], qmul(qmul(qinv(w), turn), w))
        return S.world(q, loc, scl)
    for th, sh, ft in legs:
        if None in (th, sh, ft):
            continue
        goal, H = kept[:, ft, :3, 3], M[:, th, :3, 3]
        a_, b_ = np.linalg.norm(M[:, sh, :3, 3] - H, axis=1), np.linalg.norm(M[:, ft, :3, 3] - M[:, sh, :3, 3], axis=1)
        d_ = np.clip(np.linalg.norm(goal - H, axis=1), np.abs(a_ - b_) * 1.001, (a_ + b_) * 0.9999)
        ax = unit(goal - H)
        knee = kept[:, sh, :3, 3] - H
        side = unit(knee - (knee * ax).sum(1, keepdims=True) * ax)     # the knee keeps pointing where it pointed
        c = (a_ ** 2 + d_ ** 2 - b_ ** 2) / (2 * a_ * d_)
        K = H + a_[:, None] * (c[:, None] * ax + np.sqrt(np.maximum(1 - c * c, 0))[:, None] * side)
        M = rot(th, between(M[:, sh, :3, 3] - H, K - H), M)
        M = rot(sh, between(M[:, ft, :3, 3] - M[:, sh, :3, 3], goal - M[:, sh, :3, 3]), M)
        R0, R1 = M[:, ft, :3, :3], kept[:, ft, :3, :3]
        t_ = np.array([list((Matrix(y.tolist()) @ Matrix(x.tolist()).inverted()).to_quaternion()) for x, y in zip(R0, R1)])
        M = rot(ft, t_, M)
        lost = max(lost, float(np.linalg.norm(M[:, ft, :3, 3] - goal, axis=1).max()))
    # ---- write
    new = act.copy()
    new.name = a.name or f"{act.name}_{a.preset or 'styled'}"
    new.use_fake_user = True
    bl.assign_action(arm, new)
    q = unroll(q)
    for k, n in enumerate(S.names):
        pb = arm.pose.bones[n]
        if pb.rotation_mode == "QUATERNION":
            bl.write_curves(arm, pb, "rotation_quaternion", q[:, k].tolist(), lo)
        else:
            e, last = [], None
            for x in q[:, k]:
                last = Quaternion(x).to_euler(pb.rotation_mode, last) if last else Quaternion(x).to_euler(pb.rotation_mode)
                e.append(list(last))
            bl.write_curves(arm, pb, "rotation_euler", e, lo)
        if np.ptp(loc[:, k], axis=0).max() > 1e-6 * height or np.abs(loc[:, k]).max() > 1e-6 * height:
            bl.write_curves(arm, pb, "location", loc[:, k].tolist(), lo)
    # ---- measure
    got = S.world(q, loc, scl)
    rel = lambda M: M[:, :, :3, 3] - M[:, pel:pel + 1, :3, 3]
    use = [S.i[b] for b in roles.values()]
    amp = lambda M: np.linalg.norm(rel(M)[:, use] - rel(M)[:, use].mean(0), axis=2).mean()
    seam = np.abs(got[0, :, :3, :3] - got[-1, :, :3, :3]).max()
    print(f"STYLE {new.name}: snap {snap:g}, push {push:g}, overshoot {over:g}, anticipate {anti:g}; {T} frames as before")
    print(f"  poses {100 * amp(got) / amp(kept) - 100:+.0f}% larger; " + (f"fastest frame {peak1 / peak0:.2f} times as fast; " if snap else "") + f"feet {100 * lost / height:.3f}% off their places, pelvis lowered by up to {100 * dive.max() / height:.1f}%")
    if a.loop:
        print(f"  first against last frame: {math.degrees(2 * math.asin(min(1, seam / 2))):.2f} deg" + ("  << the loop pops" if seam > 0.02 else ""))
    if dive.max() > 0.03 * height:
        print("  << the pelvis had to give way by more than 3%: less --push")
    bl.set_frame(lo)
    bl.save(a.out)
    print("SAVED " + a.out)


if __name__ == "__main__":
    main()
