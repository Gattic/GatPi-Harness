"""Bend every joint to the angles people actually use and measure what the skin does. The range-of-motion test.

    blender -b --python rom_test.py -- character.blend [--mesh NAME] [--only elbow,knee] [--save rom.blend] [--json out.json]

For each pose, on the skin around the moving joint, with ordinary (linear) skinning and with Preserve Volume:
  keeps      thickness: posed distance from the joint (or from the limb's axis when twisting) over the rest distance, tenth
             percentile. Linear skinning loses cos(angle/2) wherever two bones share a vertex equally: 0.71 at 90 degrees,
             0.50 at 120, zero at 180. That is geometry, not bad painting; more weight painting cannot beat it.
  strained   share of the skin area stretched beyond 1.8 or crushed below 0.55
  crossings  triangle pairs that pass through each other and did not at rest, per 1000 triangles
--save writes the poses as keyframes (one per frame, names printed), ready for review_sheet.py.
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
from mathutils.bvhtree import BVHTree

import bl
import bonemap
import skinlib


def poses(arm, m):
    """name -> (list of (bone, axis in armature space, degrees), bone whose head is the pivot, kind)"""
    H = {b.name: b.head_local.copy() for b in arm.data.bones}
    left = (H[m["thigh.L"]] - H[m["thigh.R"]]).normalized()
    up = (arm.matrix_world.inverted().to_3x3() @ Vector((0, 0, 1))).normalized()
    fwd = left.cross(up).normalized()
    out = {}

    def fold(a, b, c, toward):
        """Axis that swings the far segment b-c toward `toward`."""
        return (c - b).normalized().cross(toward).normalized()
    for s in "LR":
        ua, fa, ha = (H[m[f"{x}.{s}"]] for x in ("upper_arm", "forearm", "hand"))
        th, sh, ft = (H[m[f"{x}.{s}"]] for x in ("thigh", "shin", "foot"))
        d = (fa - ua).normalized()
        out_ = left if s == "L" else -left
        e = fold(ua, fa, ha, fwd)
        for deg in (90, 135):
            out[f"elbow.{s} {deg}"] = ([(m[f"forearm.{s}"], e, deg)], m[f"forearm.{s}"], "bend")
        k = fold(th, sh, ft, -fwd)
        for deg in (90, 135):
            out[f"knee.{s} {deg}"] = ([(m[f"shin.{s}"], k, deg)], m[f"shin.{s}"], "bend")
        hang = math.degrees(d.angle(-up))
        out[f"shoulder.{s} down"] = ([(m[f"upper_arm.{s}"], d.cross(-up).normalized(), max(0, hang - 8))], m[f"upper_arm.{s}"], "bend")
        raise_ = [(m[f"upper_arm.{s}"], d.cross(up).normalized(), math.degrees(d.angle(up)) - 25)]
        if f"clavicle.{s}" in m:                        # nobody lifts an arm overhead without the clavicle
            ax = (H[m[f"upper_arm.{s}"]] - H[m[f"clavicle.{s}"]]).normalized().cross(up).normalized()
            raise_ = [(m[f"clavicle.{s}"], ax, 25), (raise_[0][0], raise_[0][1], raise_[0][2] - 25)]
        out[f"shoulder.{s} overhead"] = (raise_, m[f"upper_arm.{s}"], "bend")
        out[f"shoulder.{s} forward"] = ([(m[f"upper_arm.{s}"], d.cross(fwd).normalized(), min(90, math.degrees(d.angle(fwd))))], m[f"upper_arm.{s}"], "bend")
        lower = (ha - fa).normalized()
        out[f"forearm.{s} twist 90"] = ([(m[f"hand.{s}"], lower, 90)], m[f"hand.{s}"], "twist")
        out[f"upper_arm.{s} twist 80"] = ([(m[f"upper_arm.{s}"], d, 80)], m[f"upper_arm.{s}"], "twist")
        out[f"hip.{s} 90"] = ([(m[f"thigh.{s}"], (sh - th).normalized().cross(fwd).normalized(), 90)], m[f"thigh.{s}"], "bend")
        out[f"hip.{s} out 45"] = ([(m[f"thigh.{s}"], (sh - th).normalized().cross(out_).normalized(), 45)], m[f"thigh.{s}"], "bend")
        fingers = [(b, i) for chain in m.get(f"fingers.{s}", {}).values() for i, b in enumerate(chain)]
        if fingers:
            moves = []
            f = m[f"fingers.{s}"]
            base = H[(f.get("middle") or next(iter(f.values())))[0]]
            palm = -up if abs(lower.dot(up)) < 0.7 else -out_
            if f.get("index") and f.get("pinky"):
                n = (base - ha).normalized().cross(H[f["pinky"][0]] - H[f["index"][0]]).normalized()
                palm = -n if s == "L" else n
            for name, chain in f.items():
                if name != "thumb":
                    y = ((H[chain[1]] if len(chain) > 1 else arm.data.bones[chain[0]].tail_local) - H[chain[0]]).normalized()
                    moves += [(b, y.cross(palm).normalized(), 75) for b in chain]
            out[f"fist.{s}"] = (moves, moves[0][0], "bend")
    n = len(m["spine"])
    if n:
        mid = m["spine"][n // 2]
        out["spine forward 60"] = ([(b, left, 60 / n) for b in m["spine"]], mid, "bend")
        out["spine side 35"] = ([(b, fwd, 35 / n) for b in m["spine"]], mid, "bend")
        out["spine twist 45"] = ([(b, up, 45 / n) for b in m["spine"]], mid, "bend")
    neck = [*m.get("neck", []), *([m["head"]] if m.get("head") else [])]
    if neck:
        out["head turn 70"] = ([(b, up, 70 / len(neck)) for b in neck], neck[0], "bend")
        out["head nod 40"] = ([(b, left, 40 / len(neck)) for b in neck], neck[0], "bend")
    return out


def apply(arm, moves):
    """Rotate bones about armature-space axes, parents first. The axis is carried along by earlier moves up the chain."""
    P, B = arm.pose.bones, arm.data.bones
    for bone, axis, deg in moves:
        pb = P[bone]
        carried = Matrix.Identity(3)
        if pb.parent:
            carried = (pb.parent.matrix @ B[pb.parent.name].matrix_local.inverted()).to_3x3()
        head = pb.matrix.translation.copy()
        rot = Matrix.Rotation(math.radians(deg), 4, carried @ axis)
        pb.matrix = Matrix.Translation(head) @ rot @ Matrix.Translation(-head) @ pb.matrix
        bl.refresh(arm)


def local_radius(sk, pivot, direction, reach):
    t = (sk.V - pivot) @ direction
    r = np.linalg.norm(sk.V - pivot - t[:, None] * direction, axis=1)
    near = (np.abs(t) < 0.15 * reach) & (r < reach)
    return float(np.median(r[near])) if near.sum() > 5 else 0.25 * reach


def crossings(V, F):
    tree = BVHTree.FromPolygons(V.tolist(), F.tolist())
    pairs = tree.overlap(tree)
    return {(a, b) for a, b in pairs if a < b and not set(F[a]) & set(F[b])}


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("file")
    ap.add_argument("--armature")
    ap.add_argument("--mesh")
    ap.add_argument("--map")
    ap.add_argument("--only", help="comma separated name fragments: elbow, knee.L, twist, shoulder ...")
    ap.add_argument("--save")
    ap.add_argument("--json")
    ap.add_argument("--no-crossings", action="store_true", help="skip the slowest measurement on dense meshes")
    a = ap.parse_args(bl.script_args())
    bl.open_file(a.file)
    arm = bl.armature(a.armature)
    m = bonemap.load(arm, a.map)
    bl.mute_animation(arm)
    for pb in arm.pose.bones:                           # drive the deform bones directly: this tests the skin, not the rig
        for c in pb.constraints:
            if pb.bone.use_deform:
                c.mute = True
    helpers = {h for hs in m.get("twist", {}).values() for h in hs}
    bl.clear_pose(arm, keep=helpers)
    meshes = skinlib.meshes_of(arm, a.mesh)
    skins = [skinlib.Skin(o, arm) for o in meshes]
    mods = [bl.armature_modifier(o, arm) for o in meshes]
    was = [md.use_deform_preserve_volume for md in mods]
    todo = {k: v for k, v in poses(arm, m).items() if not a.only or any(f in k for f in a.only.split(","))}
    rest = [sk.posed() for sk in skins]
    base = [set() if a.no_crossings else crossings(r, sk.F) for r, sk in zip(rest, skins)]
    P, B = arm.pose.bones, arm.data.bones
    rows, frame = [], 1
    kids = lambda b: [c.name for c in B[b].children_recursive]
    print(f"{'pose':24s} {'keeps':>7s} {'dual q':>7s} {'strained':>9s} {'crossings':>10s}")
    for name, (moves, pivot, kind) in todo.items():
        bl.clear_pose(arm, keep=helpers)
        apply(arm, moves)
        centre0, centre1 = np.array(B[pivot].head_local), np.array(P[pivot].head)
        role = name.split(" ")[0]
        res = {"pose": name}
        for mode in ("linear", "dual"):
            keeps, strained, area, cross, tris = [], 0.0, 0.0, 0, 0
            for sk, md, r0, b0 in zip(skins, mods, rest, base):
                md.use_deform_preserve_volume = mode == "dual"
                bl.refresh(arm)
                now = sk.posed()
                N = sk.normalised()
                if kind == "twist":
                    # the segment that twists: forearm for the hand, upper arm for the shoulder
                    s = role[-1]
                    seg, nxt = (("forearm", "hand") if role.startswith("forearm") else ("upper_arm", "forearm"))
                    p0, q0 = sk.head(m[f"{seg}.{s}"]), sk.head(m[f"{nxt}.{s}"])
                    own = [sk.col[b] for b in [m[f"{seg}.{s}"], m[f"{nxt}.{s}"], *m.get("twist", {}).get(m[f"{seg}.{s}"], [])] if b in sk.col]
                    t, d0 = sk.along(p0, q0)
                    pick = (t > -0.1) & (t < 1.1) & (N[:, own].sum(1) > 0.6) if own else np.zeros(len(t), bool)
                    p1, q1 = np.array(P[m[f"{seg}.{s}"]].head), np.array(P[m[f"{nxt}.{s}"]].head)
                    ax = (q1 - p1) / np.linalg.norm(q1 - p1)
                    d1 = np.linalg.norm(now - p1 - ((now - p1) @ ax)[:, None] * ax, axis=1)
                else:
                    moved = [sk.col[b] for b in [pivot, *kids(pivot)] if b in sk.col]
                    parent = B[pivot].parent
                    reach = max(B[pivot].length, parent.length if parent else 0)
                    direction = np.array((B[pivot].tail_local - B[pivot].head_local).normalized())
                    rad = local_radius(sk, centre0, direction, reach)
                    d0, d1 = np.linalg.norm(r0 - centre0, axis=1), np.linalg.norm(now - centre1, axis=1)
                    mine = N[:, sorted(set(moved))].sum(1) if moved else np.zeros(len(d0))
                    if name.startswith(("spine", "head")):
                        pick = (mine > 0.02) & (mine < 0.98)
                        d0 = d1 = np.ones(len(d0))      # a spread bend has no single pivot; judge it by strain
                    else:
                        pick = (d0 < 1.8 * rad) & (d0 > 0.35 * rad) & (mine > 0.02) & (mine < 0.98)
                if pick.any() and not (name.startswith(("spine", "head"))):
                    keeps.append(d1[pick] / np.maximum(d0[pick], 1e-9))
                lo, hi, ar, ok = skinlib.stretch(r0, now, sk.F)
                zone = pick[sk.F].any(1) & ok
                strained += float(ar[zone & ((hi > 1.8) | (lo < 0.55))].sum())
                area += float(ar[zone].sum())
                if not a.no_crossings and mode == "linear":
                    cross += len(crossings(now, sk.F) - b0)
                    tris += len(sk.F)
            res[mode] = float(np.percentile(np.concatenate(keeps), 10)) if keeps else None
            if mode == "linear":
                res["strained"] = strained / area if area else 0.0
                res["crossings"] = 1000 * cross / tris if tris else None
        fmt = lambda x: f"{x:7.0%}" if x is not None else "      -"
        flag = " <<" if (res["linear"] or 1) < 0.72 or res["strained"] > 0.25 else ""
        print(f"{name:24s} {fmt(res['linear'])} {fmt(res['dual'])} {res['strained']:9.1%} "
              + (f"{res['crossings']:10.1f}" if res["crossings"] is not None else "         -") + flag)
        res["frame"] = frame
        rows.append(res)
        if a.save:
            for pb in P:
                if pb.bone.use_deform and pb.name not in helpers:
                    bl.key_transform(pb, frame)
        frame += 1
    for md, w in zip(mods, was):
        md.use_deform_preserve_volume = w
    flagged = [r["pose"] for r in rows if (r["linear"] or 1) < 0.72 or r["strained"] > 0.25]
    print(f"\n{len(flagged)} of {len(rows)} poses need attention (<<): thickness under 72 % or more than a quarter of the area strained")
    if a.save:
        bl.set_interpolation(bl.fcurves(arm), "CONSTANT")
        bpy.context.scene.frame_start, bpy.context.scene.frame_end = 1, frame - 1
        print("FRAMES", ", ".join(f"{r['frame']}={r['pose']}" for r in rows))
        print("SAVED", bl.save(a.save))
    if a.json:
        bl.write_json(a.json, rows)


if __name__ == "__main__":
    main()
