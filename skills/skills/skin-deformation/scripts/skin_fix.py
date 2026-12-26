"""Repair skin weights, one named operation at a time, always into a new file.

    blender -b --python skin_fix.py -- in.blend out.blend [--mesh NAME] OPERATIONS

Operations (run in this order whatever the order given; combine freely):
  --prune 0.01   drop dust
  --islands      hand stray patches back to the bones that own the surface around them
  --sides        stop left bones pulling the right half of the body, and the reverse
  --fill         give weightless vertices the weights of the surface around them
  --joints [R]   rebuild the blend at elbows and knees as a clean gradient R limb radii wide (default 1.3), centred on the
                 joint. Only the split between the two bones changes; weight shared with other bones is untouched
  --soften N     N light smoothing passes on torso, shoulders and hips (hands, feet and head stay as they are)
  --seams        give split vertices at the same position identical weights
  --limit 4      strongest N influences, renormalised (runs last, with the seams kept together)
  --mask GROUP   only touch vertices in this vertex group (its weight scales the effect)
  --all          --prune 0.01 --islands --fill --seams --limit 4   (the safe set: no artistic decision in it)

--sides is left out of --all on purpose: a skirt, robe or poncho SHOULD follow both legs. Mask garments before using it.

Every operation prints how many vertices it touched and the largest change. Check with skin_audit.py, then with rom_test.py:
weights that look clean on paper can still deform worse.
"""
import argparse
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
sys.dont_write_bytecode = True  # skills are installed by digest: leave no __pycache__ beside the scripts
import numpy as np

import bl
import bonemap
import skinlib
from skin_audit import stray_islands

RIGID = ("hand", "foot", "toe", "head", "thumb", "index", "middle", "ring", "pinky")


def renormalise(W):
    s = W.sum(1, keepdims=True)
    return np.divide(W, s, out=np.zeros_like(W), where=s > 1e-8)


def refill(sk, W, empty):
    """Grow weights into empty vertices ring by ring over the surface; whatever no surface reaches copies its nearest neighbour."""
    W = W.copy()
    have = ~empty
    w, m = sk.weld, sk.weld.max() + 1
    e = np.unique(np.sort(w[sk.E], axis=1), axis=0)
    node = np.zeros((m, W.shape[1]))
    known = np.zeros(m, bool)
    known[w[have]] = True
    np.add.at(node, w[have], W[have])
    node[known] = renormalise(node[known])
    while True:
        a, b = e[known[e[:, 0]] & ~known[e[:, 1]]], e[known[e[:, 1]] & ~known[e[:, 0]]][:, ::-1]
        front = np.concatenate([a, b])
        if not len(front):
            break
        acc = np.zeros_like(node)
        np.add.at(acc, front[:, 1], node[front[:, 0]])
        new = np.unique(front[:, 1])
        node[new] = renormalise(acc[new])
        known[new] = True
    W[empty] = node[w[empty]]
    left = np.flatnonzero(empty & ~known[w])
    src = np.flatnonzero(have)
    for i in left:
        W[i] = W[src[np.argmin(((sk.V[src] - sk.V[i]) ** 2).sum(1))]]
    return W


def drop_and_refill(sk, W, hits):
    """Remove (bone, vertices) pairs; vertices keep their other influences, or are refilled when nothing is left."""
    W = W.copy()
    for b, idx in hits:
        W[idx, sk.col[b]] = 0
    empty = W.sum(1) < 0.05
    W = renormalise(W)
    return refill(sk, W, empty) if empty.any() else W


def fade_sides(sk, W, m):
    """Fade each side's bones out across the midline instead of cutting them, which would leave a crease."""
    L, R = sk.head(m["thigh.L"]), sk.head(m["thigh.R"])
    gap = np.linalg.norm(L - R)
    x = (sk.V - (L + R) / 2) @ ((L - R) / gap)
    W = W.copy()
    for j, b in enumerate(sk.bones):
        s = bonemap.Name(b).side
        if s in ("L", "R"):
            W[:, j] *= np.clip(((x if s == "L" else -x) / gap + 0.35) / 0.25, 0, 1)
    empty = W.sum(1) < 0.05
    W = renormalise(W)
    return refill(sk, W, empty) if empty.any() else W


