"""Inspect any armature before building on it: what will break later, how badly, and what to do about it.

    blender -b --python rig_audit.py -- character.(blend|glb|fbx) [--armature NAME] [--map map.json] [--json out.json]

Reads only. Findings are sorted: STOP (fix before rigging or skinning), FIX (will show up as a visible defect or an export
problem), NOTE (worth knowing). Every finding names the bones and the measured value, so it can be checked by hand.
"""
import argparse
import math
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
sys.dont_write_bytecode = True  # skills are installed by digest: leave no __pycache__ beside the scripts
import bpy
from mathutils import Matrix, Vector
from mathutils.bvhtree import BVHTree

import bl
import bonemap

ORDER = {"STOP": 0, "FIX": 1, "NOTE": 2}


class Audit:
    def __init__(self):
        self.items = []

    def add(self, level, what, detail, fix):
        self.items.append({"level": level, "what": what, "detail": detail, "fix": fix})


def few(names, n=6):
    names = list(names)
    return ", ".join(map(str, names[:n])) + (f" and {len(names) - n} more" if len(names) > n else "")


def transforms(au, arm, meshes):
    for o in [arm, *meshes]:
        s = o.matrix_world.to_scale()
        if o.matrix_world.determinant() < 0:
            au.add("STOP", f"{o.name}: mirrored by a negative scale", f"scale {tuple(round(x, 4) for x in s)}",
                   "Apply the scale and recalculate normals before binding; a mirrored armature flips every rotation")
        elif max(s) - min(s) > 1e-3 * max(s):
            au.add("STOP", f"{o.name}: non-uniform scale", f"scale {tuple(round(x, 4) for x in s)}",
                   "Apply it. Rotating a joint under non-uniform scale shears the limb")
        elif abs(s[0] - 1) > 1e-3:
            au.add("FIX", f"{o.name}: unapplied scale", f"scale {s[0]:.4g}",
                   "Apply scale on armature and meshes together (object_transform_apply), then rescale location keys by the same factor")
        if o is not arm:
            d = arm.matrix_world.inverted() @ o.matrix_world
            if d.translation.length > 1e-4 or bl.angle_between(d.to_3x3().normalized().to_4x4(), Matrix.Identity(4)) > 0.01:
                au.add("NOTE", f"{o.name}: not at the armature's origin", f"offset {d.translation.length:.4g}", "Harmless in Blender; apply for a clean export")


def hierarchy(au, arm):
    B = arm.data.bones
    deform = [b for b in B if b.use_deform]

    def deform_parent(b):
        p = b.parent
        while p and not p.use_deform:
            p = p.parent
        return p
    roots = [b.name for b in deform if deform_parent(b) is None]
    if len(roots) > 1:
        au.add("FIX", f"{len(roots)} separate deform hierarchies", few(roots),
               "Fine inside Blender (generated control rigs work this way) but engines need ONE tree under one root: "
               "extract a game skeleton instead of exporting this rig")
    through = [b.name for b in deform if b.parent and not b.parent.use_deform and deform_parent(b)]
    if through:
        au.add("FIX", "deform bones parented through control bones", few(through),
               "The export drags those controls along, or breaks the chain without them")
    bendy = [b.name for b in deform if b.bbone_segments > 1]
    if bendy:
        au.add("FIX", "bendy bones deform the mesh", few(bendy), "They export as straight bones, so the engine shows a different shape. Use real twist or curve joints for games")
    tiny = [b.name for b in B if b.length < 1e-4 * max(arm.dimensions)]
    if tiny:
        au.add("STOP", "zero-length bones", few(tiny), "Blender deletes them when leaving Edit Mode; give them length")
    names = {}
    for b in B:
        names.setdefault("".join(c if c.isalnum() else "_" for c in b.name).lower(), []).append(b.name)
    clash = [v for v in names.values() if len(v) > 1]
    if clash:
        au.add("FIX", "names that collide once engines sanitise them", few(["/".join(v) for v in clash]), "Rename: '.', ':' and spaces become '_' or vanish on export")


def symmetry(au, arm, m):
    B = arm.data.bones
    flat = bonemap.flat(m)
    left = B[m["thigh.L"]].head_local - B[m["thigh.R"]].head_local
    axis = left.normalized()
    centre = (B[m["thigh.L"]].head_local + B[m["thigh.R"]].head_local) / 2
    size = max(arm.data.bones[m["head"]].head_local[i] - centre[i] for i in range(3)) if m.get("head") else left.length * 5
    mirror = Matrix.Identity(3) - 2 * Matrix([[axis[i] * axis[j] for j in range(3)] for i in range(3)])
    off, rolled = [], []
    for role, name in flat.items():
        if not role.endswith(".L") or role[:-1] + "R" not in flat:
            continue
        a, b = B[name], B[flat[role[:-1] + "R"]]
        d = (mirror @ (a.head_local - centre) + centre - b.head_local).length
        if d > 0.003 * size:
            off.append((role[:-2], d / size))
        # a mirrored bone keeps Y and Z reflected and X negated
        ma, mb = a.matrix_local.to_3x3(), b.matrix_local.to_3x3()
        y, z = mirror @ ma.col[1], mirror @ ma.col[2]
        if y.angle(mb.col[1]) > math.radians(3) or min(z.angle(mb.col[2]), 9) > math.radians(3):
            rolled.append(role[:-2])
    if off:
        au.add("NOTE", "joint positions are not symmetric", few(f"{r} {d:.1%} of height" for r, d in off), "Mirror one side unless the character is asymmetric on purpose")
    if rolled:
        au.add("NOTE", "bone axes are not mirrored left to right", few(rolled),
               "Pasting a flipped pose will be wrong on these. Symmetrise the rolls, or animate on control bones with their own axes")


