"""Put motion from one humanoid skeleton onto another: any names, bone rolls, rest poses, proportions, joint counts.

    blender -b --python retarget.py -- --target char.(blend|glb|fbx) --source clip.glb [more clips ...] --out result.blend
        [--glb result.glb] [--loop] [--fps 30] [--source-map a.json] [--target-map b.json] [--reference FRAME]
        [--arms-out DEG] [--hands] [--no-feet] [--align direction|delta] [--scale N] [--action NAME] [--report r.json]

How it works, in the order the problems occur:
  1  pose the target like the SOURCE's rest: each limb and finger bone is turned to point where the source's points, knees and
     bent elbows face the same way, hands are matched by palm and fingers. Spine, head, clavicles and feet keep their own rest, because there a difference is anatomy
  2  every bone then receives the source bone's world-space turn away from its rest. Names, rolls and parents do not matter
  3  spines and necks of different joint counts are matched by position along the chain, not by index
  4  the pelvis path is scaled by leg length and measured at the hip joints, so stride and crouch keep their proportions
  5  feet: contacts are read from the source, each stance gets one fixed spot on the target's own sole, knees are re-solved, the
     offset is carried smoothly through the swing, and the pelvis sinks only when a leg cannot reach
  6  twist joints get their share of the hand's roll; every other unmatched bone keeps its rest pose
Then the result is re-read from Blender and compared with what was intended. Clips become one action each.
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
import feet
from feet import spans

I3 = np.eye(3)
FINGERS = ("thumb", "index", "middle", "ring", "pinky")


# ---------------------------------------------------------------- small linear algebra on stacks of matrices

def unit(v, fallback=None):
    n = np.linalg.norm(v, axis=-1, keepdims=True)
    return np.where(n > 1e-9, v / np.maximum(n, 1e-9), fallback if fallback is not None else 0.0)


def rot_only(M):
    """Rotation part with the scale divided out: imported armatures often sit under a 0.01 object."""
    R = np.asarray(M)[..., :3, :3]
    return R / np.linalg.norm(R, axis=-2, keepdims=True)


def turn(axis, ang):
    """Rotation matrices about unit axes (..., 3) by angles (...)."""
    axis, ang = np.asarray(axis, float), np.asarray(ang, float)
    x, y, z = axis[..., 0], axis[..., 1], axis[..., 2]
    o = np.zeros_like(x)
    K = np.stack([np.stack([o, -z, y], -1), np.stack([z, o, -x], -1), np.stack([-y, x, o], -1)], -2)
    s, c = np.sin(ang)[..., None, None], np.cos(ang)[..., None, None]
    return I3 + s * K + (1 - c) * (K @ K)


def shortest(a, b):
    """Smallest rotation taking direction a to direction b (stacks allowed)."""
    a, b = unit(a), unit(b)
    axis = np.cross(a, b)
    ang = np.arctan2(np.linalg.norm(axis, axis=-1), np.sum(a * b, -1))
    return turn(unit(axis, np.array([0.0, 0.0, 1.0])), ang)


def frame(y, z):
    """Orthonormal frame with exact y and z as close as it can be. Columns x, y, z."""
    y = unit(y)
    x = unit(np.cross(y, z))
    return np.stack([x, y, np.cross(x, y)], -1)


def to_quat(R):
    """Continuous (w, x, y, z) along the first axis."""
    q = np.array([list(Matrix(r.tolist()).to_quaternion()) for r in R.reshape(-1, 3, 3)]).reshape(*R.shape[:-2], 4)
    for t in range(1, len(q)):
        flip = np.sum(q[t] * q[t - 1], -1) < 0
        q[t] = np.where(np.asarray(flip)[..., None], -q[t], q[t])
    return q


def from_quat(q):
    w, x, y, z = np.moveaxis(unit(q), -1, 0)
    return np.stack([np.stack([1 - 2 * (y * y + z * z), 2 * (x * y - w * z), 2 * (x * z + w * y)], -1),
                     np.stack([2 * (x * y + w * z), 1 - 2 * (x * x + z * z), 2 * (y * z - w * x)], -1),
                     np.stack([2 * (x * z - w * y), 2 * (y * z + w * x), 1 - 2 * (x * x + y * y)], -1)], -2)


def between(A, B, u):
    """Slerp from stacks A to B by u."""
    return A @ from_quat(np.stack([_slerp(I3, (a.T @ b), u) for a, b in zip(A, B)]))


def _slerp(_, R, u):
    return np.array(Quaternion().slerp(Matrix(R.tolist()).to_quaternion(), float(u)))


def smooth01(x):
    x = np.clip(x, 0, 1)
    return x * x * (3 - 2 * x)


# ---------------------------------------------------------------- reading a skeleton

class Body:
    """A skeleton in a common description: rest per role, with left/back/up as x/y/z whatever way it was built or faces."""

    def __init__(self, arm, m, reference=None):
        self.m, self.map = m, bonemap.flat(m)
        for r in ("hips", "head", "thigh.L", "thigh.R", "shin.L", "shin.R", "foot.L", "foot.R", "upper_arm.L", "upper_arm.R",
                  "forearm.L", "forearm.R", "hand.L", "hand.R"):
            if r not in self.map:
                sys.exit(f"STOP: {arm.name} has no bone for {r}. Write the map with bonemap.py --out map.json, complete it by hand, pass it in.")
        if reference is None:
            self.rest = {r: np.array(bl.rest_world(arm, b)) for r, b in self.map.items()}
        else:
            bl.set_frame(reference)
            self.rest = {r: np.array(bl.world(arm, b)) for r, b in self.map.items()}
        P = {r: M[:3, 3] for r, M in self.rest.items()}
        spine = P["head"] - P["hips"]
        if spine[2] < 0.7 * np.linalg.norm(spine):
            sys.exit(f"STOP: {arm.name} does not stand upright along +Z in its rest pose. Apply the import rotation, or name a standing frame with --reference.")
        left = P["thigh.L"] - P["thigh.R"]
        left[2] = 0
        left = unit(left)
        self.C = np.stack([left, np.cross([0, 0, 1.0], left), [0, 0, 1.0]], -1)
        self.P = P
        self.R = {r: rot_only(M) for r, M in self.rest.items()}
        seg = lambda a, b: np.linalg.norm(P[b] - P[a])
        self.leg = np.mean([seg(f"thigh.{s}", f"shin.{s}") + seg(f"shin.{s}", f"foot.{s}") for s in "LR"])
        self.pts, self.height = feet.sole(arm, m)
        self.floor = min(p[2] for _, p in self.pts.values())
        self.sole_is_real = any(me.vertex_groups.get(m["foot.L"]) for me in bl.skinned_meshes(arm))
        fwd = np.array(self.pts["ball", "L"][1]) - np.array(self.pts["heel", "L"][1])
        if (self.C.T @ fwd)[1] > 0:
            sys.exit(f"STOP: {arm.name}: the feet point away from where left and right say the body faces. Left and right are swapped in the map.")

    def direction(self, r):
        """Where the bone of a role points at rest, in the common frame. None when nothing defines it."""
        kind, _, rest = r.partition(".")
        nxt = {"upper_arm": "forearm", "forearm": "hand", "thigh": "shin", "shin": "foot"}.get(kind)
        if nxt:
            nxt = f"{nxt}.{rest}"
        elif kind in FINGERS:
            i, s = rest.split(".")
            nxt = f"{kind}.{int(i) + 1}.{s}"
        if not nxt or nxt not in self.P:
            return None
        return unit(self.C.T @ (self.P[nxt] - self.P[r]))

    def faces(self, r):
        """Which way the joint below (or above) a limb bone points at rest: knees over the toes, elbows only when clearly bent."""
        kind, _, s = r.partition(".")
        if kind in ("thigh", "shin"):
            v = (self.P[f"toe.{s}"] if f"toe.{s}" in self.P else self.pts["ball", s][1]) - self.P[f"foot.{s}"]
            return unit(self.C.T @ (v * [1, 1, 0]))
        if kind in ("upper_arm", "forearm"):
            a, b, c = (self.P[f"{x}.{s}"] for x in ("upper_arm", "forearm", "hand"))
            y = unit(c - a)
            off = (b - a) - np.dot(b - a, y) * y
            if np.linalg.norm(off) > 0.035 * np.linalg.norm(c - a):          # about 8 degrees
                return unit(self.C.T @ off)
        return None

    def palm(self, s):
        """Hand frame from the finger roots: y to the middle of the knuckles, z out of the back of the hand."""
        roots = [f"{f}.0.{s}" for f in ("index", "middle", "ring", "pinky") if f"{f}.0.{s}" in self.P]
        if len(roots) < 2:
            return None
        pts = np.array([self.P[r] for r in roots]) - self.P[f"hand.{s}"]
        y, across = self.C.T @ pts.mean(0), self.C.T @ (pts[0] - pts[-1])
        return frame(y, np.cross(y, across))


def read_clip(path, a):
    """[(name, frames of world matrices per role, sole tracks, body)] for every action asked for in a source file."""
    bl.open_file(path)
    arm = bl.armature(a.source_armature)
    m = bonemap.load(arm, a.source_map)
    sc = bpy.context.scene
    fps = sc.render.fps / sc.render.fps_base
    current = arm.animation_data.action if arm.animation_data else None
    acts = [x for x in bpy.data.actions if a.action in (None, x.name)]
    if a.action and not acts:
        sys.exit(f"STOP: no action {a.action!r} in {path}; there are {[x.name for x in bpy.data.actions]}")
    if not a.action and not a.all_actions:
        acts = [current] if current else acts[:1]
    if not acts:
        sys.exit(f"STOP: {path} holds no animation")
    out = []
    for act in acts:
        bl.assign_action(arm, act)
        body = Body(arm, m, a.reference)
        lo, hi = act.frame_range
        want = a.fps or a.target_fps
        n = (hi - lo) / fps * want
        grid = lo + np.arange(int(math.floor(n + 1e-3)) + 1) / want * fps
        inv = {k: np.linalg.inv(np.array(bl.rest_world(arm, b))) for k, (b, _) in body.pts.items()}
        P, R, sole = {r: [] for r in body.map}, {r: [] for r in body.map}, {k: [] for k in body.pts}
        for t in grid:
            bl.set_frame(float(t))
            for r, b in body.map.items():
                M = np.array(bl.world(arm, b))
                P[r].append(M[:3, 3])
                R[r].append(rot_only(M))
            for k, (b, p) in body.pts.items():
                sole[k].append((np.array(bl.world(arm, b)) @ inv[k] @ np.r_[p, 1.0])[:3])
        P, R, sole = ({k: np.array(v) for k, v in d.items()} for d in (P, R, sole))
        name = os.path.splitext(os.path.basename(path))[0] if len(acts) == 1 else act.name
        if a.loop:
            P, R, sole = close_loop(P, R, sole, body)
        out.append((name, P, R, sole, body, want))
    return out


def close_loop(P, R, sole, body):
    """Clips are cut two ways: last frame equal to the first, or one step short of it. Make every loop the first kind."""
    hips = P["hips"]
    on_the_move = np.linalg.norm((hips[-1] - hips[0])[:2]) > 0.35 * body.height
    travel = (hips[-1] - hips[0]) * [1, 1, 0] if on_the_move else np.zeros(3)
    extra = ((hips[1] - hips[0]) + (hips[-1] - hips[-2])) / 2 * [1, 1, 0] if on_the_move else np.zeros(3)
    far = [r for r in P]
    gap = max(np.linalg.norm(P[r][-1] - P[r][0] - travel) for r in far)
    step = max((np.linalg.norm(P[r][1] - P[r][0]) + np.linalg.norm(P[r][-1] - P[r][-2])) / 2 for r in far)
    if gap > 0.5 * step and gap > 0.002 * body.height:                       # one step short: add the first frame again
        if gap > 2.5 * step:
            print(f"  NOTE the ends of this clip are {gap / body.height:.1%} of the height apart: it was not cut as a cycle. Find a better cut, or cross-fade it")
        ext = lambda d, move: {k: np.concatenate([v, v[:1] + (travel + extra if move else 0)]) for k, v in d.items()}
        return ext(P, True), ext(R, False), ext(sole, True)
    T = len(hips)                                                            # already closed but for a residue: spread that over the last fifth
    w = smooth01((np.arange(T) - 0.8 * (T - 1)) / (0.2 * (T - 1)))
    fix = lambda d: {k: v + w[:, None] * (v[0] + travel - v[-1]) for k, v in d.items()}
    R = {k: np.stack([v[t] @ from_quat(_slerp(I3, v[-1].T @ v[0], w[t])) if w[t] else v[t] for t in range(T)]) for k, v in R.items()}
    return fix(P), R, fix(sole)


# ---------------------------------------------------------------- the transfer

def rest_alignment(src, dst, mode):
    """Per role, the turn (common frame) that puts the target into the source's rest pose."""
    A = {}
    for r in sorted(dst.map, key=lambda r: (r.split(".")[0] in FINGERS, r.startswith("hand"), r.startswith(("forearm", "shin")), r)):
        kind, _, rest = r.partition(".")
        s = r[-1]
        up = {"forearm": f"upper_arm.{s}", "hand": f"forearm.{s}", "shin": f"thigh.{s}"}.get(kind)
        if kind in FINGERS:
            i = int(rest.split(".")[0])
            up = f"{kind}.{i - 1}.{s}" if i else f"hand.{s}"
        base = A.get(up, I3) if up else I3
        if mode == "delta" or r not in src.map:
            A[r] = I3 if mode == "delta" else base
            continue
        if kind == "hand":
            ps, pd = src.palm(s), dst.palm(s)
            A[r] = ps @ pd.T if ps is not None and pd is not None else base
            continue
        if kind == "foot" and src.sole_is_real and dst.sole_is_real:         # soles that rest at different angles: make "flat" mean flat on both
            lean = [b.C.T @ (np.array(b.pts["ball", s][1]) - np.array(b.pts["heel", s][1])) for b in (src, dst)]
            tilt = [math.atan2(v[2], np.linalg.norm(v[:2])) for v in lean]
            if abs(tilt[1] - tilt[0]) > math.radians(1):
                A[r] = turn(unit(np.cross(lean[1] * [1, 1, 0], [0, 0, 1.0])), tilt[0] - tilt[1])
                continue
        ds, dd = src.direction(r), dst.direction(r)
        if ds is None or dd is None:
            A[r] = base
            continue
        fs, fd = src.faces(r), dst.faces(r)
        # a joint that faces another way at rest also needs the twist, or the elbow folds over the side of its own skin
        A[r] = frame(ds, fs) @ frame(dd, fd).T if fs is not None and fd is not None else shortest(base @ dd, ds) @ base
    return A


