"""Audit skin weights: the defects that show in motion, found on the still mesh, with vertex indices to go and look at.

    blender -b --python skin_audit.py -- character.(blend|glb|fbx) [--mesh NAME] [--armature NAME] [--map map.json] [--json out.json]

Checks per mesh: missing or unnormalised weights, influences an engine will cut, stray islands (a patch of the arm that
follows the hip), bleeding across the body's midline, seams whose two sides disagree, abrupt steps, and for every elbow
and knee where the blend sits and how wide it is, in limb radii.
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


def show(idx, n=6):
    idx = np.asarray(idx)
    return f"{len(idx)} vertices, e.g. {idx[:n].tolist()}"


def stray_islands(sk, W, share=0.05):
    """Patches where a bone has influence, cut off from that bone's main patch on the same piece of surface."""
    found = []
    for j, b in enumerate(sk.bones):
        mask = W[:, j] > 0.02
        if not mask.any():
            continue
        lab = sk.islands(mask)
        ids = np.unique(lab[lab >= 0])
        mass = {i: float(W[lab == i, j].sum()) for i in ids}
        main = max(mass, key=mass.get)
        a, c = sk.head(b), sk.tail(b)
        dist = sk.segment_distance(a, c)
        near = np.median(dist[lab == main])
        for i in ids:
            if i == main:
                continue
            here = lab == i
            same_surface = sk.part[here][0] in np.unique(sk.part[lab == main])
            far = np.median(dist[here]) > 2.5 * near + 0.02 * sk.size
            if mass[i] < share * mass[main] and (same_surface or far) or far and same_surface:
                found.append((b, np.flatnonzero(here), mass[i] / mass[main], np.median(dist[here]) / max(near, 1e-9)))
    return found


def crossing(sk, W, m, floor=0.05):
    """Weight of left bones on the right half of the body and the reverse, outside a central blend band."""
    if not m:
        return []
    L, R = sk.head(m["thigh.L"]), sk.head(m["thigh.R"])
    axis = (L - R) / np.linalg.norm(L - R)
    x = (sk.V - (L + R) / 2) @ axis
    band = 0.25 * np.linalg.norm(L - R)                 # a soft hand-over across the crotch and sternum is right
    out = []
    for j, b in enumerate(sk.bones):
        s = bonemap.Name(b).side
        if s not in ("L", "R"):
            continue
        wrong = (x < -band if s == "L" else x > band) & (W[:, j] > floor)
        if wrong.any():
            out.append((b, np.flatnonzero(wrong), float(W[wrong, j].max())))
    return out


def blend_profile(sk, W, parent, child, end):
    """Where the hand-over between two bones happens along the limb, in local limb radii. Returns centre, width, radius."""
    P = [sk.col[b] for b in parent if b in sk.col]
    C = [sk.col[b] for b in child if b in sk.col]
    if not P or not C:
        return None
    j, tip, base = sk.head(child[0]), sk.head(end), sk.head(parent[0])
    d = (tip - j) / np.linalg.norm(tip - j)
    u = (j - base) / np.linalg.norm(j - base)
    axis = (d + u) / np.linalg.norm(d + u)
    wp, wc = W[:, P].sum(1), W[:, C].sum(1)
    on = wp + wc > 0.6
    t = (sk.V - j) @ axis
    r = np.linalg.norm(sk.V - j - t[:, None] * axis, axis=1)
    reach = min(np.linalg.norm(tip - j), np.linalg.norm(j - base))
    ring = on & (np.abs(t) < 0.12 * reach)
    if ring.sum() < 6:
        return None
    radius = float(np.median(r[ring]))
    near = on & (np.abs(t) < 0.6 * reach)
    share = wc[near] / (wp + wc)[near]
    edges = np.linspace(-0.6 * reach, 0.6 * reach, 25)
    mid, val = [], []
    for lo, hi in zip(edges, edges[1:]):
        k = (t[near] >= lo) & (t[near] < hi)
        if k.sum() >= 4:
            mid.append((lo + hi) / 2)
            val.append(float(share[k].mean()))
    if len(val) < 5 or min(val) > 0.3 or max(val) < 0.7:
        return None
    val = np.maximum.accumulate(val)
    at = lambda q: float(np.interp(q, val, mid))
    return at(0.5) / radius, (at(0.9) - at(0.1)) / radius, radius


