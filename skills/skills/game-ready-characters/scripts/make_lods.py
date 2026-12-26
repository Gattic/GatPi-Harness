"""Lower-detail versions of a skinned character that still bend, with switch distances taken from measured error.

    blender -b --python make_lods.py -- game.blend --out lods.blend [--ratios 0.5,0.25,0.1] [--glb-prefix out/char]
        [--drop-joints finger,twist | none] [--protect 0.7] [--screen 1080] [--report r.json]

A blind Decimate eats the loops at elbows and knees first, because they are flat at rest. Here the reduction is steered: joints that
fold, and the head, are protected by a weight map, flat and rigid regions pay. Each level keeps the skeleton, gets clean weights
(4 influences, 1 from the last level), and from the second level on finger and twist joints hand their skin to the bone above.
Then every level is posed with the character's own clips and compared with the full mesh, surface to surface, both ways. The result is
the height in pixels at which the difference drops under one pixel: that is where the level may take over, not at a fixed percentage.
"""
import argparse
import math
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
sys.dont_write_bytecode = True  # skills are installed by digest: leave no __pycache__ beside the scripts
import bpy
import numpy as np
from mathutils.bvhtree import BVHTree

import bl
import bonemap


def tris(ob):
    ob.data.calc_loop_triangles()
    return len(ob.data.loop_triangles)


def surface(ob):
    dg = bpy.context.evaluated_depsgraph_get()
    e = ob.evaluated_get(dg)
    me = e.to_mesh()
    me.calc_loop_triangles()
    v = np.empty(len(me.vertices) * 3, np.float32)
    me.vertices.foreach_get("co", v)
    f = np.empty(len(me.loop_triangles) * 3, np.int32)
    me.loop_triangles.foreach_get("vertices", f)
    e.to_mesh_clear()
    M = np.array(e.matrix_world)
    return v.reshape(-1, 3) @ M[:3, :3].T + M[:3, 3], f.reshape(-1, 3)


def gap(a, b):
    """99th percentile (by area) and largest distance between two surfaces, both ways."""
    out = []
    for (va, fa), (vb, fb) in ((a, b), (b, a)):
        tree = BVHTree.FromPolygons(vb.tolist(), fb.tolist())
        # points spread evenly over the area: by vertices, two dense hands would outvote the whole body
        t = va[fa]
        area = np.linalg.norm(np.cross(t[:, 1] - t[:, 0], t[:, 2] - t[:, 0]), axis=1)
        rng = np.random.default_rng(1)
        pick = rng.choice(len(fa), 5000, p=area / area.sum())
        u, v = rng.random((2, 5000, 1))
        u, v = np.where(u + v > 1, 1 - u, u), np.where(u + v > 1, 1 - v, v)
        pts = t[pick, 0] + u * (t[pick, 1] - t[pick, 0]) + v * (t[pick, 2] - t[pick, 0])
        out.append(np.array([tree.find_nearest(p)[3] for p in pts.tolist()]))
    d = np.concatenate(out)
    return float(np.percentile(d, 99)), float(d.max())


def importance(ob, arm, m, flat, floor):
    """0 where detail may go, 1 where it must stay: skin near folding joints, the face, thin parts such as fingers."""
    n = len(ob.data.vertices)
    keep = np.zeros(n)
    if not m:
        return keep + 0.5
    M = np.array(ob.matrix_world)
    V = np.empty(n * 3, np.float32)
    ob.data.vertices.foreach_get("co", V)
    V = V.reshape(-1, 3) @ M[:3, :3].T + M[:3, 3]
    H = {r: np.array(bl.rest_head(arm, b)) for r, b in flat.items()}
    tall = max(np.ptp(V[:, 2]), 1e-6)
    for s in "LR":
        for j, reach, w in ((f"forearm.{s}", 0.045, 1.0), (f"shin.{s}", 0.06, 1.0), (f"upper_arm.{s}", 0.07, 0.8), (f"thigh.{s}", 0.09, 0.8), (f"hand.{s}", 0.03, 0.7), (f"foot.{s}", 0.04, 0.6)):
            if j in H:
                d = np.linalg.norm(V - H[j], axis=1) / (reach * tall)
                keep = np.maximum(keep, w * np.clip(1.6 - d, 0, 1))
    g = ob.vertex_groups.get(flat.get("head", ""))
    if g:
        head = np.array([sum(x.weight for x in v.groups if x.group == g.index) for v in ob.data.vertices])
        fwd = np.cross(H["thigh.L"] - H["thigh.R"], [0, 0, 1.0])
        fwd /= np.linalg.norm(fwd)
        face = np.clip((V - H["head"]) @ fwd / (0.04 * tall), 0, 1)
        keep = np.maximum(keep, 0.9 * head * face)
    return np.maximum(keep, floor)