def chain(D, src_names, u, lower, upper):
    """Turn at position u (0..1) along a chain of joints, slerped between the source joints either side."""
    knots = [(0.0, lower)] + [((i + 1) / (len(src_names) + (upper is not None)), D[n]) for i, n in enumerate(src_names)]
    if upper is not None:
        knots.append((1.0, upper))
    for (u0, a), (u1, b) in zip(knots, knots[1:]):
        if u <= u1 + 1e-9:
            return b if u1 - u < 1e-9 else between(a, b, (u - u0) / (u1 - u0))
    return knots[-1][1]


class Rig:
    """The target skeleton as arrays: forward kinematics and back to pose channels, without touching the scene."""

    def __init__(self, arm):
        self.arm = arm
        self.W = np.array(arm.matrix_world)
        self.Wi = np.linalg.inv(self.W)
        self.WR = rot_only(self.W)
        self.unit = np.linalg.norm(self.W[:3, 0])
        self.names = [b.name for b in arm.data.bones]                       # parents come first
        self.index = {n: i for i, n in enumerate(self.names)}
        self.parent = [self.index[b.parent.name] if b.parent else -1 for b in arm.data.bones]
        self.rest = [np.array(b.matrix_local) for b in arm.data.bones]
        self.rel = [np.linalg.inv(self.rest[p]) @ M if p >= 0 else M for M, p in zip(self.rest, self.parent)]

    def solve(self, T, want, move):
        """want {bone index: (T,3,3) world rotation}, move {bone index: (T,3) world position} -> local quats, local offsets, world."""
        n = len(self.names)
        R, P = np.zeros((n, T, 3, 3)), np.zeros((n, T, 3))
        basis, loc = np.tile(I3, (n, T, 1, 1)), np.zeros((n, T, 3))
        for i in range(n):
            p, L = self.parent[i], self.rel[i]
            if p >= 0:
                R0, P0 = R[p] @ rot_only(L), P[p] + (R[p] @ L[:3, 3])
            else:
                R0, P0 = np.tile(rot_only(L), (T, 1, 1)), np.tile(L[:3, 3], (T, 1))
            if i in move:
                goal = (move[i] - self.W[:3, 3]) @ self.Wi[:3, :3].T
                loc[i] = np.einsum("tji,tj->ti", R0, goal - P0)
                P0 = goal
            R[i], P[i] = R0, P0
            if i in want:
                goal = self.WR.T @ want[i]
                basis[i] = np.swapaxes(R0, -1, -2) @ goal
                R[i] = goal
        return basis, loc, self.WR @ R, P @ self.W[:3, :3].T + self.W[:3, 3]


