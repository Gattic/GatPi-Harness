"""Turn a pose table into clean, editable keys on a control rig made by build_control_rig.py (character-rigging skill).

    blender -b --python animate.py -- rig.blend out.blend performance.json [--action NAME]

You describe poses by where things POINT, not by Euler angles from an unknown rest pose, so a table works on a T-pose and an
A-pose rig alike and can be mirrored. Only the poses get keys: a dozen per control, not one per frame, so an animator can
still change the timing by sliding a column of keys.

{
 "fps": 24, "loop": false,
 "switch": {"ik_arm.R": 0, "ik_leg.L": 1, "head_free": 0},          rig settings, keyed on the first pose
 "lag": {"forearm.fk.R": 1, "hand.fk.R": 2, "spine": 1},             shift these controls' keys later, in frames (overlap)
 "keys": [
  {"frame": 1, "name": "guard", "ease": "smooth", "pose": {
     "torso":          {"loc": [0, 0, -4], "turn": 15, "lean": 5, "tilt": 0},
     "chest":          {"turn": -10, "lean": 4},
     "head":           {"turn": -5, "nod": 3},
     "upper_arm.fk.R": {"aim": [0.35, 0.2, -1], "fold": [0, 1, 0.4]},
     "forearm.fk.R":   {"bend": 110},
     "hand.fk.R":      {"aim": [-0.2, 0.7, 0.6], "palm": [-1, 0, 0]},
     "fist.R": 80,
     "foot.ik.L":      {"loc": [4, 14, 0], "turn": 10}, "foot.roll.R": {"heel": 25} }},
  {"frame": 7, "name": "hit", "like": "guard", "pose": {...}},         start from another key instead of the previous one
  {"frame": 12, "name": "guard2", "mirror": "guard"}                    the same pose with left and right exchanged
 ]}

Directions are [out, forward, up]: out is away from the body for a sided control, the character's left for a central one.
They are read in the chest's frame (arms) or the hips' frame (legs), so they survive a leaning torso; add "space": "world"
for a direction in the room. loc is [left, forward, up] from the rest position, in percent of the ankle-to-head height
(for a sided control, out instead of left).
  aim    where the bone points          fold  the way its elbow or knee closes        palm  where the palm faces
  bend   hinge angle of forearm / shin  turn  yaw toward the character's left         lean  forward     tilt  toward the left
  nod    head forward                   heel / toe  foot roll: heel up, toes up       bank  onto the outer edge
A bare number on a finger or fist control is its curl. {"rot": [x, y, z]} sets raw degrees, +X folding the joint.
A control you leave out keeps its last value. "rest" as a value returns it to zero.
"at": {"hand.fk.R": 2} on a key shifts just those controls on just that key.
ease of the move that LEAVES a key (one word, or per control: {"": "smooth", "foot.ik.L": "linear"}): smooth (default), accelerate (slow start, arrives at full speed: hits),
decelerate (leaves at full speed: releases, recoveries), linear, hold (stepped), snap (later and harder than accelerate),
rise and fall (the two halves of free flight, an exact parabola: use both on the torso and the feet of a jump).
"""
import argparse
import json
import math
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
sys.dont_write_bytecode = True  # skills are installed by digest: leave no __pycache__ beside the scripts
import bpy
from mathutils import Euler, Matrix, Vector

import bl
import bonemap

ORDER = ["root", "torso", "hips", "chest", "spine", "neck", "head", "clavicle", "upper_arm", "forearm", "hand", "elbow", "thigh", "shin",
         "foot", "toe", "knee", "fist", "thumb", "index", "middle", "ring", "pinky"]
EASES = {"smooth": ("BEZIER", "AUTO"), "accelerate": ("CUBIC", "EASE_IN"), "decelerate": ("CUBIC", "EASE_OUT"), "linear": ("LINEAR", "AUTO"),
         "hold": ("CONSTANT", "AUTO"), "snap": ("QUINT", "EASE_IN"),
         "rise": ("QUAD", "EASE_OUT"), "fall": ("QUAD", "EASE_IN")}


def swap(name):
    return name[:-1] + {"L": "R", "R": "L"}[name[-1]] if name.endswith((".L", ".R")) else name