def audit(sk, m):
    items = []
    add = lambda level, what, detail, fix: items.append({"level": level, "what": what, "detail": detail, "fix": fix})
    W, total = sk.W, sk.W.sum(1)
    none = np.flatnonzero(total < 1e-6)
    if len(none):
        add("STOP", "vertices with no weight", show(none), "skin_fix.py --fill, or bind again")
    off = np.flatnonzero((np.abs(total - 1) > 0.01) & (total > 1e-6))
    if len(off):
        add("FIX", "weights that do not sum to 1", f"{show(off)}, sums {total[off].min():.2f} to {total[off].max():.2f}",
            "Blender normalises on the fly, engines may not. skin_fix.py --normalise")
    N = sk.normalised()
    count = (W > 1e-4).sum(1)
    many = np.flatnonzero(count > 4)
    if len(many):
        lost = 1 - np.sort(N, axis=1)[:, -4:].sum(1)
        add("FIX", "more than 4 influences", f"{show(many)}, up to {count.max()}; cutting to 4 discards up to {lost.max():.0%} of a vertex",
            "Limit here, on purpose, and look at the result: skin_fix.py --limit 4. The engine's importer will do it blindly")
    dust = np.flatnonzero(((W > 0) & (W < 0.01)).any(1))
    if len(dust) > 0.01 * len(W):
        add("NOTE", "dust weights below 1 %", show(dust), "They use up influence slots. skin_fix.py --prune 0.01")
    per_bone = {}
    for b, idx, share, far in stray_islands(sk, N):
        per_bone.setdefault(b, []).append((idx, far))
    lines = []
    for b, patches in per_bone.items():
        idx = np.concatenate([p[0] for p in patches])
        lines.append((float(N[idx, sk.col[b]].max()), b, idx))
    lines.sort(key=lambda i: -i[0])
    if lines:
        add("FIX" if lines[0][0] > 0.1 else "NOTE", f"stray weights on {len(lines)} bones, away from their main region",
            "; ".join(f"{b} peak {p:.2f} on {show(i, 3)}" for p, b, i in lines[:5]) + ("; ..." if len(lines) > 5 else ""),
            "These vertices twitch when that bone moves. skin_fix.py --islands")
    for b, idx, peak in crossing(sk, N, m):
        add("FIX", f"{b} pulls the other side of the body", f"{show(idx)}, peak {peak:.2f}", "skin_fix.py --sides")

    order = np.argsort(sk.weld, kind="stable")
    w = sk.weld[order]
    start = np.flatnonzero(np.r_[True, np.diff(w) > 0])
    first = order[start][np.cumsum(np.r_[0, np.diff(w) > 0])]
    gap = np.abs(N[order] - N[first]).max(1)
    torn = order[gap > 0.02]
    if len(torn):
        add("FIX", "seam vertices whose twins have other weights", f"{show(torn)}, difference up to {gap.max():.2f}", "The seam opens in motion. skin_fix.py --seams")

    step = np.abs(N[sk.E[:, 0]] - N[sk.E[:, 1]]).max(1)
    length = np.linalg.norm(sk.V[sk.E[:, 0]] - sk.V[sk.E[:, 1]], axis=1)
    hard = step > 0.75
    if hard.mean() > 0.004:
        add("NOTE", "abrupt weight steps", f"{hard.sum()} edges ({hard.mean():.1%}) jump by more than 0.75, median edge {np.median(length[hard]):.3g}",
            "Right for rigid parts such as armour or mannequin joints; on skin it creases like folded card. skin_fix.py --joints")

    joints = []
    if m:
        seg = lambda role: [m[role], *m.get("twist", {}).get(m[role], [])]
        for s in "LR":
            for name, p, c, e in (("elbow", "upper_arm", "forearm", "hand"), ("knee", "thigh", "shin", "foot")):
                prof = blend_profile(sk, N, seg(f"{p}.{s}"), seg(f"{c}.{s}"), m[f"{e}.{s}"])
                if prof is None:
                    joints.append((f"{name}.{s}", None))
                    continue
                centre, width, radius = prof
                joints.append((f"{name}.{s}", prof))
                if abs(centre) > 0.35:
                    add("FIX", f"{name}.{s} blend is off the joint", f"centre {centre:+.2f} limb radii toward the {'far' if centre > 0 else 'near'} end",
                        "The bend happens where the 50/50 line is, not where the joint is. Move the joint or the weights so they agree")
                if width < 0.35:
                    add("NOTE", f"{name}.{s} blend is very tight", f"10-90 % within {width:.2f} radii", "Creases on skin; correct for hard-surface joints. About 1 to 1.6 suits flesh")
                elif width > 2.6:
                    add("FIX", f"{name}.{s} blend is too wide", f"10-90 % takes {width:.2f} radii", "Reads as a rubber hose: the limb bends along its length instead of at the joint")
    rank = {"STOP": 0, "FIX": 1, "NOTE": 2}
    items.sort(key=lambda i: rank[i["level"]])
    return items, joints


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
    try:
        m = bonemap.load(arm, a.map) if a.map or "bone_map" in arm else bonemap.recognise(bonemap.from_armature(arm))[0]
    except ValueError:
        m = None
        print("Not a humanoid: joint and midline checks skipped")
    report = {}
    for mesh in skinlib.meshes_of(arm, a.mesh):
        sk = skinlib.Skin(mesh, arm)
        items, joints = audit(sk, m)
        report[mesh.name] = items
        print(f"\n{mesh.name}: {len(sk.V)} vertices, {len(np.unique(sk.part))} loose parts, {len(sk.bones)} bones, "
              f"{(sk.W > 1e-4).sum(1).mean():.2f} influences on average (max {(sk.W > 1e-4).sum(1).max()})")
        for name, p in joints:
            print(f"      {name:8s} " + ("no measurable blend" if p is None else f"blend centre {p[0]:+.2f}, width {p[1]:.2f} limb radii (radius {p[2]:.3g})"))
        for i in items:
            print(f"{i['level']:4s}  {i['what']}: {i['detail']}\n      -> {i['fix']}")
        print(f"{sum(i['level'] == 'STOP' for i in items)} STOP, {sum(i['level'] == 'FIX' for i in items)} FIX, {sum(i['level'] == 'NOTE' for i in items)} NOTE")
    if a.json:
        bl.write_json(a.json, report)


if __name__ == "__main__":
    main()