def rebend(want, R, P, dst, Ct, upper, lower, end, rig, goal, points):
    """Two-bone solve towards goal, keeping the plane the limb already folds in. `points`: where the joint faces at rest."""
    i, j, e = (rig.index[dst.map[r]] for r in (upper, lower, end))
    H, K, F = P[i], P[j], P[e]
    l1, l2 = np.linalg.norm(dst.P[lower] - dst.P[upper]), np.linalg.norm(dst.P[end] - dst.P[lower])
    faces = (R[i] @ dst.R[upper].T) @ (Ct @ points)
    y0 = unit(F - H)
    out = (K - H) - np.sum((K - H) * y0, 1)[:, None] * y0
    w = smooth01((np.linalg.norm(out, axis=1) / (l1 + l2) - 0.01) / 0.04)[:, None]
    front = unit(faces - np.sum(faces * y0, 1)[:, None] * y0)
    pole = w * unit(out, front) + (1 - w) * front                            # a straight limb has no plane of its own: ask the bone
    z0 = unit(pole - np.sum(pole * y0, 1)[:, None] * y0)
    y1 = unit(goal - H)                                                      # carry that plane along; reading it afresh would follow the shift
    z1 = (shortest(y0, y1) @ z0[..., None])[..., 0]
    d = np.linalg.norm(goal - H, axis=1)
    most = 0.9998 * (l1 + l2)
    short = float((d - most).max())
    d = np.clip(d, abs(l1 - l2) * 1.001, most)
    along = (d ** 2 + l1 ** 2 - l2 ** 2) / (2 * d)
    K1 = H + y1 * along[:, None] + z1 * np.sqrt(np.maximum(l1 ** 2 - along ** 2, 0))[:, None]
    for k, a0, b0, a1, b1 in ((i, H, K, H, K1), (j, K, F, K1, H + y1 * d[:, None])):
        want[k] = frame(b1 - a1, z1) @ np.swapaxes(frame(b0 - a0, z0), -1, -2) @ want[k]
    return short