class Performer:
    def __init__(self, arm):
        if "control_rig" not in arm:
            sys.exit(f"{arm.name} has no control rig from build_control_rig.py. Build one, or key your own rig's controls directly.")
        self.arm, self.P, self.B = arm, arm.pose.bones, arm.data.bones
        self.m = m = bonemap.load(arm)
        inv = arm.matrix_world.inverted().to_3x3()
        self.up = (inv @ Vector((0, 0, 1))).normalized()
        left = self.B[m["thigh.L"]].head_local - self.B[m["thigh.R"]].head_local
        self.left = (left - self.up * left.dot(self.up)).normalized()
        self.fwd = self.left.cross(self.up).normalized()
        self.height = (self.B[m["head"]].head_local - self.B[m["foot.L"]].head_local).dot(self.up)
        self.leg = sum((self.B[m[a]].head_local - self.B[m[b]].head_local).length for a, b in (("thigh.L", "shin.L"), ("shin.L", "foot.L")))
        self.solver = [n for n in self.P.keys() if n.startswith("MCH-")]
        self.controls = [n for n in self.P.keys() if n.startswith("CTL-") and n != "CTL-settings"]
        self.basis = Matrix((self.left, self.fwd, self.up)).transposed()

    def ctl(self, name):
        full = name if name.startswith("CTL-") else f"CTL-{name}"
        if full not in self.P:
            sys.exit(f"No control {name!r}. Controls: {sorted(c[4:] for c in self.controls)}")
        return full

    def frame_of(self, name, space):
        """Rotation taking [left, forward, up] to armature space, carried by the chest or hips."""
        if space == "world":
            return self.basis
        key = name[4:]
        bone = self.m["hips"] if key.startswith(("thigh", "shin", "foot", "toe", "knee")) else (self.m["spine"] or [self.m["hips"]])[-1]
        return (self.P[bone].matrix @ self.B[bone].matrix_local.inverted()).to_3x3() @ self.basis

    def direction(self, name, v, space):
        v = Vector(v)
        if name.endswith(".R"):
            v.x = -v.x
        return (self.frame_of(name, space) @ v).normalized()

    def orient(self, name, y, z):
        """Point the control's Y along y with Z as close to z as possible (Z is the folding / palm direction)."""
        z = z - y * z.dot(y)
        if z.length < 1e-4:
            z = self.P[name].matrix.to_3x3().col[2]
            z = z - y * z.dot(y)
        z.normalize()
        rot = Matrix((y.cross(z), y, z)).transposed()
        pb = self.P[name]
        pb.matrix = Matrix.Translation(pb.matrix.translation) @ rot.to_4x4()
        bl.refresh(self.arm)

    def heading(self, turn=0, lean=0, tilt=0):
        """Rotation in armature space: lean and tilt first, then turn, so 'lean' is always toward where the body faces."""
        r = lambda axis, deg: Matrix.Rotation(math.radians(deg), 3, axis)
        return r(self.up, turn) @ r(self.left, lean) @ r(-self.fwd, tilt)

    def set(self, name, spec):
        name = self.ctl(name)
        pb = self.P[name]
        side = -1 if name.endswith(".R") else 1
        if spec == "rest":
            pb.location, pb.rotation_euler = (0, 0, 0), (0, 0, 0)
            bl.refresh(self.arm)
            return
        if isinstance(spec, (int, float)):
            spec = {"rot": [spec, 0, 0]}
        elif isinstance(spec, list):
            spec = {"rot": spec}
        known = {"rot", "loc", "aim", "fold", "palm", "bend", "turn", "lean", "tilt", "nod", "heel", "toe", "bank", "space", "side", "twist"}
        if set(spec) - known:
            sys.exit(f"{name[4:]}: unknown {sorted(set(spec) - known)}; use {sorted(known)}")
        space = spec.get("space", "body")
        if "rot" in spec:
            pb.rotation_euler = [math.radians(x) for x in spec["rot"]]
        if name.startswith("CTL-foot.roll"):
            if "heel" in spec or "toe" in spec:
                pb.rotation_euler.x = math.radians(spec.get("toe", 0) - spec.get("heel", 0))
            if "bank" in spec:                          # +Y rolls toward the character's right; outer is right only for the right foot
                pb.rotation_euler.y = math.radians(-side * spec["bank"])
            if "turn" in spec:
                pb.rotation_euler.z = math.radians(spec["turn"] * side)
        elif {"turn", "lean", "tilt", "nod"} & set(spec):
            t, l, k = spec.get("turn", 0) * side, spec.get("lean", spec.get("nod", 0)), spec.get("tilt", 0) * side
            rest = self.B[name].matrix_local.to_3x3()
            world = self.heading(t, l, k)
            if pb.parent and not name.startswith(("CTL-torso", "CTL-root", "CTL-foot")):
                carried = (pb.parent.matrix @ self.B[pb.parent.name].matrix_local.inverted()).to_3x3()
                world = carried @ world                 # relative to what carries it: a head turn is a turn on the neck
            pb.matrix = Matrix.Translation(pb.matrix.translation) @ (world @ rest).to_4x4()
        if "loc" in spec:
            off = Vector((spec["loc"][0] * side, spec["loc"][1], spec["loc"][2])) * self.height / 100
            rest = self.B[name].matrix_local
            pb.location = rest.to_3x3().inverted() @ (self.basis @ off)
        if "bend" in spec:
            pb.rotation_euler = (math.radians(spec["bend"]), 0, 0)
            if "side" in spec or "twist" in spec:
                pb.rotation_euler = [math.radians(x) for x in (spec["bend"], spec.get("twist", 0), spec.get("side", 0))]
        bl.refresh(self.arm)
        if "aim" in spec:
            y = self.direction(name, spec["aim"], space)
            ref = spec.get("fold") or spec.get("palm")
            z = self.direction(name, ref, space) if ref else pb.matrix.to_3x3().col[2]
            self.orient(name, y, z)
        elif "palm" in spec:
            self.orient(name, pb.matrix.to_3x3().col[1].normalized(), self.direction(name, spec["palm"], space))

    def read(self):
        return {c: (tuple(self.P[c].location), tuple(self.P[c].rotation_euler)) for c in self.controls}

    def write(self, state):
        for c, (loc, rot) in state.items():
            self.P[c].location, self.P[c].rotation_euler = loc, rot
        bl.refresh(self.arm)

    def neutral(self):
        bl.clear_pose(self.arm, keep=self.solver)
        return self.read()


