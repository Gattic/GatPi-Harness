"""Give a bending joint its volume back with corrective shape keys that any engine can play.

    blender -b --python bake_corrective.py -- in.blend out.blend --joints elbow,knee [--angles 50,95,140]
                                              [--target dual|smooth|object:NAME] [--strength 0.85] [--mesh NAME]

Linear skinning thins a joint by cos(angle/2) no matter how well it is painted. This measures the gap between the linear
result and a better target at each angle, pushes that gap back through every vertex's own blended bone matrix into the rest
pose, stores it as a shape key, and drives the key from the joint's angle about its hinge.

--target dual     the shape Preserve Volume would give. Default strength 0.85 leaves out some of its known side effect, a
                  bulge on the outside of the bend
--target smooth   Corrective Smooth on top of the linear pose: softer folds, less volume
--target object:N your own sculpt: a duplicate of the mesh with the SAME vertex order, sculpted over the posed character at
                  the single angle given in --angles (frame it with rom_test.py --save). This is the route to a good elbow;
                  the other two are the route to a decent one in a minute
--joints          elbow, knee, hip, hip_out, shoulder_down, shoulder_forward (both sides), or one side: elbow.L

Between the angles the keys cross-fade, so no pose is ever left without its correction. The result is re-measured on the
saved mesh at angles that were not used for fitting. Shape keys export as morph targets; bake the drivers on export.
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
import bonemap
import skinlib
from rom_test import apply, poses

NAMES = {"elbow": "elbow.{s} 90", "knee": "knee.{s} 90", "hip": "hip.{s} 90", "hip_out": "hip.{s} out 45",
         "shoulder_down": "shoulder.{s} down", "shoulder_forward": "shoulder.{s} forward"}


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("input")
    ap.add_argument("output")
    ap.add_argument("--armature")
    ap.add_argument("--mesh")
    ap.add_argument("--map")
    ap.add_argument("--joints", default="elbow,knee")
    ap.add_argument("--angles", default="50,95,140")
    ap.add_argument("--target", default="dual")
    ap.add_argument("--strength", type=float)
    a = ap.parse_args(bl.script_args())
    angles = sorted(float(x) for x in a.angles.split(","))
    strength = a.strength if a.strength is not None else (0.85 if a.target == "dual" else 1.0)
    bl.open_file(a.input)
    arm = bl.armature(a.armature)
    m = bonemap.load(arm, a.map)
    action = arm.animation_data.action if arm.animation_data else None
    bl.mute_animation(arm)
    muted = [c for pb in arm.pose.bones if pb.bone.use_deform for c in pb.constraints if not c.mute]
    for c in muted:
        c.mute = True
    helpers = {h for hs in m.get("twist", {}).values() for h in hs}
    bl.clear_pose(arm, keep=helpers)
    library = poses(arm, m)
    jobs = []
    for j in a.joints.split(","):
        base, _, side = j.partition(".")
        if base not in NAMES:
            sys.exit(f"--joints takes {sorted(NAMES)}")
        for s in side or "LR":
            (bone, axis, _), = library[NAMES[base].format(s=s)][0]
            jobs.append((f"{base}.{s}", bone, axis))
    if a.target.startswith("object:") and (len(jobs) != 1 or len(angles) != 1):
        sys.exit("a sculpt corrects one joint on one side at one angle: --joints elbow.L --angles 90")

    for mesh in skinlib.meshes_of(arm, a.mesh):
        sk = skinlib.Skin(mesh, arm)
        md = bl.armature_modifier(mesh, arm)
        N = sk.normalised().astype(np.float64)
        to_mesh = np.array((mesh.matrix_world.inverted() @ arm.matrix_world).to_3x3())
        others = [x for x in mesh.modifiers if x != md and x.show_viewport]
        for x in others:                                # measure the skinning alone, not subdivision on top of it
            x.show_viewport = False
        if not mesh.data.shape_keys:
            mesh.shape_key_add(name="Basis", from_mix=False)
        keys = mesh.data.shape_keys
        rest_co = np.empty(len(sk.V) * 3, np.float32)
        keys.reference_key.data.foreach_get("co", rest_co)
        rest_co = rest_co.reshape(-1, 3)
        if md.use_deform_preserve_volume:
            print(f"{mesh.name}: Preserve Volume was on; switched off, the correctives replace it")
        md.use_deform_preserve_volume = False

        def shape(target):
            """Target vertices for the current pose, armature space."""
            if target == "dual":
                md.use_deform_preserve_volume = True
                bl.refresh(arm)
                out = sk.posed()
                md.use_deform_preserve_volume = False
                bl.refresh(arm)
                return out
            if target == "smooth":
                cs = mesh.modifiers.new("tmp", "CORRECTIVE_SMOOTH")
                cs.iterations, cs.factor, cs.use_pin_boundary = 10, 0.5, True
                bl.refresh(arm)
                out = sk.posed()
                mesh.modifiers.remove(cs)
                bl.refresh(arm)
                return out
            other = bpy.data.objects.get(target.split(":", 1)[1])
            if other is None or len(other.data.vertices) != len(sk.V):
                sys.exit("The sculpt must be a duplicate with the same vertices in the same order")
            t = np.array(arm.matrix_world.inverted() @ other.matrix_world)
            co = np.empty(len(sk.V) * 3, np.float32)
            other.data.vertices.foreach_get("co", co)
            return co.reshape(-1, 3) @ t[:3, :3].T + t[:3, 3]

        for label, bone, axis in jobs:
            if bone not in sk.col:
                continue
            made = []
            hinge = (arm.data.bones[bone].matrix_local.to_3x3().inverted() @ axis).normalized()
            for k in [x for x in keys.key_blocks if x.name.startswith(f"COR {label} ")]:
                mesh.shape_key_remove(k)
            for deg in angles:
                bl.clear_pose(arm, keep=helpers)
                apply(arm, [(bone, axis, deg)])
                now = sk.posed()
                gap = (shape(a.target) - now) * strength
                # only where this joint is actually blending; elsewhere the target differs by noise or by other joints
                near = N[:, [sk.col[b] for b in [bone, *(c.name for c in arm.data.bones[bone].children_recursive)] if b in sk.col]].sum(1)
                gap[(near < 0.01) | (near > 0.99)] *= 0 if a.target == "dual" else 1
                M = np.einsum("vb,bij->vij", N, sk.matrices()[:, :3, :3])
                U, S, Vt = np.linalg.svd(M)
                damp = S / (S * S + np.where(S < 0.3, 0.09, 0.0))      # a collapsed matrix must not blow a small gap up
                back = np.einsum("vji,vj->vi", U, gap) * damp
                delta = np.einsum("vji,vj->vi", Vt, back) @ to_mesh.T
                key = mesh.shape_key_add(name=f"COR {label} {deg:g}", from_mix=False)
                key.data.foreach_set("co", (rest_co + delta).astype(np.float32).ravel())
                key.value = 0
                made.append((deg, key.name, int((S[:, 2] < 0.3).sum()), float(np.linalg.norm(delta, axis=1).max())))

            nodes = [0.0] + [d for d, *_ in made]
            for i, (deg, name, weak, size) in enumerate(made):
                lo, hi = nodes[i], nodes[i + 2] if i + 2 < len(nodes) else None
                d = keys.key_blocks[name].driver_add("value").driver
                d.type = "SCRIPTED"
                for v_, ch in (("x", "ROT_X"), ("z", "ROT_Z")):       # swing only: rolling the limb must not fire the key
                    v = d.variables.new()
                    v.name, v.type = v_, "TRANSFORMS"
                    t = v.targets[0]
                    t.id, t.bone_target, t.transform_type = arm, bone, ch
                    t.transform_space, t.rotation_mode = "LOCAL_SPACE", "SWING_TWIST_Y"
                # each channel is 2*asin of one quaternion component, so recombine the sines, not the angles
                angle = f"degrees(2 * asin(max(-1, min(1, sin(x/2) * {hinge.x:.5f} + sin(z/2) * {hinge.z:.5f}))))"
                rise = f"({angle} - {lo:g}) / {deg - lo:g}"
                d.expression = f"max(0, min(1, {rise}))" if hi is None else f"max(0, min({rise}, ({hi:g} - {angle}) / {hi - deg:g}))"
                if not d.is_simple_expression:
                    print("WARNING: driver needs script permission")
                if weak:
                    print(f"      {name}: {weak} vertices have a nearly collapsed matrix at this angle; their correction is damped")

            # measure at the fitted angles and between them, on what will really be drawn
            centre = np.array(arm.data.bones[bone].head_local)
            d0 = np.linalg.norm(sk.V - centre, axis=1)
            near = N[:, [sk.col[b] for b in [bone, *(c.name for c in arm.data.bones[bone].children_recursive)] if b in sk.col]].sum(1)
            pick = (near > 0.1) & (near < 0.9) & (d0 > 0.3 * np.median(d0[(near > 0.1) & (near < 0.9)]))
            probe = sorted(set(angles) | {(p + q) / 2 for p, q in zip(nodes, nodes[1:])})
            print(f"{mesh.name} {label}: thickness kept (tenth percentile)")
            for deg in probe:
                bl.clear_pose(arm, keep=helpers)
                apply(arm, [(bone, axis, deg)])
                pivot = np.array(arm.pose.bones[bone].head)
                values = []
                for on in (False, True):
                    for _, name, *_ in made:
                        keys.key_blocks[name].mute = not on
                    bl.refresh(mesh)
                    values.append(np.percentile(np.linalg.norm(sk.posed() - pivot, axis=1)[pick] / d0[pick], 10))
                print(f"      {deg:5.0f} deg  {values[0]:4.0%} -> {values[1]:4.0%}" + ("" if deg in angles else "   (not fitted)"))
        for x in others:
            x.show_viewport = True
        bl.clear_pose(arm, keep=helpers)
        for k in keys.key_blocks:
            if k.name.startswith("COR "):
                k.mute = False
        drift = np.abs(sk.posed() - sk.V).max()
        print(f"{mesh.name}: rest shape moved by {drift:.2g} (should be about 0)")
    for c in muted:
        c.mute = False
    if action:
        bl.assign_action(arm, action)
    print("SAVED", bl.save(a.output))


if __name__ == "__main__":
    main()