def join_hands(sP, src, dst, R, P, want, rig, Ct, dt):
    """Where the source's hands touch, make the target's touch: other arm lengths or shoulder widths pull them apart."""
    gap = sP["hand.R"] - sP["hand.L"]
    close = np.linalg.norm(gap, axis=1) < 0.16 * src.height
    if not close.any():
        return None
    size = lambda b, s: np.linalg.norm(np.mean([b.P[r] for r in (f"index.0.{s}", f"middle.0.{s}", f"pinky.0.{s}") if r in b.P] or [b.P[f"hand.{s}"] + [0, 0, b.height * 0.055]], 0) - b.P[f"hand.{s}"])
    scale = np.mean([size(dst, s) / size(src, s) for s in "LR"])
    T = len(gap)
    ease = max(2, round(0.2 / dt))
    far = np.array([np.abs(np.flatnonzero(close) - t).min() for t in range(T)])
    w = 1 - smooth01(far / ease)
    hand = {s: P[rig.index[dst.map[f"hand.{s}"]]] for s in "LR"}
    err = (Ct @ (src.C.T @ gap.T) * scale).T - (hand["R"] - hand["L"])
    for s, sign in (("L", -0.5), ("R", 0.5)):
        rebend(want, R, P, dst, Ct, f"upper_arm.{s}", f"forearm.{s}", f"hand.{s}", rig, hand[s] + sign * w[:, None] * err, np.array([0, 0.8, -0.6]))
    return f"{close.sum()} of {T}, moved up to {100 * np.linalg.norm(err[close], axis=1).max() / 2 / dst.height:.1f} % of height each"