def rank(name):
    n = name[4:] if name.startswith("CTL-") else name
    return next((i for i, k in enumerate(ORDER) if n.startswith(k)), 99), n


def mirror_pose(pose):
    """Exchange sides. Sided entries already mean 'outward', so only the central ones change sign."""
    out = {}
    for name, spec in pose.items():
        if not name.endswith((".L", ".R")) and isinstance(spec, dict):
            spec = {k: (-v if k in ("turn", "tilt") else [-v[0], *v[1:]] if k in ("loc", "aim", "fold", "palm") else
                        [v[0], -v[1], -v[2]] if k == "rot" else v) for k, v in spec.items()}
        out[swap(name)] = spec
    return out


def resolve(who, table):
    """Solve every pose on the rig. Returns [(frame, name, ease per control, state, shifts, controls to key or all)]."""
    states, full, out = {}, {}, []
    last_pose = {}
    for k in table["keys"]:
        name = k.get("name", f"f{k['frame']}")
        base = dict(full[k["like"]]) if "like" in k else dict(last_pose)
        if "mirror" in k:
            base = mirror_pose(full[k["mirror"]])
        base.update(k.get("pose", {}))
        who.neutral()
        for c in sorted(base, key=rank):                # parents first: a direction is solved on the body as it already stands
            who.set(c, base[c])
        full[name], last_pose = base, base
        ease = k.get("ease", "smooth")
        out.append((float(k["frame"]), name, ease if isinstance(ease, dict) else {"": ease}, who.read(), k.get("at", {}), set(k.get("only", []))))
    return out


def longest(table, control, default):
    """The entry whose name is the longest prefix of this control ('' is the fallback)."""
    hits = [k for k in table if control[4:].startswith(k)]
    return table[max(hits, key=len)] if hits else default


