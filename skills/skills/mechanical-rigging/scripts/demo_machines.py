"""Build the practice machines used in this skill: a door, a gear train, a digger arm with hydraulics, a crank engine, a small truck, a tank track.

    blender -b --python demo_machines.py -- out_folder

Writes machines.blend (parts only, no rig, all standing at rest) and the matching spec files, ready for build_mechanism.py.
Use them to learn the spec format, or to see whether a fault is in the tool or in your model.
"""
import json
import math
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
sys.dont_write_bytecode = True  # skills are installed by digest: leave no __pycache__ beside the scripts
import bpy
import bmesh
from mathutils import Matrix, Vector

import bl

TO = {"X": Matrix.Rotation(math.pi / 2, 4, "Y"), "Y": Matrix.Rotation(-math.pi / 2, 4, "X"), "Z": Matrix.Identity(4)}


def mesh(name, build, at=(0, 0, 0)):
    bm = bmesh.new()
    build(bm)
    me = bpy.data.meshes.new(name)
    bm.to_mesh(me)
    bm.free()
    ob = bpy.data.objects.new(name, me)
    ob.data.transform(Matrix.Translation(at))            # modelled in place: origins say nothing, as in most delivered files
    bpy.context.scene.collection.objects.link(ob)
    return ob


def box(name, lo, hi):
    lo, hi = Vector(lo), Vector(hi)

    def f(bm):
        bmesh.ops.create_cube(bm, size=1.0)
        for v in bm.verts:
            v.co = [(a + b) / 2 + c * (b - a) for a, b, c in zip(lo, hi, v.co)]
    return mesh(name, f)


def rod(name, a, b, r, seg=24):
    a, b = Vector(a), Vector(b)
    R = (b - a).to_track_quat("Z", "Y").to_matrix().to_4x4()

    def f(bm):
        bmesh.ops.create_cone(bm, cap_ends=True, segments=seg, radius1=r, radius2=r, depth=(b - a).length, matrix=Matrix.Translation((a + b) / 2) @ R)
    return mesh(name, f)