def retarget(clip, rig, dst, a, twist_ok, notes):
    name, sP, sR, ssole, src, fps = clip
    T = len(sP["hips"])
    m = dst.m
    say = {"clip": name, "frames": T}
    Cs, Ct = src.C, dst.C
    D = {r: Cs.T @ (sR[r] @ src.R[r].T) @ Cs for r in src.map}              # the source's turns away from rest, common frame
    A = rest_alignment(src, dst, a.align)
    ratio = a.scale or dst.leg / src.leg
    say["scale"] = ratio

    # ---- 3: chains by position along them
    G = {}
    top = D[f"spine.{len(src.m['spine']) - 1}"] if src.m["spine"] else D["hips"]
    n = len(m["spine"])
    for i in range(n):
        G[f"spine.{i}"] = chain(D, [f"spine.{j}" for j in range(len(src.m["spine"]))], (i + 1) / n, D["hips"], None)
    n = len(m["neck"])
    for i in range(n):
        G[f"neck.{i}"] = chain(D, [f"neck.{j}" for j in range(len(src.m["neck"]))], (i + 1) / (n + 1), top, D["head"])
    if a.arms_out:
        for s, sign in (("L", -1), ("R", 1)):                               # about the body's front-back axis (y is back), carried by the chest
            X = top @ turn(np.array([0, 1.0, 0]), math.radians(sign * a.arms_out)) @ np.swapaxes(top, -1, -2)
            for r in list(D):
                if r.endswith(f".{s}") and r.split(".")[0] in ("upper_arm", "forearm", "hand", *FINGERS):
                    D[r] = X @ D[r]
    want = {}
    for r, b in dst.map.items():
        if r in G:
            turn_r = G[r]
        elif r in D and r != "root":
            turn_r = D[r] @ A[r]
        else:
            continue
        want[rig.index[b]] = Ct @ turn_r @ Ct.T @ dst.R[r]
    lost = [r for r in dst.map if r not in G and r not in D and r != "root"]
    if lost:
        say["not in source"] = lost

    # ---- 4: pelvis path, measured at the hip joints
    mid = lambda P: (P["thigh.L"] + P["thigh.R"]) / 2
    home = Cs.T @ (mid(sP) - np.r_[mid(src.P)[:2], src.floor]).T
    joints = np.r_[mid(dst.P)[:2], dst.floor] + (Ct @ (ratio * home)).T
    ankle_s = np.mean([src.P[f"foot.{s}"][2] for s in "LR"]) - src.floor     # ankles sit at different heights over the sole
    ankle_t = np.mean([dst.P[f"foot.{s}"][2] for s in "LR"]) - dst.floor
    joints[:, 2] += ankle_t - ratio * ankle_s
    hips = rig.index[dst.map["hips"]]
    offset = dst.P["hips"] - mid(dst.P)
    turn_h = want[hips] @ dst.R["hips"].T
    move = {hips: joints + turn_h @ offset}

    # ---- 5: feet
    basis, loc, R, P = rig.solve(T, want, move)
    idx = {f"{r}.{s}": rig.index[dst.map[f"{r}.{s}"]] for r in ("thigh", "shin", "foot", "toe") for s in "LR" if f"{r}.{s}" in dst.map}
    height, dt = dst.height, 1 / fps
    travel = np.linalg.norm(sP["hips"][-1, :2] - sP["hips"][0, :2])
    if T >= 4:
        floor_s, belt_s, on, planted = feet.contacts(ssole, dt, src.height, travel)
    else:
        floor_s, belt_s, on, planted = src.floor, np.zeros(2), {k: np.zeros(T, bool) for k in ssole}, {s: np.zeros(T, bool) for s in "LR"}
    belt = (Ct @ (ratio * (Cs.T @ np.r_[belt_s, 0])))[:2]
    say["ground speed"] = float(np.linalg.norm(belt))
    gaps = []                                                                # clips rarely stand exactly at the height of the rest pose
    for s in "LR":
        flat = on["heel", s] & on["ball", s]
        for k, use in (("heel", flat), ("ball", flat if flat.sum() > 1 else on["ball", s])):
            gaps += list(ssole[k, s][use, 2] - src.pts[k, s][1][2])
    if gaps:
        floor_s = src.floor + float(np.median(gaps))
        for i in move:
            move[i] = move[i] - [0, 0, ratio * (floor_s - src.floor)]
        basis, loc, R, P = rig.solve(T, want, move)
        say["floor offset removed"] = float(ratio * (floor_s - src.floor))

    def sole_at(R, P, k):
        b, p = dst.pts[k]
        i = rig.index[b]
        r = "toe" if k[0] == "tip" else "foot"
        return P[i] + (R[i] @ dst.R[f"{r}.{k[1]}"].T) @ (p - dst.P[f"{r}.{k[1]}"])

    def slides(R, P):
        worst = {}
        for s in "LR":
            for i, j in spans(planted[s]):
                best = []
                for k in ("heel", "ball"):
                    on_k = np.flatnonzero(on[k, s][i:j + 1]) + i
                    if len(on_k) > 2:
                        x = sole_at(R, P, (k, s))[on_k, :2] - belt * (on_k - on_k[0])[:, None] * dt
                        best.append(np.linalg.norm(x - x[0], axis=1).max())
                if best:
                    worst[s] = max(worst.get(s, 0), min(best))
        return max(worst.values(), default=0.0)

    say["slide before"] = slides(R, P) / height
    if not a.no_feet and T >= 4:
        # a source without toe bones: keep the target's toes flat while only the ball carries
        for s in "LR":
            if f"toe.{s}" in idx and f"toe.{s}" not in D:
                Dt = D[f"foot.{s}"]
                ahead = Dt @ np.array([0, -1.0, 0])
                yaw = turn(np.tile([0, 0, 1.0], (T, 1)), np.arctan2(ahead[:, 0], -ahead[:, 1]))
                flat = np.convolve((planted[s] & ~on["heel", s]).astype(float), [0.25, 0.5, 0.25], "same")
                want[idx[f"toe.{s}"]] = np.stack([Ct @ between(Dt[t:t + 1], yaw[t:t + 1], flat[t])[0] @ Ct.T @ dst.R[f"toe.{s}"] for t in range(T)])
        goal = {}
        t_axis = np.arange(T)
        lap_travel = (move[hips][-1] - move[hips][0])[:2] if np.linalg.norm((move[hips][-1] - move[hips][0])[:2]) > 0.35 * height else np.zeros(2)
        for s in "LR":
            i = idx[f"foot.{s}"]
            turned = R[i] @ dst.R[f"foot.{s}"].T
            arm_of = {k: turned @ (dst.pts[k, s][1] - dst.P[f"foot.{s}"]) for k in ("heel", "ball")}
            if ("tip", s) in dst.pts:
                arm_of["tip"] = sole_at(R, P, ("tip", s)) - P[i]
            ankle = P[i].copy()
            err = np.full((T, 3), np.nan)
            stances = [(np.arange(p, q + 1), np.arange(p, q + 1), 0.0) for p, q in spans(planted[s])]
            if a.loop and len(stances) > 1 and planted[s][0] and planted[s][-1]:
                (w0, _, _), (w1, _, _) = stances[0], stances.pop()           # one stance cut in two by the seam: put it back together
                w0 = w0[1:]
                stances[0] = (np.r_[w1, w0], np.r_[w1, w0 + T - 1], np.r_[np.zeros(len(w1)), np.ones(len(w0))][:, None])
            for w, when, lap in stances:
                drift = belt * (when * dt)[:, None] - lap * lap_travel
                carry = {k: on[k, s][w] for k in ("ball", "heel", "tip") if (k, s) in on and k in arm_of}
                if not any(v.any() for v in carry.values()):
                    carry["ball"] = np.ones(len(w), bool)
                at = {k: (ankle[w] + arm_of[k][w])[:, :2] - drift for k in carry}
                # one fixed spot for the part that carries longest; the others get theirs from the foot's own shape at the hand-over
                main_ = "ball" if carry["ball"].any() else max(carry, key=lambda k: carry[k].sum())
                spot = {main_: np.median(at[main_][carry[main_]], 0)}
                held = w[carry[main_]]
                for k, t in (("heel", held[0]), ("tip", held[-1])):
                    if k in carry and k != main_:
                        spot[k] = spot[main_] + (arm_of[k][t] - arm_of[main_][t])[:2]
                for n_, t in enumerate(w):
                    k = next((k for k in (main_, "heel", "tip") if k in carry and carry[k][n_]), main_)
                    lift = ratio * max(0.0, ssole[k, s][t, 2] - floor_s)
                    err[t] = np.r_[spot[k] + drift[n_], dst.floor + (lift if lift > 0.02 * height else 0.0)] - arm_of[k][t] - ankle[t]
                # a foot is still arriving on its first frames and already leaving on its last: let it, or the knee snaps
                loose = np.linalg.norm(err[w, :2], axis=1) > 0.012 * height
                if len(w) > 2:
                    pace = np.linalg.norm(np.gradient(err[w, :2], dt, axis=0), axis=1)
                    loose &= pace > 0.09 * height + 0.06 * np.linalg.norm(belt)
                if not loose.all():
                    keep = np.flatnonzero(~loose)
                    most_ = max(1, round(0.1 / dt))
                    err[w[:min(keep[0], most_)]] = np.nan
                    err[w[max(keep[-1] + 1, len(w) - most_):]] = np.nan
            if a.loop:
                err[0] = err[-1] = err[-1] if np.isnan(err[0, 0]) else err[0] if np.isnan(err[-1, 0]) else (err[0] + err[-1]) / 2
            known = ~np.isnan(err[:, 0])
            if not known.any():
                goal[s] = ankle
            else:
                # carry the correction through the swing on an ease, and let it fade where nothing holds the foot for long
                kn = t_axis[known]
                off = np.zeros((T, 3))
                for t in range(T):
                    if known[t]:
                        off[t] = err[t]
                        continue
                    before, after = kn[kn < t], kn[kn > t]
                    e0, t0 = (err[before[-1]], before[-1]) if len(before) else (None, 0)
                    e1, t1 = (err[after[0]], after[0]) if len(after) else (None, 0)
                    if a.loop:                          # the last frame is the first again: look round the corner
                        if e0 is None:
                            e0, t0 = err[kn[-1]], kn[-1] - (T - 1)
                        if e1 is None:
                            e1, t1 = err[kn[0]], kn[0] + (T - 1)
                    if e0 is None or e1 is None:
                        e, gone = (e1, t1 - t) if e0 is None else (e0, t - t0)
                        off[t] = e * (1 - smooth01(gone * dt / 0.5))
                    else:
                        off[t] = e0 + (e1 - e0) * smooth01((t - t0) / max(1, t1 - t0))
                goal[s] = ankle + off
            # nothing below the floor while swinging
            low = np.min([(goal[s] + arm_of[k])[:, 2] for k in ("heel", "ball")], 0)
            goal[s][:, 2] += np.maximum(0, dst.floor - low)

        # the pelvis sinks only as far as the shorter reach asks for, smoothly
        l1 = {s: np.linalg.norm(dst.P[f"shin.{s}"] - dst.P[f"thigh.{s}"]) for s in "LR"}
        l2 = {s: np.linalg.norm(dst.P[f"foot.{s}"] - dst.P[f"shin.{s}"]) for s in "LR"}
        sink = np.zeros(T)
        for s in "LR":
            v = P[idx[f"thigh.{s}"]] - goal[s]
            had = np.linalg.norm(P[idx[f"thigh.{s}"]] - P[idx[f"foot.{s}"]], axis=1) / (l1[s] + l2[s])
            reach = np.clip(had, 0.988, 0.9995) * (l1[s] + l2[s])       # never straighten a knee further than the source did
            flat = np.sum(v[:, :2] ** 2, 1)
            room = np.sqrt(np.maximum(reach ** 2 - flat, 0))
            sink = np.maximum(sink, np.where(planted[s], v[:, 2] - room, 0))
        if sink.max() > 1e-5:
            pad, mode = 4, "wrap" if a.loop else "edge"
            if a.loop:
                sink = np.r_[max(sink[0], sink[-1]), sink[1:-1]]             # the last frame is the first again
            x = np.pad(sink, pad, mode=mode)
            env = np.array([x[i:i + 2 * pad + 1].max() for i in range(len(sink))])
            k = np.exp(-0.5 * (np.arange(-pad, pad + 1) / 2.0) ** 2)
            env = np.convolve(np.pad(env, pad, mode=mode), k / k.sum(), "valid")
            if a.loop:
                env = np.r_[env, env[0]]
            sink = np.maximum(env, 0)
            move[hips] = move[hips] - sink[:, None] * [0, 0, 1.0]
            basis, loc, R, P = rig.solve(T, want, move)
        say["pelvis lowered by"] = float(sink.max() / height)

        short = 0.0
        for s in "LR":
            short = max(short, rebend(want, R, P, dst, Ct, f"thigh.{s}", f"shin.{s}", f"foot.{s}", rig, goal[s], np.array([0, -1.0, 0])))
        if short > 1e-4 * height:
            say["out of reach by"] = short / height
        basis, loc, R, P = rig.solve(T, want, move)
        for s in "LR":                                  # toes may press flat, not through the floor
            if ("tip", s) not in dst.pts:
                continue
            i = idx[f"toe.{s}"]
            tip = sole_at(R, P, ("tip", s)) - P[i]
            deep = dst.floor - (P[i] + tip)[:, 2]
            far = np.linalg.norm(tip, axis=1)
            now = np.arcsin(np.clip(tip[:, 2] / far, -1, 1))
            up = np.arcsin(np.clip((dst.floor - P[i][:, 2]) / far, -1, 1))
            lift = np.where(deep > 0, np.clip(up - now, 0, 1.2), 0)
            if lift.max() > 1e-3:
                want[i] = turn(unit(np.cross(tip * [1, 1, 0], [0, 0, 1.0])), lift) @ want[i]
                say["toes lifted out of the floor by (deg)"] = float(np.degrees(lift.max()))
        basis, loc, R, P = rig.solve(T, want, move)
        say["slide after"] = slides(R, P) / height
    if a.hands:
        meet = join_hands(sP, src, dst, R, P, want, rig, Ct, dt)
        if meet is not None:
            basis, loc, R, P = rig.solve(T, want, move)
            say["hands meet in frames"] = meet
    deepest = min((sole_at(R, P, k)[:, 2].min() for k in dst.pts), default=dst.floor) - dst.floor
    say["deepest below floor"] = max(0.0, float(-deepest / height))

    # ---- 6: twist joints share the roll of the joint below them
    for r, (below, sign) in {f"{x}.{s}": v for s in "LR" for x, v in {"forearm": (f"hand.{s}", 1), "upper_arm": (f"upper_arm.{s}", -1)}.items()}.items():
        for b in m.get("twist", {}).get(dst.map.get(r, ""), []) + m.get("twist", {}).get(r, []):
            if b not in rig.index or below not in dst.map or not twist_ok(b):
                continue
            i, own = rig.index[b], rig.index[dst.map[r]]
            axis = unit(np.linalg.inv(rig.rest[i])[:3, :3] @ (np.array(rig.arm.data.bones[dst.map[r]].tail_local) - np.array(rig.arm.data.bones[dst.map[r]].head_local)))
            nxt = dst.map.get({"forearm": f"hand.{r[-1]}", "upper_arm": f"forearm.{r[-1]}"}[r.split(".")[0]])
            head, end = rig.rest[own][:3, 3], rig.rest[rig.index[nxt]][:3, 3]
            u = float(np.clip(np.dot(rig.rest[i][:3, 3] - head, end - head) / np.dot(end - head, end - head), 0, 1))
            j = rig.index[dst.map[below]]
            q = to_quat(basis[j])
            local = unit(np.linalg.inv(rig.rest[j])[:3, :3] @ (end - head))
            ang = 2 * np.arctan2(q[:, 1:] @ local, q[:, 0])
            ang = np.unwrap((ang + np.pi) % (2 * np.pi) - np.pi)
            basis[i] = turn(np.tile(axis, (T, 1)), ang * (u if sign > 0 else -(1 - u)))
    return name, basis, loc, R, P, want, move, say, fps