def limbs(au, arm, m):
    B = arm.data.bones
    fwd_l = B[m["thigh.L"]].head_local - B[m["thigh.R"]].head_local
    up = (arm.matrix_world.inverted().to_3x3() @ Vector((0, 0, 1))).normalized()
    fwd = (fwd_l - up * fwd_l.dot(up)).normalized().cross(up)
    for kind, (a, b, c), natural in (("elbow", ("upper_arm", "forearm", "hand"), -fwd), ("knee", ("thigh", "shin", "foot"), fwd)):
        for s in "LR":
            p, q, r = (B[m[f"{x}.{s}"]].head_local for x in (a, b, c))
            bend = math.degrees((q - p).angle(r - q))
            axis = (r - p).normalized()
            off = (q - p) - axis * (q - p).dot(axis)
            wrong = off.length > 0.004 * (r - p).length and off.dot(natural) < 0
            if wrong:
                au.add("STOP", f"{kind}.{s} is bent backwards at rest", f"{bend:.1f} deg", f"Move the {kind} joint to the {'back' if kind == 'elbow' else 'front'} of the limb: IK folds the way the rest pose folds")
            elif bend < 1.0:
                au.add("FIX", f"{kind}.{s} is dead straight at rest", f"{bend:.2f} deg", "Run fix_joints.py, or move the joint 1-2 % of the limb length toward the side it points to. A straight chain gives IK no bend direction")
            if kind == "knee" and bend > 1.0 and not wrong:
                toes = (B[m[f"toe.{s}"]].head_local if m.get(f"toe.{s}") else B[m[f"foot.{s}"]].tail_local) - r
                toes = toes - axis * toes.dot(axis)
                aside = math.degrees(off.angle(toes))
                if aside > 12:
                    au.add("FIX", f"knee.{s} folds {aside:.0f} deg away from where the toes point", f"{off.length / (r - p).length:.1%} of the leg off its line",
                           "Run fix_joints.py: the joint stands to the side of its line, and IK takes the fold direction from exactly that offset")
            if bend > 1.0 and not wrong:
                hinge = (q - p).cross(r - q).normalized()
                M = B[m[f"{b}.{s}"]].matrix_local.to_3x3()
                best = min(math.degrees(min(M.col[i].angle(hinge), math.pi - M.col[i].angle(hinge))) for i in (0, 2))
                if best > 10:
                    au.add("NOTE", f"{kind}.{s}: no local axis lies on the hinge", f"nearest axis is {best:.0f} deg away",
                           "Bending takes two channels at once here. Set the roll so X is the hinge, or animate through a control rig")


def centring(au, arm, m, meshes):
    """Shoot rays sideways from each hinge joint: a pivot off the middle of the limb makes one side stretch and the other crush."""
    if not meshes:
        return
    verts, faces = [], []
    for me in meshes:
        t = arm.matrix_world.inverted() @ me.matrix_world
        base = len(verts)
        co = me.data.shape_keys.reference_key.data if me.data.shape_keys else me.data.vertices
        verts += [t @ v.co for v in co]
        faces += [[base + i for i in p.vertices] for p in me.data.polygons]
    tree = BVHTree.FromPolygons(verts, faces)
    B = arm.data.bones
    parents = {"forearm": "upper_arm", "hand": "forearm", "shin": "thigh", "foot": "shin"}
    for s in "LR":
        for role, up_role in parents.items():
            j = B[m[f"{role}.{s}"]].head_local
            d = (j - B[m[f"{up_role}.{s}"]].head_local).normalized()
            probe = j - d * 0.02 * (j - B[m[f"{up_role}.{s}"]].head_local).length
            u = d.orthogonal().normalized()
            v = d.cross(u)
            worst, outside = 0, 0
            for k in range(8):
                w = u * math.cos(k * math.pi / 8) + v * math.sin(k * math.pi / 8)
                h1, h2 = tree.ray_cast(probe, w), tree.ray_cast(probe, -w)
                if h1[0] is None or h2[0] is None:
                    outside += 1
                    continue
                worst = max(worst, abs(h1[3] - h2[3]) / (h1[3] + h2[3]))
            if outside >= 4:
                au.add("STOP", f"{role}.{s} joint lies outside the mesh", f"{outside} of 8 directions miss", "Move the joint inside the limb")
            elif worst > 0.55:
                au.add("FIX", f"{role}.{s} joint is off centre", f"{worst:.0%} toward one side of the limb",
                       "Centre it across the hinge axis; along the bend direction a small bias toward the outside of the bend is right")