def joint_blend(sk, W, m, width, twist):
    """Replace the parent/child split with a smooth ramp across the joint, `width` radii from 10 % to 90 %."""
    W = W.copy()
    touched = np.zeros(len(W), bool)
    for s in "LR":
        for p, c, e in (("upper_arm", "forearm", "hand"), ("thigh", "shin", "foot")):
            names = lambda r: [b for b in [m[r], *twist.get(m[r], [])] if b in sk.col]
            P, C = [sk.col[b] for b in names(f"{p}.{s}")], [sk.col[b] for b in names(f"{c}.{s}")]
            if not P or not C:
                continue
            j, tip, base = sk.head(m[f"{c}.{s}"]), sk.head(m[f"{e}.{s}"]), sk.head(m[f"{p}.{s}"])
            d, u = (tip - j) / np.linalg.norm(tip - j), (j - base) / np.linalg.norm(j - base)
            axis = (d + u) / np.linalg.norm(d + u)
            reach = min(np.linalg.norm(tip - j), np.linalg.norm(j - base))
            t = (sk.V - j) @ axis
            r = np.linalg.norm(sk.V - j - t[:, None] * axis, axis=1)
            both = W[:, P].sum(1) + W[:, C].sum(1)
            ring = (both > 0.6) & (np.abs(t) < 0.12 * reach)
            if ring.sum() < 6:
                print(f"      {c}.{s}: too few vertices around the joint, skipped")
                continue
            radius = float(np.median(r[ring]))
            half = min(width * radius * 0.5 / 0.608, 0.45 * reach)      # smoothstep passes 10 % and 90 % at +-0.608 of its half width
            zone = (both > 0.05) & (np.abs(t) < 0.5 * reach) & (r < 3 * radius)
            x = np.clip(t[zone] / half * 0.5 + 0.5, 0, 1)
            share = x * x * (3 - 2 * x)
            for cols, part in ((P, 1 - share), (C, share)):
                old = W[np.ix_(zone, cols)]
                s_ = old.sum(1, keepdims=True)
                split = np.divide(old, s_, out=np.zeros_like(old), where=s_ > 1e-6)
                split[s_[:, 0] <= 1e-6, 0] = 1.0            # a vertex that never touched this bone starts on the main segment
                W[np.ix_(zone, cols)] = split * (part * both[zone])[:, None]
            touched |= zone
    return W, touched


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("input")
    ap.add_argument("output")
    ap.add_argument("--armature")
    ap.add_argument("--mesh")
    ap.add_argument("--map")
    ap.add_argument("--prune", type=float)
    ap.add_argument("--islands", action="store_true")
    ap.add_argument("--sides", action="store_true")
    ap.add_argument("--fill", action="store_true")
    ap.add_argument("--normalise", action="store_true")
    ap.add_argument("--joints", type=float, nargs="?", const=1.3)
    ap.add_argument("--soften", type=int)
    ap.add_argument("--seams", action="store_true")
    ap.add_argument("--limit", type=int)
    ap.add_argument("--mask")
    ap.add_argument("--all", action="store_true")
    a = ap.parse_args(bl.script_args())
    if a.all:
        a.prune = a.prune or 0.01
        a.islands = a.fill = a.seams = True
        a.limit = a.limit or 4
    bl.open_file(a.input)
    arm = bl.armature(a.armature)
    try:
        m = bonemap.load(arm, a.map) if a.map or "bone_map" in arm else bonemap.recognise(bonemap.from_armature(arm))[0]
    except ValueError:
        m = None
        if a.joints or a.sides:
            print("Not a humanoid: --joints and --sides skipped (pass --map)")
    for mesh in skinlib.meshes_of(arm, a.mesh):
        sk = skinlib.Skin(mesh, arm)
        start = sk.W.copy()
        W = sk.W.astype(np.float64)
        amount = np.ones(len(W))
        if a.mask:
            g = mesh.vertex_groups.get(a.mask)
            if not g:
                continue
            amount[:] = 0
            for v in mesh.data.vertices:
                for e in v.groups:
                    if e.group == g.index:
                        amount[v.index] = e.weight
        print(f"\n{mesh.name}")

        def done(label, new):
            nonlocal W
            new = W + (new - W) * amount[:, None]
            change = np.abs(new - W).max(1)
            print(f"  {label:12s} {int((change > 1e-4).sum()):6d} vertices, largest change {change.max():.3f}")
            W = new
        if a.prune:
            keep = (W >= a.prune) | (W == W.max(1, keepdims=True))
            done("prune", renormalise(np.where(keep, W, 0)))
        if a.islands:
            done("islands", drop_and_refill(sk, renormalise(W), [(b, i) for b, i, *_ in stray_islands(sk, renormalise(W))]))
        if a.sides and m:
            done("sides", fade_sides(sk, renormalise(W), m))
        if a.fill:
            empty = W.sum(1) < 1e-6
            done("fill", refill(sk, renormalise(W), empty) if empty.any() else W)
        if a.joints and m:
            done("joints", joint_blend(sk, renormalise(W), m, a.joints, m.get("twist", {}))[0])
        if a.soften:
            rigid = np.zeros(len(sk.bones), bool)
            if m:
                for role, b in bonemap.flat(m).items():
                    if role.split(".")[0] in RIGID and b in sk.col:
                        rigid[sk.col[b]] = True
            free = 1 - W[:, rigid].sum(1)
            done("soften", sk.smooth(renormalise(W), 0.5 * np.clip(free, 0, 1), a.soften))
        if a.seams or a.limit:
            node = np.zeros((sk.weld.max() + 1, W.shape[1]))
            np.add.at(node, sk.weld, W)                     # average the twins, limit the average, hand it back to both
            node = renormalise(node)
            if a.limit:
                node = skinlib.limit(node, a.limit)
            done("seams/limit", node[sk.weld] if a.seams or a.all else skinlib.limit(W, a.limit))
        W = renormalise(W)
        done("normalise", W)
        sk.write(W)
        moved = np.abs(W - renormalise(start.astype(np.float64))).max(1)
        print(f"  total        {int((moved > 1e-3).sum()):6d} of {len(W)} vertices changed")
    print("SAVED", bl.save(a.output))


if __name__ == "__main__":
    main()