def key_performance(who, solved, table, action_name):
    arm, P = who.arm, who.P
    loop, lags = table.get("loop", False), table.get("lag", {})
    act = bpy.data.actions.new(action_name)
    act.use_fake_user = True
    bl.assign_action(arm, act)
    settings = P["CTL-settings"]
    for k, v in table.get("switch", {}).items():
        if k not in settings:
            sys.exit(f"no setting {k!r}; use {sorted(settings.keys())}")
        settings[k] = type(settings[k])(v)
        settings.keyframe_insert(f'["{k}"]', frame=solved[0][0], group="settings")
    first, final = solved[0][0], solved[-1][0]
    moved, eases = [], {}
    for c in who.controls:
        mine = [s for s in solved if not s[5] or any(c[4:].startswith(o) for o in s[5])]
        if not mine:
            continue
        live = [[max(abs(s[3][c][part][i]) for s in mine) > 1e-6 for i in range(3)] for part in (0, 1)]
        if not any(live[0] + live[1]):
            continue
        moved.append(c)
        pb, previous = P[c], None
        for f, _, ease, state, shifts, _ in mine:
            e = Euler(state[c][1], pb.rotation_mode)
            if previous is not None:
                e.make_compatible(previous)             # the short way round: no 350 degree unwinding between two poses
            pb.location, pb.rotation_euler = state[c][0], e
            previous = e
            # lagging the ends of a one-shot would leave its first pose half formed, so those stay put
            at = f + (longest(lags, c, 0) if loop or f not in (first, final) else 0) + longest(shifts, c, 0)
            if any(live[0]):
                pb.keyframe_insert("location", frame=at, group=c)
            if any(live[1]):
                pb.keyframe_insert("rotation_euler", frame=at, group=c)
            eases[c, round(at, 2)] = longest(ease, c, "smooth")
    curves = bl.fcurves(arm)
    for fc in curves:
        owner = fc.data_path.split('"')[1]
        for kp in fc.keyframe_points:
            ease = "hold" if owner == "CTL-settings" else eases.get((owner, round(kp.co.x, 2)), "smooth")
            if ease not in EASES:
                sys.exit(f"unknown ease {ease!r}; use {sorted(EASES)}")
            kp.interpolation, kp.easing = EASES[ease]
            kp.handle_left_type = kp.handle_right_type = "AUTO_CLAMPED"
        if loop and owner != "CTL-settings":            # a cycle repeats the span between ITS first and last key
            head, tail = fc.keyframe_points[0], fc.keyframe_points[-1]
            if tail.co.x - head.co.x < final - first - 1e-3:
                x, y, inter, ez = head.co.x, head.co.y, head.interpolation, head.easing
                k = fc.keyframe_points.insert(x + final - first, y)
                k.interpolation, k.easing = inter, ez
                k.handle_left_type = k.handle_right_type = "AUTO_CLAMPED"
            fc.modifiers.new("CYCLES")
        fc.update()
    if hasattr(act, "use_cyclic"):
        act.use_frame_range, act.use_cyclic = True, loop
        act.frame_start, act.frame_end = first, final
    sc = bpy.context.scene
    sc.render.fps = int(table.get("fps", 24))
    sc.frame_start, sc.frame_end = int(first), int(final) - (1 if loop else 0)     # the last pose repeats the first
    return moved, sum(len(fc.keyframe_points) for fc in curves)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("rig")
    ap.add_argument("output")
    ap.add_argument("table")
    ap.add_argument("--armature")
    ap.add_argument("--action", help="action name (default: the table's file name)")
    a = ap.parse_args(bl.script_args())
    with open(a.table, encoding="utf-8") as f:
        table = json.load(f)
    bl.open_file(a.rig)
    arm = bl.armature(a.armature)
    bl.mute_animation(arm)
    who = Performer(arm)
    for k, v in table.get("switch", {}).items():
        who.P["CTL-settings"][k] = type(who.P["CTL-settings"][k])(v)
    solved = resolve(who, table)
    moved, n = key_performance(who, solved, table, a.action or os.path.splitext(os.path.basename(a.table))[0])
    print(f"KEYED {len(solved)} poses on {len(moved)} controls, {n} keys: " + ", ".join(f"{f:g} {name}" for f, name, *_ in solved))
    bl.set_frame(solved[0][0])
    print("SAVED", bl.save(a.output))


if __name__ == "__main__":
    main()
