"""Bind a mesh to a skeleton and get usable first weights, including on the messy meshes where automatic weights fail.

    blender -b --python bind_mesh.py -- in.blend out.blend [--mesh Body --mesh Boots] [--armature Rig] [--rigid Helmet:head]
                                       [--voxel 0.01] [--keep-loose]

Heat weighting (Blender's Automatic Weights) needs a closed, non-overlapping surface with the bones inside. Generated,
scanned and kit-bashed meshes are none of that, and it answers "failed to find solution for one or more bones". So:
  1. try heat weighting as is; accept it when every vertex got weights
  2. otherwise weld and voxel-remesh a hidden copy into one watertight body, bind that, and carry the weights over by
     nearest surface point with matching direction (so the left thigh never borrows from the right)
  3. loose parts that are small or far stiffer than flesh (buttons, buckles, eyes, teeth) follow ONE set of weights as a
     block, or they bend like rubber. --keep-loose turns this off; --rigid NAME:BONE pins a whole object to a bone
  4. clean: prune dust, limit to 4, equal weights across seams
This is a first pass, not finished skinning. Continue with skin_audit.py and rom_test.py.
"""
import argparse
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
sys.dont_write_bytecode = True  # skills are installed by digest: leave no __pycache__ beside the scripts
import bpy
import numpy as np
from mathutils import Matrix
from mathutils.bvhtree import BVHTree

import bl
import skinlib


def heat(mesh, arm):
    """Automatic weights; returns the share of vertices that ended up weightless."""
    bl.activate(arm)
    mesh.hide_set(False)
    mesh.select_set(True)
    for md in [x for x in mesh.modifiers if x.type == "ARMATURE"]:
        mesh.modifiers.remove(md)
    for g in list(mesh.vertex_groups):
        if g.name in arm.data.bones:
            mesh.vertex_groups.remove(g)
    keep = mesh.matrix_world.copy()
    mesh.parent = None
    mesh.matrix_world = keep
    # The heat solver has absolute tolerances: a figure of millimetres gets one bone per vertex, one of kilometres gets
    # holes. Bind at about the size of a person; the mesh then hangs from the armature and returns with it.
    ends = [arm.matrix_world @ p for b in arm.data.bones for p in (b.head_local, b.tail_local)]
    size = max(max(p[i] for p in ends) - min(p[i] for p in ends) for i in range(3))
    grow = Matrix.Scale(1.7 / size, 4) if size > 0 and not 0.3 < size < 10 else Matrix.Identity(4)
    arm.matrix_world = grow @ arm.matrix_world
    mesh.matrix_world = keep = grow @ keep
    bpy.context.view_layer.update()
    try:
        bpy.ops.object.parent_set(type="ARMATURE_AUTO", keep_transform=True)
    except RuntimeError as err:
        print("     heat weighting:", str(err).strip()[:120])
    if not any(x.type == "ARMATURE" for x in mesh.modifiers):
        md = mesh.modifiers.new("Armature", "ARMATURE")
        md.object = arm
        mesh.parent = arm
        mesh.matrix_world = keep
    arm.matrix_world = grow.inverted() @ arm.matrix_world
    bpy.context.view_layer.update()
    sk = skinlib.Skin(mesh, arm)
    return float((sk.W.sum(1) < 1e-3).mean()) if sk.bones else 1.0


def by_proxy(meshes, arm, voxel):
    """Bind one watertight remesh of everything, then read each mesh's weights off its surface."""
    parts = []
    for o in meshes:
        c = o.copy()
        c.data = o.data.copy()
        c.modifiers.clear()
        c.vertex_groups.clear()
        c.shape_key_clear()
        bpy.context.scene.collection.objects.link(c)
        parts.append(c)
    bl.activate(parts[0])
    for c in parts:
        c.select_set(True)
    if len(parts) > 1:
        bpy.ops.object.join()
    proxy = bpy.context.view_layer.objects.active
    size = max(proxy.dimensions)
    step = voxel or size / 180
    for attempt in range(4):
        body = proxy.copy()
        body.data = proxy.data.copy()
        bpy.context.scene.collection.objects.link(body)
        scale = max(proxy.matrix_world.to_scale())
        md = body.modifiers.new("Remesh", "REMESH")
        md.mode, md.voxel_size = "VOXEL", step / scale
        bl.activate(body)
        bpy.ops.object.modifier_apply(modifier="Remesh")
        bpy.ops.object.mode_set(mode="EDIT")            # keep the largest closed shell; the voxel pass leaves inner cavities
        bpy.ops.mesh.select_all(action="SELECT")
        bpy.ops.mesh.normals_make_consistent(inside=False)
        bpy.ops.object.mode_set(mode="OBJECT")
        missing = heat(body, arm)
        print(f"     proxy at voxel {step:.4g}: {len(body.data.vertices)} vertices, {missing:.1%} weightless")
        if missing < 0.02:
            break
        bpy.data.objects.remove(body)
        body = None
        step *= 1.5                                     # coarser voxels close bigger holes
    bpy.data.objects.remove(proxy)
    if body is None:
        sys.exit("No usable proxy. Check that the bones lie INSIDE the mesh (rig_audit) and that both have the same scale.")
    src = skinlib.Skin(body, arm)
    W = src.normalised()
    empty = W.sum(1) < 1e-3
    fn = np.cross(src.V[src.F[:, 1]] - src.V[src.F[:, 0]], src.V[src.F[:, 2]] - src.V[src.F[:, 0]])
    fn /= np.maximum(np.linalg.norm(fn, axis=1, keepdims=True), 1e-12)
    good = ~empty[src.F].any(1)
    F, fn = src.F[good], fn[good]
    tree = BVHTree.FromPolygons(src.V.tolist(), F.tolist())
    out = {}
    for o in meshes:
        dst = skinlib.Skin(o, arm)
        n = np.zeros_like(dst.V)
        f = np.cross(dst.V[dst.F[:, 1]] - dst.V[dst.F[:, 0]], dst.V[dst.F[:, 2]] - dst.V[dst.F[:, 0]])
        for k in range(3):
            np.add.at(n, dst.F[:, k], f)
        n /= np.maximum(np.linalg.norm(n, axis=1, keepdims=True), 1e-12)
        new = np.zeros((len(dst.V), len(src.bones)))
        for i, p in enumerate(dst.V):
            near = tree.find_nearest(p.tolist())
            face = near[2]
            if n[i] @ fn[face] < 0.1:                   # facing away: prefer a surface that looks the same way, within reach
                options = [h for h in tree.find_nearest_range(p.tolist(), near[3] + 4 * step) if fn[h[2]] @ n[i] > 0.3]
                if options:
                    near = min(options, key=lambda h: h[3])
                    face = near[2]
            tri = F[face]
            a, b, c = src.V[tri]
            v0, v1, v2 = b - a, c - a, np.array(near[0]) - a
            d00, d01, d11, d20, d21 = v0 @ v0, v0 @ v1, v1 @ v1, v2 @ v0, v2 @ v1
            den = d00 * d11 - d01 * d01 or 1e-20
            y, z = (d11 * d20 - d01 * d21) / den, (d00 * d21 - d01 * d20) / den
            new[i] = (1 - y - z) * W[tri[0]] + y * W[tri[1]] + z * W[tri[2]]
        out[o.name] = (dst, np.maximum(new, 0), src.bones)
    bpy.data.objects.remove(body)
    return out