def clean_weights(ob, limit, heir):
    names = {g.index: g.name for g in ob.vertex_groups}
    rows = []
    for v in ob.data.vertices:
        w = {}
        for g in v.groups:
            b = names[g.group]
            b = heir.get(b, b)
            w[b] = w.get(b, 0) + g.weight
        top = sorted(((x, b) for b, x in w.items() if x > 1e-4), reverse=True)[:limit]
        t = sum(x for x, _ in top)
        rows.append([(b, x / t) for x, b in top] if t else [])
    ob.vertex_groups.clear()
    groups = {}
    for i, r in enumerate(rows):
        for b, x in r:
            if b not in groups:
                groups[b] = ob.vertex_groups.new(name=b)
            groups[b].add([i], x, "REPLACE")
    return sum(not r for r in rows)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("file")
    ap.add_argument("--out", required=True)
    ap.add_argument("--ratios", default="0.5,0.25,0.1", help="triangles of LOD1, LOD2 ... as shares of the full mesh")
    ap.add_argument("--glb-prefix", help="also write PREFIX_LOD0.glb, PREFIX_LOD1.glb ...")
    ap.add_argument("--drop-joints", default="finger,twist", help="from LOD2 on; 'none' keeps all")
    ap.add_argument("--protect", type=float, default=0.7, help="0 plain decimate, 1 joints and face lose almost nothing")
    ap.add_argument("--screen", type=int, default=1080)
    ap.add_argument("--armature")
    ap.add_argument("--map")
    ap.add_argument("--report")
    a = ap.parse_args(bl.script_args())
    bl.open_file(a.file)
    arm = bl.armature(a.armature)
    try:
        m = bonemap.load(arm, a.map)
        flat = bonemap.flat(m)
    except (SystemExit, ValueError):
        m, flat = None, {}
        print("NOTE not a humanoid: joints are not protected by name, only evenly")
    full = bl.skinned_meshes(arm)
    if not full:
        sys.exit("STOP: nothing is skinned to this armature")
    height = np.ptp(np.concatenate([surface(o)[0] for o in full])[:, 2])
    ratios = [float(x) for x in a.ratios.split(",")]
    P = {b.name: b.parent.name if b.parent else None for b in arm.data.bones}

    def heirs(kinds):
        out = {}
        hands = {flat.get("hand.L"), flat.get("hand.R")} - {None}
        for b in P:
            up = [P[b]]
            while up[-1]:
                up.append(P[up[-1]])
            finger = "finger" in kinds and next((u for u in up if u in hands), None)
            twist = "twist" in kinds and re.search(r"twist|roll|\.\d{3}$", b, re.I) and P[b] and b not in flat.values()
            if finger:
                out[b] = finger
            elif twist:
                out[b] = P[b]
        for k in out:                                   # an heir may itself be dropped
            while out[k] in out:
                out[k] = out[out[k]]
        return out

    kinds = [] if a.drop_joints == "none" else a.drop_joints.split(",")
    base = sum(tris(o) for o in full)
    for o in full:
        o.name = re.sub(r"_LOD\d$", "", o.name) + "_LOD0"
    levels = [(1.0, full)]
    for k, ratio in enumerate(ratios, 1):
        made = []
        for o in full:
            c = o.copy()
            c.data = o.data.copy()
            c.name = o.name[:-1] + str(k)
            bpy.context.scene.collection.objects.link(c)
            if c.data.shape_keys:
                c.shape_key_clear()                      # correctives are for close-ups; Decimate cannot run beside them
            if c.animation_data:
                c.animation_data_clear()
            keep = importance(c, arm, m, flat, 0.0)
            g = c.vertex_groups.new(name="_keep")
            for i, x in enumerate(keep):
                g.add([i], float(1 - a.protect * x), "REPLACE")
            want = max(8, round(tris(o) * ratio))
            mod = c.modifiers.new("lod", "DECIMATE")
            mod.vertex_group, mod.vertex_group_factor = "_keep", 10.0
            bpy.context.view_layer.objects.active = c
            while c.modifiers[0] != mod:
                bl.activate(c)
                bpy.ops.object.modifier_move_up(modifier=mod.name)
            lo, hi = 0.0, 1.0                            # with a weight map the ratio is only a wish: search for the one that gives the count
            for _ in range(9):
                mod.ratio = (lo + hi) / 2
                for x in c.modifiers:
                    x.show_viewport = x == mod
                bl.refresh(c)
                n = len(surface(c)[1])
                lo, hi = (mod.ratio, hi) if n < want else (lo, mod.ratio)
            for x in c.modifiers:
                x.show_viewport = True
            bl.activate(c)
            bpy.ops.object.modifier_apply(modifier=mod.name)
            c.data.validate()                            # collapsing can leave doubled faces, which exporters refuse
            c.vertex_groups.remove(c.vertex_groups["_keep"])
            bare = clean_weights(c, 1 if ratio <= 0.05 else 2 if ratio <= 0.12 else 4, heirs(kinds) if k >= 2 else {})
            if bare:
                print(f"  STOP {c.name}: {bare} vertices lost all weight")
            made.append(c)
        levels.append((ratio, made))

    # ---- how different do they look while moving?
    poses, ad = [("rest", None)], arm.animation_data
    acts = {}
    if ad:
        for t in ad.nla_tracks:
            for s in t.strips:
                acts[t.name] = s.action
        for t in ad.nla_tracks:
            t.mute = True
        if ad.action:
            acts[ad.action.name] = ad.action
    for name, act in list(acts.items())[:6]:
        lo_, hi_ = act.frame_range
        poses += [(act, lo_ + (hi_ - lo_) * u) for u in (0.0, 0.3, 0.6)]
    report, worst = [], [(0.0, 0.0)] * len(levels)
    for act, f in poses:
        if f is None:
            arm.data.pose_position = "REST"
            bl.refresh(arm)
        else:
            arm.data.pose_position = "POSE"
            bl.assign_action(arm, act)
            bl.set_frame(f)
        ref = [surface(o) for o in full]
        for i, (_, obs) in enumerate(levels[1:], 1):
            for o, r in zip(obs, ref):
                p99, mx = gap(surface(o), r)
                worst[i] = (max(worst[i][0], p99), max(worst[i][1], mx))
    arm.data.pose_position = "POSE"
    if ad:
        ad.action = None
        for t in ad.nla_tracks:
            t.mute = False
    drop = heirs(kinds)
    print(f"\n{'level':6s} {'triangles':>10s} {'joints':>7s} {'error':>9s} {'worst':>9s}   use it when the character is smaller than")
    used0 = len({g.name for o in full for g in o.vertex_groups})
    for i, (ratio, obs) in enumerate(levels):
        n = sum(tris(o) for o in obs)
        j = len({g.name for o in obs for g in o.vertex_groups})
        e, mx = worst[i][0] / height, worst[i][1] / height
        px = math.inf if e == 0 else 1.0 / e
        row = {"level": i, "triangles": n, "share": n / base, "joints": j, "error": e, "worst": mx, "below_pixels": px if i else None, "screen_share": min(1.0, px / a.screen) if i else 1.0}
        report.append(row)
        print(f"LOD{i:<3d} {n:10d} {j:7d} {e:9.2%} {mx:9.2%}   " + ("-" if i == 0 else f"{px:.0f} px tall ({row['screen_share']:.0%} of a {a.screen} px screen)"))
    if any(worst[i][0] / height > 0.02 for i in range(1, len(levels) - 1)):
        print("NOTE a middle level is off by more than 2 % of height. Raise its ratio or --protect, or model that level by hand")
    if len(poses) == 1:
        print("NOTE no clips in the file: compared at rest only, which flatters every level. Bake a few clips in first")
    if drop:
        print(f"NOTE from LOD2 on {len(drop)} finger and twist joints move no skin any more: the engine can leave them out of those levels")
    for k, (_, obs) in enumerate(levels):
        for o in obs:
            o.hide_render = o.hide_viewport = False
    bl.set_frame(bpy.context.scene.frame_start)
    bl.save(a.out)
    print("SAVED " + a.out)
    if a.glb_prefix:
        os.makedirs(os.path.dirname(os.path.abspath(a.glb_prefix)), exist_ok=True)
        for k, (_, obs) in enumerate(levels):
            bpy.ops.object.select_all(action="DESELECT")
            for o in [arm, *obs]:
                o.select_set(True)
            bpy.ops.export_scene.gltf(filepath=os.path.abspath(f"{a.glb_prefix}_LOD{k}.glb"), export_format="GLB", use_selection=True, export_animations=False, export_rest_position_armature=True)
        print(f"SAVED {a.glb_prefix}_LOD0..{len(levels) - 1}.glb (meshes and skeleton, clips stay in the main file)")
    if a.report:
        bl.write_json(a.report, report)


if __name__ == "__main__":
    main()
