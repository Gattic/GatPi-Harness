"""Put knees and elbows into the plane they should fold in, before any control or animation is built on them.

    blender -b --python fix_joints.py -- char.(blend|glb|fbx) out.blend [--prebend 2.0] [--dry] [--map map.json]

Every IK solver, pole vector and auto-roll reads the fold direction from the rest pose: from the centimetre or two by which the
knee stands off the line hip-ankle. Automatic fitting places joints in the middle of the flesh, which easily puts that
offset sideways, and the leg then folds 20 or 40 degrees out of the line of the foot. Only the sideways part of that offset is taken out:
  knees    straight ahead over the toe joint;   elbows  opposite the inside of the arm, taken from the hand when it is known
A limb with less than --prebend degrees gets that much, so a solver never starts from a dead-straight chain. The mesh and its
weights are untouched, joints move by a centimetre or two at most, bone directions follow. Do it before retargeting or animating: afterwards the
existing motion was made for the old joints.
"""
import argparse
import math
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
sys.dont_write_bytecode = True  # skills are installed by digest: leave no __pycache__ beside the scripts
import bpy
from mathutils import Vector

import bl
import bonemap


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("file")
    ap.add_argument("out", nargs="?")
    ap.add_argument("--armature")
    ap.add_argument("--map")
    ap.add_argument("--prebend", type=float, default=2.0, help="least rest bend in degrees")
    ap.add_argument("--within", type=float, default=5.0, help="leave planes alone that are this close (degrees)")
    ap.add_argument("--dry", action="store_true", help="only report")
    a = ap.parse_args(bl.script_args())
    bl.open_file(a.file)
    arm = bl.armature(a.armature)
    m = bonemap.load(arm, a.map)
    H = lambda r: bl.rest_head(arm, bonemap.flat(m)[r])
    f = bonemap.flat(m)
    up = Vector((0, 0, 1))
    left = H("thigh.L") - H("thigh.R")
    left = (left - up * left.dot(up)).normalized()
    fwd = left.cross(up)
    moves = {}
    for s in "LR":
        ball = H(f"toe.{s}") if f"toe.{s}" in f else bl.rest_tail(arm, f[f"foot.{s}"])
        ahead = ball - H(f"foot.{s}")
        ahead = (ahead - up * ahead.dot(up)).normalized()
        roots = [H(f"{x}.0.{s}") for x in ("index", "pinky", "ring", "middle") if f"{x}.0.{s}" in f]
        for what, (A, B, C), aim in (("knee", ("thigh", "shin", "foot"), ahead), ("elbow", ("upper_arm", "forearm", "hand"), None)):
            p, q, r = (H(f"{x}.{s}") for x in (A, B, C))
            axis = (r - p).normalized()
            if aim is None:
                # with the arm out and the palm down the elbow points back; turning the whole arm turns both
                aim = -fwd
                if len(roots) >= 2:
                    across = roots[0] - roots[1]                             # little finger towards index: the thumb side
                    thumb_side = (across - axis * across.dot(axis)).normalized()
                    aim = -thumb_side if thumb_side.dot(fwd) > 0.3 else -fwd
            aim = (aim - axis * aim.dot(axis)).normalized()
            foot_of = p + axis * (q - p).dot(axis)
            off = q - foot_of
            l1, l2 = (q - p).length, (r - q).length
            bend = 180 - math.degrees((p - q).angle(r - q))
            turn = math.degrees(off.angle(aim)) if off.length > 1e-5 * (l1 + l2) else 180.0
            free = 5.0 if what == "knee" else 25.0                           # elbows vary with the shoulder, knees do not
            depth = max(off.dot(aim), math.radians(a.prebend) * l1 * l2 / (l1 + l2))
            if turn <= max(a.within, free) and bend >= a.prebend - 0.05:
                print(f"ok    {what}.{s}: bent {bend:.1f} deg, folds {turn:.0f} deg from where it should")
                continue
            new = foot_of + aim * depth
            print(f"MOVE  {what}.{s}: bent {bend:.1f} deg, folds {turn:.0f} deg from where it should -> joint moves {(new - q).length:.4f} units "
                  f"({(new - q).length / (l1 + l2):.2%} of the limb)")
            moves[f[f"{B}.{s}"]] = (q, new)
    if a.dry or not a.out:
        return
    if moves:
        bl.activate(arm, "EDIT")
        mirror, arm.data.use_mirror_x = arm.data.use_mirror_x, False
        eb = arm.data.edit_bones
        inv = arm.matrix_world.inverted()
        near = 1e-4 * (bl.rest_head(arm, m["head"]) - H("foot.L")).length
        z = {b.name: b.z_axis.copy() for b in eb}
        touched = set()
        for q, new in moves.values():
            old, to = inv @ q, inv @ new
            near_local = near / arm.matrix_world.to_scale().x
            for b in eb:                                                     # every bone end that shares the joint moves with it
                if (b.head - old).length < near_local:
                    b.head = to
                    touched.add(b.name)
                if (b.tail - old).length < near_local:
                    b.tail = to
                    touched.add(b.name)
        for n in touched:
            eb[n].align_roll(z[n])
        arm.data.use_mirror_x = mirror
        bpy.ops.object.mode_set(mode="OBJECT")
    bl.save(a.out)
    print(f"SAVED {a.out}: {len(moves)} joints moved")


if __name__ == "__main__":
    main()