def gear(name, at, axis, teeth, module, width, phase=0.0):
    """A plain spur gear: pitch radius = teeth * module / 2."""
    r = teeth * module / 2

    def f(bm):
        ring = []
        for i in range(teeth * 4):
            u = i % 4
            ang = (i // 4 + (0.0, 0.18, 0.5, 0.68)[u] - 0.09 + phase) * 2 * math.pi / teeth
            rad = r + module if u in (0, 1) else r - 1.2 * module
            ring.append((rad * math.cos(ang), rad * math.sin(ang)))
        lo = [bm.verts.new((x, y, -width / 2)) for x, y in ring]
        hi = [bm.verts.new((x, y, width / 2)) for x, y in ring]
        n = len(ring)
        bm.faces.new(lo[::-1])
        bm.faces.new(hi)
        for i in range(n):
            bm.faces.new((lo[i], lo[(i + 1) % n], hi[(i + 1) % n], hi[i]))
        bm.transform(TO[axis])
    return mesh(name, f, at)


def main():
    out = bl.script_args()[0]
    os.makedirs(out, exist_ok=True)
    bpy.ops.wm.read_factory_settings(use_empty=True)
    spec = {}
    # door in a frame, hinge on the left side
    box("Frame", (-0.6, -0.06, 0), (-0.5, 0.06, 2.1))
    box("Door", (-0.495, -0.025, 0.02), (0.4, 0.025, 2.05))
    rod("Handle", (0.32, -0.09, 1.02), (0.32, 0.09, 1.02), 0.012, 16)
    spec["door"] = {"name": "door", "root": "Frame", "parts": {
        "Door": {"parent": "Frame", "joint": "hinge", "limits": [0, 110]},
        "Handle": {"parent": "Door", "joint": "hinge", "limits": [-40, 0]}}}
    # gear train: 12 : 30 teeth, and a belt drive
    x = 3.0
    box("Plate", (x - 0.4, 0.06, 0), (x + 1.3, 0.1, 1.2))
    gear("GearSmall", (x, 0, 0.6), "Y", 12, 0.03, 0.06)
    gear("GearBig", (x + 21 * 0.03, 0, 0.6), "Y", 30, 0.03, 0.06, phase=0.5)
    rod("PulleyA", (x + 0.63, -0.10, 0.6), (x + 0.63, -0.05, 0.6), 0.12, 32)
    rod("PulleyB", (x + 1.15, -0.10, 0.6), (x + 1.15, -0.05, 0.6), 0.06, 32)
    spec["gears"] = {"name": "gears", "root": "Plate", "parts": {
        "GearSmall": {"parent": "Plate", "joint": "turn"}, "GearBig": {"parent": "Plate", "joint": "turn"},
        "PulleyA": {"parent": "GearBig", "joint": "fixed"}, "PulleyB": {"parent": "Plate", "joint": "turn"}},
        "links": [{"gears": ["GearSmall", "GearBig"]}, {"belt": ["GearBig", "PulleyB"], "radii": [0.12, 0.06]}]}
    # digger arm: boom, stick, bucket, each moved by a hydraulic cylinder
    x = 6.0
    box("Base", (x - 0.4, -0.3, 0), (x + 0.4, 0.3, 0.6))
    rod("Boom", (x + 0.2, 0, 0.7), (x + 1.6, 0, 2.0), 0.09, 12)
    rod("Stick", (x + 1.6, 0, 2.0), (x + 2.7, 0, 1.4), 0.07, 12)
    box("Bucket", (x + 2.6, -0.2, 0.95), (x + 3.0, 0.2, 1.4))
    rod("BoomCylinder", (x + 0.35, 0.16, 0.45), (x + 0.75, 0.16, 0.95), 0.06, 16)
    rod("BoomRod", (x + 0.6, 0.16, 0.7625), (x + 0.95, 0.16, 1.2), 0.035, 16)
    spec["digger"] = {"name": "digger", "root": "Base", "parts": {
        "Boom": {"parent": "Base", "joint": "hinge", "at": [x + 0.2, 0, 0.7], "axis": [0, -1, 0], "limits": [-25, 35]},
        "Stick": {"parent": "Boom", "joint": "hinge", "at": [x + 1.6, 0, 2.0], "axis": [0, -1, 0], "limits": [-60, 40]},
        "Bucket": {"parent": "Stick", "joint": "hinge", "at": [x + 2.7, 0, 1.4], "axis": [0, -1, 0], "limits": [-80, 45]},
        "BoomCylinder": {"parent": "Base"}, "BoomRod": {"parent": "Boom"}},
        "links": [{"piston": ["BoomCylinder", "BoomRod"], "at": [[x + 0.35, 0.16, 0.45], [x + 0.95, 0.16, 1.2]]},
                  {"arm": ["Boom", "Stick"], "tip": [x + 2.7, 0, 1.4], "name": "reach"}]}
    # crank engine
    x = 11.0
    box("Block", (x - 0.3, 0.1, 0), (x + 0.3, 0.16, 1.6))
    rod("Crank", (x, -0.02, 0.4), (x, 0.06, 0.4), 0.2, 32)
    rod("ConRod", (x, -0.05, 0.52), (x, -0.05, 1.02), 0.025, 12)
    box("Piston", (x - 0.12, -0.12, 0.95), (x + 0.12, 0.05, 1.15))
    spec["engine"] = {"name": "engine", "root": "Block", "parts": {
        "Crank": {"parent": "Block", "joint": "turn"},
        "ConRod": {"parent": "Block"}, "Piston": {"parent": "Block", "joint": "slider", "axis": [0, 0, 1]}},
        "links": [{"crank": ["Crank", "ConRod", "Piston"], "pin": [x, -0.05, 0.52], "wrist": [x, -0.05, 1.02]}]}
    # a small truck that faces -Y
    x = 15.0
    box("Chassis", (x - 0.7, -1.7, 0.45), (x + 0.7, 1.7, 1.5))
    for n, sx, sy in (("WheelFL", 1, -1.1), ("WheelFR", -1, -1.1), ("WheelRL", 1, 1.1), ("WheelRR", -1, 1.1)):
        rod(n, (x + sx * 0.62, sy, 0.35), (x + sx * 0.82, sy, 0.35), 0.35, 40)
    rod("SteeringWheel", (x + 0.35, -0.72, 1.62), (x + 0.35, -0.70, 1.65), 0.16, 24)
    spec["truck"] = {"name": "truck", "root": "Chassis", "forward": [0, -1, 0], "parts": {
        **{w: {"parent": "Chassis", "joint": "wheel", "travel": [-0.08, 0.1]} for w in ("WheelFL", "WheelFR", "WheelRL", "WheelRR")},
        "SteeringWheel": {"parent": "Chassis", "joint": "turn"}},
        "links": [{"steer": ["WheelFL", "WheelFR"], "rear": ["WheelRL", "WheelRR"], "max": 35, "wheel": "SteeringWheel", "ratio": 10}]}
    # tank track round three wheels
    x = 20.0
    box("Hull", (x - 0.3, 0.2, 0.5), (x + 0.3, 2.8, 1.1))
    for n, y, z, r in (("Sprocket", 0.4, 0.55, 0.28), ("Roller", 1.5, 0.3, 0.26), ("Idler", 2.6, 0.55, 0.28)):
        rod(n, (x - 0.45, y, z), (x - 0.35, y, z), r, 32)
    box("Link", (x - 0.5, -0.05, -0.02), (x - 0.3, 0.05, 0.02))
    spec["track"] = {"name": "track", "root": "Hull", "forward": [0, -1, 0], "parts": {w: {"parent": "Hull", "joint": "turn"} for w in ("Sprocket", "Roller", "Idler")},
                     "links": [{"track": "Link", "around": ["Sprocket", "Roller", "Idler"], "thickness": 0.02}]}
    for n, s in spec.items():
        with open(os.path.join(out, n + ".json"), "w", encoding="utf-8") as f:
            json.dump(s, f, indent=1)
    bl.save(os.path.join(out, "machines.blend"))
    print(f"SAVED {out}/machines.blend and {', '.join(k + '.json' for k in spec)}")


if __name__ == "__main__":
    main()
