"""Stop the candy wrapper: add twist joints to a limb, split its weights over them, and wire them to the pure roll.

    blender -b --python twist_bones.py -- in.blend out.blend [--limbs forearm,upper_arm,thigh] [--count 2] [--map map.json]

Forearms take their roll from the hand (none at the elbow, all of it at the wrist). Upper arms and thighs work the other way:
the shoulder end must NOT follow the bone's own roll, so its twist joints counter-rotate and only the elbow end follows.
Drivers read the roll with Blender's swing-twist decomposition (rotation mode SWING_TWIST_Y, local space). Reading a plain
Euler Y instead picks up false roll as soon as the wrist also bends, and that is why home-made twist rigs flutter.
Thickness kept at a roll of A with N joints is about cos(A / 2N): 90 degrees over 2 joints keeps 92 %, over 3 keeps 97 %.
Drivers do not exist in game engines: bake them when exporting.
"""
import argparse
import json
import math
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
sys.dont_write_bytecode = True  # skills are installed by digest: leave no __pycache__ beside the scripts
import bpy
import numpy as np

import bl
import bonemap
import skinlib

NEXT = {"upper_arm": "forearm", "forearm": "hand", "thigh": "shin", "shin": "foot"}
FROM_CHILD = ("forearm", "shin")


def helper_name(bone, i):
    """lowerarm_l -> lowerarm_twist_01_l; the side suffix stays last so mirroring keeps working."""
    hit = re.match(r"^(.*?)([._](?:l|r|L|R|left|right|Left|Right))$", bone)
    stem, side = hit.groups() if hit else (bone, "")
    return f"{stem}_twist_{i:02d}{side}"


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("input")
    ap.add_argument("output")
    ap.add_argument("--armature")
    ap.add_argument("--map")
    ap.add_argument("--limbs", default="forearm,upper_arm")
    ap.add_argument("--count", type=int, default=2, help="twist joints per limb segment")
    a = ap.parse_args(bl.script_args())
    bl.open_file(a.input)
    arm = bl.armature(a.armature)
    m = bonemap.load(arm, a.map)
    skins = [skinlib.Skin(o, arm) for o in skinlib.meshes_of(arm)]
    H = {b.name: b.head_local.copy() for b in arm.data.bones}
    plan = []
    for limb in a.limbs.split(","):
        if limb not in NEXT:
            sys.exit(f"--limbs takes {sorted(NEXT)}")
        for s in "LR":
            bone, nxt = m[f"{limb}.{s}"], m[f"{NEXT[limb]}.{s}"]
            if m.get("twist", {}).get(bone):
                print(f"{bone} already has twist joints {m['twist'][bone]}, skipped")
                continue
            lower = limb in FROM_CHILD
            nodes = [(k / a.count if lower else (k - 1) / a.count) for k in range(1, a.count + 1)]
            plan.append((bone, nxt, lower, nodes, [helper_name(bone, k + 1) for k in range(a.count)]))

    bl.activate(arm, "EDIT")
    E = arm.data.edit_bones
    for bone, nxt, lower, nodes, names in plan:
        for t, name in zip(nodes, names):
            e, base = E.new(name), E[bone]
            e.head, e.tail, e.roll = base.head, base.tail, base.roll
            shift = (H[nxt] - H[bone]) * min(t, 0.999)
            length = (base.tail - base.head).length
            e.head = e.head + shift
            e.tail = e.head + (base.tail - base.head).normalized() * max(0.3 * length, 1e-3)
            e.parent, e.use_connect, e.use_deform = base, False, True
            e.inherit_scale = "NONE"
    bpy.ops.object.mode_set(mode="OBJECT")

    for bone, nxt, lower, nodes, names in plan:         # each vertex blends only the two nearest nodes along the bone
        for sk in skins:
            if bone not in sk.col:
                continue
            t, _ = sk.along(np.array(H[bone]), np.array(H[nxt]))
            t = np.clip(t, 0, 1)
            points = sorted([(0.0 if lower else 1.0, bone), *zip(nodes, names)])
            xs, order = [p[0] for p in points], [p[1] for p in points]
            whole = sk.W[:, sk.col[bone]].copy()
            split = np.zeros((len(t), len(order)), np.float32)
            for i, x in enumerate(xs):
                left = np.interp(t, [xs[i - 1], x], [0, 1]) if i else np.ones(len(t))
                right = np.interp(t, [x, xs[i + 1]], [1, 0]) if i + 1 < len(xs) else np.ones(len(t))
                split[:, i] = np.where(t <= x, left, right) * whole
            sk.write(split, order)

    mode = "YZX"
    for bone, nxt, lower, nodes, names in plan:
        for t, name in zip(nodes, names):
            pb = arm.pose.bones[name]
            pb.rotation_mode = mode
            pb.lock_rotation, pb.lock_location, pb.lock_scale = (True,) * 3, (True,) * 3, (True,) * 3
            d = pb.driver_add("rotation_euler", 1).driver
            d.type = "SCRIPTED"
            v = d.variables.new()
            v.name, v.type = "roll", "TRANSFORMS"
            tg = v.targets[0]
            tg.id, tg.bone_target, tg.transform_type = arm, (nxt if lower else bone), "ROT_Y"
            tg.transform_space, tg.rotation_mode = "LOCAL_SPACE", "SWING_TWIST_Y"
            d.expression = f"roll * {t if lower else t - 1:.4f}"
        m.setdefault("twist", {})[bone] = names
        print(f"{bone}: {', '.join(f'{n} at {t:.2f}' for n, t in zip(names, nodes))}")
    arm["bone_map"] = json.dumps(m)
    bl.refresh(arm)
    print("SAVED", bl.save(a.output))


if __name__ == "__main__":
    main()