# ---------------------------------------------------------------- writing

def write(arm, rig, res, start=1):
    name, basis, loc, R, P, want, move, say, fps = res
    act = bpy.data.actions.new(name)
    act.use_fake_user = True
    bl.clear_pose(arm)
    ad = arm.animation_data_create()
    ad.action = act
    if hasattr(act, "slots") and not act.slots:
        ad.action_slot = act.slots.new(id_type="OBJECT", name=arm.name)
    T = basis.shape[1]
    q = to_quat(np.swapaxes(basis, 0, 1))
    # every mapped bone is keyed even when it rests: an unkeyed channel keeps the value of whatever clip was shown before
    moved = [i for i in range(len(rig.names)) if i in want or np.abs(basis[i] - I3).max() > 1e-6 or np.abs(loc[i]).max() > 1e-7]
    for i in moved:
        pb = arm.pose.bones[rig.names[i]]
        data = []
        if pb.rotation_mode == "QUATERNION":
            data.append(("rotation_quaternion", q[:, i]))
        elif pb.rotation_mode == "AXIS_ANGLE":
            pb.rotation_mode = "QUATERNION"
            data.append(("rotation_quaternion", q[:, i]))
        else:
            es, last = [], None
            for v in q[:, i]:
                e = Quaternion(v).to_euler(pb.rotation_mode, last) if last else Quaternion(v).to_euler(pb.rotation_mode)
                es.append(list(e))
                last = e
            data.append(("rotation_euler", np.array(es)))
        if i in move:
            data.append(("location", loc[i]))
        for path, v in data:
            bl.write_curves(arm, pb, path, v, start)                         # every frame is given: linear, nothing to invent between them
    # read back what Blender makes of it
    worst, who = 0.0, ""
    for t in sorted({0, T // 3, 2 * T // 3, T - 1}):
        bl.set_frame(start + t)
        for i in want:
            got = np.array(bl.world(arm, rig.names[i]))
            ang = math.degrees(math.acos(np.clip((np.trace(rot_only(got).T @ want[i][t]) - 1) / 2, -1, 1)))
            off = np.linalg.norm(got[:3, 3] - P[i][t]) / say["height"]
            bad = max(ang, 100 * off)
            if bad > worst:
                worst, who = bad, rig.names[i]
    say["read back differs by"] = worst
    if worst > 0.5:
        say["STOP"] = f"{who} does not end up where it was put ({worst:.1f}): constraints, drivers or odd inheritance on the target. Retarget onto the plain deform skeleton"
    return act


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--target", required=True)
    ap.add_argument("--source", required=True, nargs="+")
    ap.add_argument("--out", required=True)
    ap.add_argument("--glb")
    ap.add_argument("--target-armature")
    ap.add_argument("--source-armature")
    ap.add_argument("--target-map")
    ap.add_argument("--source-map")
    ap.add_argument("--action", help="only this action of the source")
    ap.add_argument("--all-actions", action="store_true")
    ap.add_argument("--reference", type=float, help="source frame to use as its rest pose, for clips whose bind pose is not a pose")
    ap.add_argument("--align", choices=("direction", "delta"), default="direction")
    ap.add_argument("--scale", type=float, help="pelvis travel, instead of the leg length ratio")
    ap.add_argument("--arms-out", type=float, default=0.0, help="degrees to hold the arms away from a wider body (negative: closer)")
    ap.add_argument("--hands", action="store_true", help="hands that touch in the source (claps, two-handed grips) touch on the target")
    ap.add_argument("--no-feet", action="store_true")
    ap.add_argument("--loop", action="store_true", help="the clips are cycles: end on a copy of the first frame, treat the seam as continuous")
    ap.add_argument("--fps", type=float, help="sample at this rate instead of the target scene's")
    ap.add_argument("--report")
    a = ap.parse_args(bl.script_args())
    if not a.target.lower().endswith(".blend"):
        a.target_fps = a.fps or 24.0
    else:
        bl.open_file(a.target)
        a.target_fps = bpy.context.scene.render.fps / bpy.context.scene.render.fps_base
    clips = [c for p in a.source for c in read_clip(p, a)]
    bl.open_file(a.target)
    sc = bpy.context.scene
    if a.fps or not a.target.lower().endswith(".blend"):
        f = a.fps or a.target_fps
        sc.render.fps, sc.render.fps_base = (int(f), 1.0) if float(f).is_integer() else (math.ceil(f), math.ceil(f) / f)
    arm = bl.armature(a.target_armature)
    m = bonemap.load(arm, a.target_map)
    if "control_rig" in arm:
        sys.exit("STOP: the target is a control rig, its deform bones are driven. Retarget onto the plain skeleton, then bring the result on with to_controls.py")
    old = [x for x in bpy.data.actions]
    bl.mute_animation(arm)
    bl.clear_pose(arm)
    dst = Body(arm, m)
    rig = Rig(arm)
    driven = {d.data_path.split('"')[1] for d in (arm.animation_data.drivers if arm.animation_data else []) if '"' in d.data_path}
    twist_ok = lambda b: not arm.pose.bones[b].constraints and b not in driven
    report, bad, longest = [], False, 0
    for clip in clips:
        res = retarget(clip, rig, dst, a, twist_ok, None)
        res[7]["height"] = dst.height
        act = write(arm, rig, res)
        longest = max(longest, res[1].shape[1])
        say = res[7]
        report.append(say)
        pc = lambda k: f"{100 * say.get(k, 0):.2f} %"
        print(f"\nCLIP {say['clip']}: {say['frames']} frames, travel scaled {say['scale']:.3f}" + (f", ground speed {say['ground speed']:.3g} units/s" if say["ground speed"] else ""))
        if "slide after" in say:
            print(f"  feet: worst slide in a stance {pc('slide before')} -> {pc('slide after')} of height; pelvis lowered up to {pc('pelvis lowered by')}; below floor {pc('deepest below floor')}")
        for k in ("floor offset removed", "toes lifted out of the floor by (deg)", "out of reach by", "hands meet in frames", "not in source"):
            if k in say:
                print(f"  {k}: {say[k] if not isinstance(say[k], float) else round(say[k], 4)}")
        print(f"  read back from Blender: differs by {say['read back differs by']:.3f} (degrees, or % of height)")
        if "STOP" in say:
            print("  STOP " + say["STOP"])
            bad = True
    for x in old:                                                           # keep what the target came with, but out of the way
        x.use_fake_user = True
    sc.frame_start, sc.frame_end = 1, longest
    bl.set_frame(1)
    if a.report:
        bl.write_json(a.report, report)
    bl.save(a.out)
    if a.glb:
        bpy.ops.export_scene.gltf(filepath=os.path.abspath(a.glb), export_format="GLB", export_animation_mode="ACTIONS", export_optimize_animation_size=False, export_anim_slide_to_zero=True)
    print(f"SAVED {a.out}" + (f" and {a.glb}" if a.glb else ""))
    sys.exit(bad)


if __name__ == "__main__":
    main()