def stiffen(sk, W):
    """Small loose parts move as one block: every vertex takes the part's average weights."""
    ids, sizes = np.unique(sk.part, return_counts=True)
    if len(ids) < 2:
        return W, 0
    count = 0
    for i in ids:
        here = sk.part == i
        extent = np.linalg.norm(np.ptp(sk.V[here], axis=0))
        if extent < 0.06 * sk.size and sizes[ids == i][0] < 0.2 * len(sk.V):
            W[here] = W[here].mean(0)
            count += 1
    return W, count


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("input")
    ap.add_argument("output")
    ap.add_argument("--armature")
    ap.add_argument("--mesh", action="append", help="repeat; default: every visible mesh")
    ap.add_argument("--rigid", action="append", default=[], metavar="NAME:BONE")
    ap.add_argument("--voxel", type=float, help="voxel size of the proxy in scene units (default: height / 180)")
    ap.add_argument("--proxy", action="store_true", help="skip the direct attempt")
    ap.add_argument("--keep-loose", action="store_true")
    a = ap.parse_args(bl.script_args())
    bl.open_file(a.input)
    arm = bl.armature(a.armature)
    bl.mute_animation(arm)
    bl.clear_pose(arm)
    rigid = dict(r.rsplit(":", 1) for r in a.rigid)
    names = a.mesh or [o.name for o in bpy.context.scene.objects if o.type == "MESH" and o.visible_get() and not o.name.startswith(("WGT", "Icosphere"))]
    meshes = [bpy.context.scene.objects[n] for n in names if n not in rigid]
    for o in meshes:
        if o.type != "MESH":
            sys.exit(f"{o.name} is not a mesh")
    todo = []
    for o in meshes:
        missing = 1.0 if a.proxy else heat(o, arm)
        print(f"{o.name}: " + ("proxy requested" if a.proxy else f"direct automatic weights leave {missing:.1%} of the vertices empty"))
        if missing > 0:
            todo.append(o)
    carried = by_proxy(todo, arm, a.voxel) if todo else {}
    for o in meshes:
        if o.name in carried:
            if not any(x.type == "ARMATURE" for x in o.modifiers):
                o.modifiers.new("Armature", "ARMATURE").object = arm
            sk, W, bones = carried[o.name]
        else:
            sk = skinlib.Skin(o, arm)
            W, bones = sk.normalised().astype(np.float64), sk.bones
        W = np.where((W >= 0.01) | (W == W.max(1, keepdims=True)), W, 0)
        n = 0
        if not a.keep_loose:
            W, n = stiffen(sk, W)
        node = np.zeros((sk.weld.max() + 1, W.shape[1]))
        np.add.at(node, sk.weld, W)
        sk.write(skinlib.limit(node, 4)[sk.weld], bones)
        print(f"{o.name}: bound, {n} small loose parts made rigid")
    for name, bone in rigid.items():
        o = bpy.context.scene.objects[name]
        if bone not in arm.data.bones:
            sys.exit(f"no bone {bone!r}")
        for g in list(o.vertex_groups):
            if g.name in arm.data.bones:
                o.vertex_groups.remove(g)
        o.vertex_groups.new(name=bone).add(list(range(len(o.data.vertices))), 1.0, "REPLACE")
        if not any(x.type == "ARMATURE" for x in o.modifiers):
            o.modifiers.new("Armature", "ARMATURE").object = arm
        print(f"{name}: rigid on {bone}")
    print("SAVED", bl.save(a.output))


if __name__ == "__main__":
    main()