def constraints(au, arm):
    B, P = arm.data.bones, arm.pose.bones
    broken, poleless = [], []
    for pb in P:
        for c in pb.constraints:
            if c.mute or c.type in ("LIMIT_ROTATION", "LIMIT_LOCATION", "LIMIT_SCALE", "LIMIT_DISTANCE", "MAINTAIN_VOLUME", "TRANSFORM_CACHE", "ARMATURE"):
                continue
            if getattr(c, "target", True) is None or (getattr(c, "target", None) == arm and not c.subtarget):
                broken.append(f"{pb.name}:{c.name}")
            if c.type == "IK" and c.chain_count == 2 and not c.pole_target:
                poleless.append(pb.name)
    if broken:
        au.add("FIX", "constraints without a target", few(broken), "Set the target or delete the constraint")
    if poleless:
        au.add("NOTE", "two-bone IK without a pole", few(poleless), "The knee or elbow direction is then whatever the solver finds")
    ad = arm.animation_data
    if ad:
        bad = [d.data_path for d in ad.drivers if not d.driver.is_valid]
        heavy = [d.data_path for d in ad.drivers if d.driver.type == "SCRIPTED" and d.driver.is_valid and not d.driver.is_simple_expression]
        if bad:
            au.add("FIX", "broken drivers", few(bad), "A renamed bone or property; the channel is frozen")
        if heavy:
            au.add("NOTE", "drivers that need script permission", few(heavy), "They stop working on machines where Auto Run Python Scripts is off, silently")
    if not (ad and ad.action):
        moved = [pb.name for pb in P if (pb.matrix.translation - pb.bone.matrix_local.translation).length > 1e-3 * max(arm.dimensions)
                 or bl.angle_between(pb.matrix, pb.bone.matrix_local) > 0.5]
        if moved and any(pb.constraints for pb in P):
            au.add("NOTE", "pose differs from the rest pose", few(moved), "If all controls are at zero, a constraint offset or pole angle is wrong")


def skin(au, arm, meshes):
    B = arm.data.bones
    weighted = set()
    for me in meshes:
        used = {}
        loose = 0
        for v in me.data.vertices:
            total = 0
            for g in v.groups:
                if g.weight > 0:
                    used[g.group] = used.get(g.group, 0) + 1
                    n = me.vertex_groups[g.group].name
                    if n in B and B[n].use_deform:
                        total += g.weight
            loose += total <= 1e-6
        names = {me.vertex_groups[i].name for i in used}
        weighted |= names
        ghosts = [n for n in names if n in B and not B[n].use_deform]
        if ghosts:
            au.add("FIX", f"{me.name}: weights on bones that do not deform", few(ghosts), "Those weights are ignored; the vertices hang back. Move them to the deform bone")
        if loose:
            au.add("STOP", f"{me.name}: vertices without weights", f"{loose} of {len(me.data.vertices)}", "They stay at the origin when the character moves. Assign them")
    idle = [b.name for b in B if b.use_deform and b.name not in weighted and b.children]
    if meshes and idle:
        au.add("NOTE", "deform bones that move no vertex", few(idle), "Expected for a root bone; anything else is wasted budget or a missing bind")


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("file")
    ap.add_argument("--armature")
    ap.add_argument("--map")
    ap.add_argument("--json")
    a = ap.parse_args(bl.script_args())
    bl.open_file(a.file)
    arm = bl.armature(a.armature)
    meshes = bl.skinned_meshes(arm)
    au = Audit()
    transforms(au, arm, meshes)
    hierarchy(au, arm)
    m = None
    try:
        m = bonemap.load(arm, a.map) if a.map or "bone_map" in arm else bonemap.recognise(bonemap.from_armature(arm))[0]
    except ValueError as err:
        au.add("NOTE", "not mapped as a humanoid", str(err), "Limb checks skipped")
    if m:
        for w in bonemap.recognise(bonemap.from_armature(arm))[1] if "bone_map" not in arm and not a.map else []:
            au.add("NOTE", "recognition", w, "Check the map")
        symmetry(au, arm, m)
        limbs(au, arm, m)
        centring(au, arm, m, meshes)
    constraints(au, arm)
    skin(au, arm, meshes)
    au.items.sort(key=lambda i: ORDER[i["level"]])

    B = arm.data.bones
    size = arm.matrix_world.to_scale()[0] * max(max(b.head_local[i] for b in B) - min(b.head_local[i] for b in B) for i in range(3))
    print(f"\n{arm.name}: {len(B)} bones, {sum(b.use_deform for b in B)} deform, {len(meshes)} skinned meshes, largest extent {size:.3g} units")
    for i in au.items:
        print(f"{i['level']:4s}  {i['what']}: {i['detail']}\n      -> {i['fix']}")
    counts = {k: sum(i["level"] == k for i in au.items) for k in ORDER}
    print(f"\n{counts['STOP']} STOP, {counts['FIX']} FIX, {counts['NOTE']} NOTE")
    if a.json:
        bl.write_json(a.json, au.items)


if __name__ == "__main__":
    main()
