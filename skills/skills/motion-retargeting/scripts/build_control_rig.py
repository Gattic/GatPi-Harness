"""Add an animator-facing FK/IK control rig on top of an existing humanoid deform skeleton.

    blender -b --python build_control_rig.py -- in.glb out.blend [--armature NAME] [--map map.json] [--fk-legs] [--ik-arms]

The deform bones keep their names, rest pose, parenting and weights. Each one follows a target bone through Copy Location
and Copy Rotation (never scale), so the same skeleton still exports cleanly and the rig can be removed without a trace.

What you get (side suffix .L/.R, so pose mirroring works):
  CTL-root, CTL-torso, CTL-hips (pivots at the waist), CTL-chest (bends the whole spine), CTL-spine.N, CTL-neck.N, CTL-head
  arms and legs: FK chain, IK end control, pole that follows the limb by itself, seamless FK/IK switch
  feet: CTL-foot.roll drives heel, ball, toe-tip and side pivots placed on the real sole; CTL-toe
  fingers: one control per joint, one curl control per finger, one for the whole fist
  CTL-settings: ik_arm, ik_leg, space_hand, space_foot, space_pole_*, head_free, arm_free

Axis convention: Y runs along the bone, +X always folds the joint the natural way (elbow and knee flex, fingers curl,
spine bends forward, clavicle shrugs). One convention everywhere is what lets an animator pose without looking.
Snapping, space switching and the sidebar panel live in rig_ui.py, embedded in the output file.
Follow with test_control_rig.py; a rig that was only looked at is not finished.
"""
import argparse
import json
import math
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
sys.dont_write_bytecode = True  # skills are installed by digest: leave no __pycache__ beside the scripts
import bpy
from mathutils import Matrix, Quaternion, Vector

import bl
import bonemap

HAND_SPACES = ["root", "torso", "chest", "head", "hips"]
FOOT_SPACES = ["root", "torso", "hips"]
POLE_SPACES = ["auto", "root", "torso"]
SETTINGS = "CTL-settings"


def flatten(v, up):
    return (v - up * v.dot(up)).normalized()


def across(v, axis):
    """v made perpendicular to axis, normalised (None when they are parallel)."""
    p = v - axis * v.dot(axis)
    return p.normalized() if p.length > 1e-6 * max(1.0, v.length) else None


class Builder:
    def __init__(self, arm, m):
        self.arm, self.m = arm, m
        self.meshes = bl.skinned_meshes(arm)
        to_arm = arm.matrix_world.inverted()
        self.up = (to_arm.to_3x3() @ Vector((0, 0, 1))).normalized()
        B = arm.data.bones
        self.H = {b.name: b.head_local.copy() for b in B}
        self.T = {b.name: b.tail_local.copy() for b in B}
        self.R = {b.name: b.matrix_local.copy() for b in B}
        self.left = flatten(self.H[m["thigh.L"]] - self.H[m["thigh.R"]], self.up)
        self.fwd = self.left.cross(self.up).normalized()
        self.height = (self.H[m["head"]] - (self.H[m["foot.L"]] + self.H[m["foot.R"]]) / 2).dot(self.up) if m.get("head") else 1.0
        self.bones = []             # (name, head, y dir, length, z dir, parent)
        self.collections = {}
        self.follow = []            # (deform bone, target bone)
        self.report = {"warnings": []}

    # ------------------------------------------------------------ measuring

    def sole(self, s):
        """Heel, toe tip and side pivots from the skinned mesh; proportions when there is no usable mesh."""
        m, up = self.m, self.up
        ankle, toe = self.H[m[f"foot.{s}"]], self.H[m[f"toe.{s}"]] if m.get(f"toe.{s}") else self.T[m[f"foot.{s}"]]
        heading = flatten(toe - ankle, up)
        side = heading.cross(up).normalized()        # the character's right when facing `heading`
        names = {m[f"foot.{s}"], m.get(f"toe.{s}")} | set(self.arm.data.bones[m[f"foot.{s}"]].children_recursive and
                                                         [b.name for b in self.arm.data.bones[m[f"foot.{s}"]].children_recursive])
        pts = []
        for me in self.meshes:
            to_arm = self.arm.matrix_world.inverted() @ me.matrix_world
            idx = {g.index for g in me.vertex_groups if g.name in names}
            for v in me.data.vertices:
                if sum(g.weight for g in v.groups if g.group in idx) > 0.6:
                    pts.append(to_arm @ v.co)
        length = (toe - ankle).length
        if len(pts) < 8:
            self.report["warnings"].append(f"no sole vertices for foot.{s}; pivots placed by proportion")
            ground = min(self.H[m["foot.L"]].dot(up), self.H[m["foot.R"]].dot(up), toe.dot(up)) - 0.15 * length
            at = lambda f, r: ankle + heading * f + side * r + up * (ground - ankle.dot(up))
            along = (toe - ankle).dot(heading)
            return dict(heading=heading, side=side, heel=at(-0.35 * along, 0), tip=at(1.55 * along, 0),
                        right=at(along, 0.3 * along), left=at(along, -0.3 * along), ground=ground)
        ground = min(p.dot(up) for p in pts)
        low = [p for p in pts if p.dot(up) < ground + 0.35 * max(1e-6, ankle.dot(up) - ground)]
        f = [(p - ankle).dot(heading) for p in low]
        ball = (toe - ankle).dot(heading)
        near = [(p - ankle).dot(side) for p, x in zip(low, f) if abs(x - ball) < 0.35 * abs(ball)] or [(p - ankle).dot(side) for p in low]
        centre = (toe - ankle).dot(side)
        at = lambda x, r: ankle + heading * x + side * r + up * (ground - ankle.dot(up))
        return dict(heading=heading, side=side, heel=at(min(f), 0), tip=at(max(f), centre),
                    right=at(ball, max(near)), left=at(ball, min(near)), ground=ground)

    def bend_side(self, a, b, c, default, what):
        """Which way the middle joint points. The rest bend decides; anatomy decides when the limb is straight."""
        axis = (c - a).normalized()
        off = across(b - a, axis)
        amount = ((b - a) - axis * (b - a).dot(axis)).length / (c - a).length
        wanted = across(default, axis)
        if amount < 0.004 or off is None:
            self.report["warnings"].append(f"{what} is straight at rest: bend direction assumed from anatomy")
            return wanted, True
        if off.dot(wanted) < 0:
            self.report["warnings"].append(f"{what} is bent the WRONG way at rest ({amount:.1%} of its length). Fix the joint "
                                           "position; the rig follows anatomy, so the rest pose will not match exactly in IK")
            return wanted, True
        aside = math.degrees(off.angle(wanted))
        if what.startswith("leg") and aside > 12:
            self.report["warnings"].append(f"{what}: the knee folds {aside:.0f} deg away from where the toes point, because the rest joint "
                                           "stands off to the side. Run fix_joints.py on the skeleton first")
        return off, False

    # ------------------------------------------------------------ declaring bones

    def bone(self, name, head, y, z, length, parent, collection="Mechanism"):
        self.bones.append((name, head.copy(), y.normalized(), z, length, parent))
        self.collections.setdefault(collection, []).append(name)
        return name

    def target(self, deform, parent):
        """A hidden child that carries the deform bone's own rest orientation, whatever its roll."""
        self.bones.append((f"TGT-{deform}", self.R[deform], None, None, self.arm.data.bones[deform].length, parent))
        self.collections.setdefault("Mechanism", []).append(f"TGT-{deform}")
        self.follow.append((deform, f"TGT-{deform}"))
        return f"TGT-{deform}"

    def limb(self, kind, s, root_parent, aim_parent):
        """FK chain, IK chain and the blended chain that the deform bones follow. Returns names used by the wiring."""
        m, H, up, fwd = self.m, self.H, self.up, self.fwd
        A, B, C = (("upper_arm", "forearm", "hand") if kind == "arm" else ("thigh", "shin", "foot"))
        a, b, c = (H[m[f"{x}.{s}"]] for x in (A, B, C))
        default = -fwd if kind == "arm" else fwd
        if kind == "leg":
            toes = (H[m[f"toe.{s}"]] if m.get(f"toe.{s}") else self.T[m[f"foot.{s}"]]) - c
            default = (toes - up * toes.dot(up)).normalized()
        point, straight = self.bend_side(a, b, c, default, f"{kind}.{s}")
        flex = -point                                   # the direction the far end travels when the joint folds
        L = (b - a).length + (c - b).length
        if kind == "arm":
            end_y, end_z = self.hand_axes(s)
        else:
            toe = H[m[f"toe.{s}"]] if m.get(f"toe.{s}") else self.T[m[f"foot.{s}"]]
            end_y, end_z = (toe - c).normalized(), across(-up, (toe - c).normalized())
        end_len = 0.45 * (c - b).length
        z1, z2 = across(flex, (b - a).normalized()), across(flex, (c - b).normalized())
        title = kind.capitalize()
        # FK
        gate = self.bone(f"MCH-{kind}.fk.{s}", a, b - a, z1, (b - a).length * 0.3, root_parent)
        self.bone(f"MCH-{kind}.free.{s}", a, b - a, z1, (b - a).length * 0.3, "CTL-root")
        p = self.bone(f"CTL-{A}.fk.{s}", a, b - a, z1, (b - a).length, gate, f"{title} FK.{s}")
        p = self.bone(f"CTL-{B}.fk.{s}", b, c - b, z2, (c - b).length, p, f"{title} FK.{s}")
        fk_end = self.bone(f"CTL-{C}.fk.{s}", c, end_y, end_z, end_len, p, f"{title} FK.{s}")
        # IK
        p = self.bone(f"MCH-{A}.ik.{s}", a, b - a, z1, (b - a).length, root_parent)
        self.bone(f"MCH-{B}.ik.{s}", b, c - b, z2, (c - b).length, p)
        # blended result
        p = self.bone(f"MCH-{A}.{s}", a, b - a, z1, (b - a).length, root_parent)
        self.target(m[f"{A}.{s}"], p)
        p = self.bone(f"MCH-{B}.{s}", b, c - b, z2, (c - b).length, p)
        self.target(m[f"{B}.{s}"], p)
        end = self.bone(f"MCH-{C}.{s}", c, end_y, end_z, end_len, p)
        self.target(m[f"{C}.{s}"], end)
        # pole: parented to a bone that keeps aiming at the IK target, so it swings with the limb and never needs babysitting
        aim = self.bone(f"MCH-{kind}.aim.{s}", a, c - a, across(point, (c - a).normalized()), L * 0.25, aim_parent)
        joint = "elbow" if kind == "arm" else "knee"
        reach = L * (0.55 if kind == "arm" else 0.65)
        self.bone(f"MCH-{joint}.space.{s}", b + point * reach, up, fwd, L * 0.08, None)
        self.bone(f"CTL-{joint}.pole.{s}", b + point * reach, up, fwd, L * 0.08, f"MCH-{joint}.space.{s}", f"{title} IK.{s}")
        return dict(kind=kind, side=s, names=(A, B, C), straight=straight, aim=aim, end=end, joint=joint, end_y=end_y, end_z=end_z,
                    end_len=end_len, length=L, wrist=c)

    def hand_axes(self, s):
        """Hand direction and palm normal, read from the finger roots: the bone's own axes cannot be trusted."""
        m, H = self.m, self.H
        wrist = H[m[f"hand.{s}"]]
        f = m.get(f"fingers.{s}") or {}
        mid = f.get("middle") or f.get("index")
        y = (H[mid[0]] - wrist if mid else self.T[m[f"hand.{s}"]] - wrist).normalized()
        if f.get("index") and f.get("pinky"):
            n = y.cross(H[f["pinky"][0]] - H[f["index"][0]])
            palm = -n if s == "L" else n
        else:
            palm = -self.up if abs(y.dot(self.up)) < 0.7 else (-self.left if s == "L" else self.left)
        return y, across(palm, y) or across(-self.up, y) or across(self.fwd, y)

    # ------------------------------------------------------------ the character

    def declare(self):
        m, H, T, up, fwd, h = self.m, self.H, self.T, self.up, self.fwd, self.height
        soles = {s: self.sole(s) for s in "LR"}
        ground = min(soles[s]["ground"] for s in "LR")
        hips = H[m["hips"]]
        origin = hips + up * (ground - hips.dot(up))
        self.bone("CTL-root", origin, fwd, up, 0.35 * h, None, "Main")
        if m.get("root"):
            self.target(m["root"], "CTL-root")
        waist = H[m["spine"][0]] if m["spine"] else hips
        self.bone("CTL-torso", waist, fwd, up, 0.22 * h, "CTL-root", "Main")
        self.bone("CTL-hips", waist, -up, fwd, 0.1 * h, "CTL-torso", "Main")
        self.target(m["hips"], "CTL-hips")

        # spine: the chest control feeds every joint a share of its rotation, FK controls add on top
        parent = "CTL-torso"
        n = len(m["spine"])
        for i, b in enumerate(m["spine"]):
            nxt = H[m["spine"][i + 1]] if i + 1 < n else (H[m["neck"][0]] if m.get("neck") else T[b])
            y = (nxt - H[b]).normalized()
            gate = self.bone(f"MCH-spine.{i}", H[b], y, across(fwd, y), (nxt - H[b]).length * 0.4, parent)
            parent = self.bone(f"CTL-spine.{i}", H[b], y, across(fwd, y), (nxt - H[b]).length, gate, "Spine FK")
            self.target(b, parent)
        chest = parent
        if n:
            last = self.bones[-2]
            self.bone("CTL-chest", last[1], last[2], last[3], last[4] * 1.1, "CTL-torso", "Main")
        for i, b in enumerate(m.get("neck", [])):
            nxt = H[m["neck"][i + 1]] if i + 1 < len(m["neck"]) else H[m["head"]]
            y = (nxt - H[b]).normalized()
            parent = self.bone(f"CTL-neck.{i}", H[b], y, across(fwd, y), (nxt - H[b]).length, parent, "Main")
            self.target(b, parent)
        if m.get("head"):
            head = H[m["head"]]
            gate = self.bone("MCH-head", head, up, fwd, 0.06 * h, parent)
            self.bone("MCH-head.free", head, up, fwd, 0.06 * h, "CTL-root")
            self.bone("CTL-head", head, up, fwd, 0.13 * h, gate, "Main")
            self.target(m["head"], "CTL-head")
        self.bone(SETTINGS, origin - self.left * 0.55 * h + up * 0.9 * h, up, fwd, 0.08 * h, "CTL-root", "Main")

        limbs = []
        for s in "LR":
            shoulder = H[m[f"upper_arm.{s}"]]
            arm_parent = chest
            if m.get(f"clavicle.{s}"):
                c = H[m[f"clavicle.{s}"]]
                y = (shoulder - c).normalized()
                arm_parent = self.bone(f"CTL-clavicle.{s}", c, y, across(up, y), (shoulder - c).length, chest, f"Arm FK.{s}")
                self.target(m[f"clavicle.{s}"], arm_parent)
            L = self.limb("arm", s, arm_parent, chest)
            self.bone(f"MCH-hand.space.{s}", L["wrist"], L["end_y"], L["end_z"], L["end_len"], None)
            self.bone(f"CTL-hand.ik.{s}", L["wrist"], L["end_y"], L["end_z"], L["end_len"], f"MCH-hand.space.{s}", f"Arm IK.{s}")
            L["goal"] = f"CTL-hand.ik.{s}"
            limbs.append(L)
            self.fingers(s, L)
            limbs.append(self.leg(s, soles[s]))
        self.limbs, self.soles = limbs, soles
        self.roll_readers()

    def leg(self, s, sole):
        m, H, up = self.m, self.H, self.up
        L = self.limb("leg", s, "CTL-hips", "CTL-hips")
        ankle, fw = L["wrist"], sole["heading"]
        k = 0.12 * self.height
        self.bone(f"MCH-foot.space.{s}", ankle, fw, up, k, None)
        ctl = self.bone(f"CTL-foot.ik.{s}", ankle, fw, up, k * 1.6, f"MCH-foot.space.{s}", f"Leg IK.{s}")
        self.bone(f"CTL-foot.roll.{s}", sole["heel"] - fw * 0.35 * k + up * 0.25 * k, fw, up, k * 0.5, ctl, f"Leg IK.{s}")
        p = ctl
        ball = H[m[f"toe.{s}"]] if m.get(f"toe.{s}") else sole["tip"] - fw * 0.3 * (sole["tip"] - sole["heel"]).length
        for tag, at in (("heel", sole["heel"]), ("right", sole["right"]), ("left", sole["left"]), ("tip", sole["tip"]), ("spin", ball)):
            p = self.bone(f"MCH-roll.{tag}.{s}", at, fw, up, k * 0.3, p)
        toe_parent = p
        p = self.bone(f"MCH-roll.ball.{s}", ball, fw, up, k * 0.3, p)   # at the toe joint itself, so the toes stay put
        L["goal"] = self.bone(f"MCH-ankle.{s}", ankle, L["end_y"], L["end_z"], L["end_len"], p)
        if m.get(f"toe.{s}"):
            t = m[f"toe.{s}"]
            tip = sole["tip"] + up * (ball - sole["tip"]).dot(up)
            y, z, ln = (tip - ball).normalized(), up, max(0.4 * k, (tip - ball).length)
            self.bone(f"CTL-toe.ik.{s}", ball, y, across(-z, y), ln, toe_parent, f"Leg IK.{s}")
            self.bone(f"CTL-toe.fk.{s}", ball, y, across(-z, y), ln, f"CTL-foot.fk.{s}", f"Leg FK.{s}")
            blend = self.bone(f"MCH-toe.{s}", ball, y, across(-z, y), ln, L["end"])
            self.target(t, blend)
        return L

    def fingers(self, s, limb):
        m, H = self.m, self.H
        chains = m.get(f"fingers.{s}") or {}
        self.curl = getattr(self, "curl", [])
        if not chains:
            return
        hand = f"TGT-{m[f'hand.{s}']}"
        palm = limb["end_z"]
        roots = [H[c[0]] for f, c in chains.items() if f != "thumb"]
        centre = sum(roots, Vector()) / len(roots) if roots else limb["wrist"]
        fist = self.bone(f"CTL-fist.{s}", centre, limb["end_y"], palm, limb["end_len"] * 0.8, hand, f"Fingers.{s}")
        for f, chain in chains.items():
            pts = [H[b] for b in chain] + [self.T[chain[-1]]]
            total = sum((q - p).length for p, q in zip(pts, pts[1:]))
            y0 = (pts[1] - pts[0]).normalized()
            fold = palm
            if f == "thumb":                            # the thumb folds across the palm, not with the fingers
                bent = across(pts[1] - pts[0], (pts[-1] - pts[0]).normalized()) if len(pts) > 2 else None
                y_last = (pts[-1] - pts[-2]).normalized()
                fold = -bent if bent and y0.angle(y_last) > math.radians(6) else centre + palm * 0.5 * total - pts[-1]
            master = self.bone(f"CTL-{f}.{s}", pts[0], y0, across(fold, y0) or palm, total, hand, f"Fingers.{s}")
            parent = hand
            for i, b in enumerate(chain):
                y = (pts[i + 1] - pts[i]).normalized()
                z = across(fold, y) or across(palm, y)
                gate = self.bone(f"MCH-{f}.{i}.{s}", pts[i], y, z, (pts[i + 1] - pts[i]).length * 0.5, parent)
                parent = self.bone(f"CTL-{f}.{i}.{s}", pts[i], y, z, (pts[i + 1] - pts[i]).length, gate, f"Fingers.{s}")
                self.target(b, parent)
                self.curl.append((gate, master, fist, i, f))

    # ------------------------------------------------------------ making it real

    def create(self):
        arm = self.arm
        bl.activate(arm, "EDIT")
        E = arm.data.edit_bones
        clash = [b[0] for b in self.bones if b[0] in E]
        if clash:
            sys.exit(f"This armature already has control bones ({clash[:3]}...). Build from the clean deform skeleton.")
        for name, head, y, z, length, parent in self.bones:
            e = E.new(name)
            e.use_deform = False
            if y is None:                               # an exact copy of a deform bone's rest matrix
                e.head, e.tail = (0, 0, 0), (0, length, 0)
                e.matrix = head
            else:
                e.head, e.tail = head, head + y * max(length, 1e-4)
                e.align_roll(z)
            e.use_inherit_rotation = True
            e.inherit_scale = "NONE" if name.startswith(("TGT-", "MCH-")) else "FULL"
        for name, *_, parent in self.bones:
            if parent:
                E[name].parent = E[parent]
        bpy.ops.object.mode_set(mode="OBJECT")

    def wire(self, ik_arms, ik_legs):
        arm, P, m = self.arm, self.arm.pose.bones, self.m
        settings = P[SETTINGS]

        def prop(name, value, lo, hi, note):
            settings[name] = value
            settings.id_properties_ui(name).update(min=lo, max=hi, soft_min=lo, soft_max=hi, description=note)
            settings.property_overridable_library_set(f'["{name}"]', True)

        def drive(owner, path, expression, index=-1, **variables):
            """Only simple expressions: they evaluate without 'Auto Run Python Scripts', also on a render farm."""
            fc = owner.driver_add(path, index) if index >= 0 else owner.driver_add(path)
            d = fc.driver
            d.type = "SCRIPTED"
            for v, source in variables.items():
                var = d.variables.new()
                var.name = v
                if isinstance(source, str):             # a property on the settings bone (or a full data path)
                    var.type = "SINGLE_PROP"
                    var.targets[0].id = arm
                    var.targets[0].data_path = source if source.startswith("pose") else f'pose.bones["{SETTINGS}"]["{source}"]'
                else:                                   # (bone, channel)
                    var.type = "TRANSFORMS"
                    t = var.targets[0]
                    t.id, t.bone_target, t.transform_type = arm, source[0], source[1]
                    t.transform_space, t.rotation_mode = "LOCAL_SPACE", "XYZ"
            d.expression = expression
            if not d.is_simple_expression:
                self.report["warnings"].append(f"driver needs script auto-run: {expression}")

        def constrain(bone, kind, target, name=None, **options):
            c = P[bone].constraints.new(kind)
            c.name = name or kind.title()
            if target:
                c.target, c.subtarget = arm, target
            for k, v in options.items():
                setattr(c, k, v)
            return c

        def space(bone, options, prop_name):
            c = P[bone].constraints.new("ARMATURE")
            c.name = "Space"
            for i, t in enumerate(options):
                target = c.targets.new()
                target.target, target.subtarget = arm, t
                drive(target, "weight", f"v == {i}", v=prop_name)

        # deform bones follow their targets; no scale, or engines inherit it down the hierarchy
        for deform, tgt in self.follow:
            constrain(deform, "COPY_LOCATION", tgt, "RIG location")
            constrain(deform, "COPY_ROTATION", tgt, "RIG rotation")

        if m["spine"]:
            share = 1.0 / len(m["spine"])
            for i in range(len(m["spine"])):
                constrain(f"MCH-spine.{i}", "COPY_ROTATION", "CTL-chest", "Chest share", mix_mode="AFTER",
                          target_space="LOCAL", owner_space="LOCAL", influence=share)
            P["CTL-chest"].custom_shape_transform = P[f"CTL-spine.{len(m['spine']) - 1}"]
        if m.get("head"):
            prop("head_free", 0.0, 0, 1, "0: head follows the neck. 1: head keeps its own orientation while the body moves")
            c = constrain("MCH-head", "COPY_ROTATION", "MCH-head.free", "Free")
            drive(c, "influence", "v", v="head_free")

        for L in self.limbs:
            kind, s, (A, B, C) = L["kind"], L["side"], L["names"]
            sw = f"ik_{kind}.{s}"
            prop(sw, float(ik_arms if kind == "arm" else ik_legs), 0, 1, "0: FK, 1: IK. Use the snap buttons to switch without a pop")
            prop(f"{kind}_free.{s}", 0.0, 0, 1, "FK only. 0: inherits rotation from the body. 1: keeps its world orientation")
            c = constrain(f"MCH-{kind}.fk.{s}", "COPY_ROTATION", f"MCH-{kind}.free.{s}", "Free")
            drive(c, "influence", "v", v=f"{kind}_free.{s}")
            for x in (A, B, C) + (("toe",) if kind == "leg" and m.get(f"toe.{s}") else ()):
                constrain(f"MCH-{x}.{s}", "COPY_ROTATION", f"CTL-{x}.fk.{s}", "FK")
                source = {C: L["goal"], "toe": f"CTL-toe.ik.{s}"}.get(x, f"MCH-{x}.ik.{s}")
                c = constrain(f"MCH-{x}.{s}", "COPY_ROTATION", source, "IK")
                drive(c, "influence", "v", v=sw)
            pole = f"CTL-{L['joint']}.pole.{s}"
            constrain(L["aim"], "DAMPED_TRACK", L["goal"], "Aim", track_axis="TRACK_Y")
            prop(f"space_{L['joint']}.{s}", 0, 0, len(POLE_SPACES) - 1, "Pole follows: " + ", ".join(f"{i} {n}" for i, n in enumerate(POLE_SPACES)))
            space(f"MCH-{L['joint']}.space.{s}", [L["aim"], "CTL-root", "CTL-torso"], f"space_{L['joint']}.{s}")
            end = "hand" if kind == "arm" else "foot"
            names = HAND_SPACES if kind == "arm" else FOOT_SPACES
            bones = {"root": "CTL-root", "torso": "CTL-torso", "hips": "CTL-hips", "head": "CTL-head" if m.get("head") else "CTL-torso",
                     "chest": f"CTL-spine.{len(m['spine']) - 1}" if m["spine"] else "CTL-torso"}
            prop(f"space_{end}.{s}", 0, 0, len(names) - 1, f"{end} IK moves with: " + ", ".join(f"{i} {n}" for i, n in enumerate(names)))
            space(f"MCH-{end}.space.{s}", [bones[n] for n in names], f"space_{end}.{s}")

            low = P[f"MCH-{B}.ik.{s}"]
            low.lock_ik_y = low.lock_ik_z = True        # a hinge has one axis; anything else shows up as snapping error
            if L["straight"]:                           # a straight chain is a dead point: start the solver slightly folded
                low.rotation_mode = "QUATERNION"
                low.rotation_quaternion = Quaternion((1, 0, 0), math.radians(3))
            ik = constrain(low.name, "IK", L["goal"], "IK", chain_count=2, use_stretch=False, iterations=200)
            ik.pole_target, ik.pole_subtarget = arm, pole
            ik.pole_angle = self.pole_angle(f"MCH-{A}.ik.{s}", low.name, pole)
            if kind == "leg":
                self.foot_roll(s, prop, drive)

        for gate, master, fist, i, f in getattr(self, "curl", []):
            constrain(gate, "COPY_ROTATION", master, "Finger", mix_mode="ADD", target_space="LOCAL", owner_space="LOCAL",
                      use_y=False, use_z=(i == 0))
            constrain(gate, "COPY_ROTATION", fist, "Fist", mix_mode="ADD", target_space="LOCAL", owner_space="LOCAL",
                      use_y=False, use_z=False, influence=0.5 if f == "thumb" else 1.0)
            P[gate].rotation_mode = P[master].rotation_mode = P[fist].rotation_mode = "XYZ"
        self.twist(constrain)

    def pole_angle(self, first, second, pole):
        """Closed form: the signed angle, around the chain, between the first bone's X axis and the pole."""
        B = self.arm.data.bones
        a, b, p = B[first], B[second], B[pole].head_local
        chain = b.tail_local - a.head_local
        toward = chain.cross(p - a.head_local).cross(a.tail_local - a.head_local)
        x = a.matrix_local.to_3x3().col[0]
        angle = x.angle(toward)
        return -angle if x.cross(toward).dot(a.tail_local - a.head_local) > 0 else angle

    def foot_roll(self, s, prop, drive):
        """+X on the roll control lifts the toes; -X peels the heel up to the break angle, then tips onto the toes."""
        ctl = self.arm.pose.bones[f"CTL-foot.roll.{s}"]
        ctl["break_deg"] = 45.0
        ctl.id_properties_ui("break_deg").update(min=0, max=90, description="Heel lift at which the foot starts to tip onto the toes")
        brk = f'pose.bones["{ctl.name}"]["break_deg"]'
        r = (ctl.name, "ROT_X")
        P = self.arm.pose.bones
        for tag in ("heel", "right", "left", "tip", "spin", "ball"):
            P[f"MCH-roll.{tag}.{s}"].rotation_mode = "XYZ"
        drive(P[f"MCH-roll.heel.{s}"], "rotation_euler", "max(r, 0)", 0, r=r)
        drive(P[f"MCH-roll.ball.{s}"], "rotation_euler", "max(min(r, 0), -radians(b))", 0, r=r, b=brk)
        drive(P[f"MCH-roll.tip.{s}"], "rotation_euler", "min(r + radians(b), 0)", 0, r=r, b=brk)
        drive(P[f"MCH-roll.right.{s}"], "rotation_euler", "max(r, 0)", 1, r=(ctl.name, "ROT_Y"))
        drive(P[f"MCH-roll.left.{s}"], "rotation_euler", "min(r, 0)", 1, r=(ctl.name, "ROT_Y"))
        drive(P[f"MCH-roll.spin.{s}"], "rotation_euler", "r", 2, r=(ctl.name, "ROT_Z"))

    def twist_bones(self):
        """(twist bone, its joint, the bone whose roll it shares, share) for the twist bones that the skeleton already has."""
        arm, m = self.arm, self.m
        roles = {v: k for k, v in bonemap.flat(m).items()}
        for owner, helpers in m.get("twist", {}).items():
            role = roles.get(owner)
            if not role or role[:-2] not in ("upper_arm", "forearm", "thigh", "shin"):
                continue
            s = role[-1]
            lower = role[:-2] in ("forearm", "shin")
            nxt = {"upper_arm": "forearm", "forearm": "hand", "thigh": "shin", "shin": "foot"}[role[:-2]]
            start, end = self.H[owner], self.H[m[f"{nxt}.{s}"]]
            for h in helpers:
                if h not in arm.data.bones or not arm.data.bones[h].use_deform:
                    continue
                t = max(0.0, min(1.0, (self.H[h] - start).dot(end - start) / (end - start).length_squared))
                source = m[f"{nxt}.{s}"] if lower else owner
                same = 1 if (self.T[h] - self.H[h]).dot(end - start) > 0 else -1
                yield h, owner, source, same * (t if lower else t - 1)

    def roll_readers(self):
        """A twist bone that lies inside the chain (forearm, forearm twist, hand) is the parent of the joint whose roll it
        shares. Reading the roll from that joint would make it depend on its own child: a dependency cycle. Such a joint gets
        a hidden copy that hangs from the limb's target and turns with the joint's target, and the roll is read from the copy."""
        self.roll_from = {}
        for h, owner, source, _ in self.twist_bones():
            if source not in self.roll_from and h in [p.name for p in self.arm.data.bones[source].parent_recursive]:
                name = f"MCH-twist.{source}"
                self.bones.append((name, self.R[source], None, None, self.arm.data.bones[source].length, f"TGT-{owner}"))
                self.collections.setdefault("Mechanism", []).append(name)
                self.roll_from[source] = name

    def twist(self, constrain):
        """Wire twist bones that the skeleton already has. Swing-twist decomposition reads pure roll, so bending adds none."""
        arm = self.arm
        for source, reader in self.roll_from.items():
            constrain(reader, "COPY_ROTATION", f"TGT-{source}", "Roll of the joint")
        for h, _, source, gain in self.twist_bones():
            pb = arm.pose.bones[h]
            pb.rotation_mode = "YZX"
            fc = pb.driver_add("rotation_euler", 1)
            d = fc.driver
            d.type = "SCRIPTED"
            v = d.variables.new()
            v.name, v.type = "r", "TRANSFORMS"
            tg = v.targets[0]
            tg.id, tg.bone_target, tg.transform_type = arm, self.roll_from.get(source, source), "ROT_Y"
            tg.transform_space, tg.rotation_mode = "LOCAL_SPACE", "SWING_TWIST_Y"
            d.expression = f"r * {gain:.4f}"

    # ------------------------------------------------------------ making it usable

    def dress(self):
        arm, P, h = self.arm, self.arm.pose.bones, self.height
        for c in list(arm.data.collections):
            arm.data.collections.remove(c)
        order = ["Main", "Spine FK"] + [f"{k}.{s}" for s in "LR" for k in ("Arm FK", "Arm IK", "Leg IK", "Leg FK", "Fingers")]
        for name in order + ["Mechanism", "Deform"]:
            arm.data.collections.new(name)
        for name, bones in self.collections.items():
            for b in bones:
                arm.data.collections[name].assign(arm.data.bones[b])
        mine = {b[0] for b in self.bones}
        for b in arm.data.bones:
            if b.name not in mine:
                arm.data.collections["Deform"].assign(b)
        arm.data.collections["Mechanism"].is_visible = arm.data.collections["Deform"].is_visible = False

        store = bpy.data.collections.new("WGT")
        bpy.context.scene.collection.children.link(store)
        store.hide_viewport = store.hide_render = True
        shapes = widgets(store)

        def wear(name, shape, size, palette, offset=(0, 0, 0)):
            pb = P[name]
            pb.custom_shape = shapes[shape]
            pb.use_custom_shape_bone_size = False
            pb.custom_shape_scale_xyz = (size, size, size) if isinstance(size, (int, float)) else size
            pb.custom_shape_translation = offset
            pb.color.palette = palette
            pb.custom_shape_wire_width = 2.0

        side = {"L": "THEME04", "R": "THEME01"}         # blue left, red right, yellow centre
        mid = "THEME09"
        for name in mine:
            if not name.startswith("CTL-"):
                continue
            s = name[-1] if name.endswith((".L", ".R")) else None
            pal = side.get(s, mid)
            length = arm.data.bones[name].length
            if name == "CTL-root":
                wear(name, "ground", 0.3 * h, "THEME02")
            elif name == "CTL-torso":
                wear(name, "square", 0.2 * h, mid)
            elif name == "CTL-hips":
                wear(name, "ring", 0.13 * h, mid, (0, 0.05 * h, 0))
            elif name == "CTL-chest":
                wear(name, "cube", (0.15 * h, 0.05 * h, 0.1 * h), mid, (0, length * 0.6, 0))
            elif name == "CTL-head":
                wear(name, "ring", 0.1 * h, mid, (0, 0.13 * h, 0))
            elif name == SETTINGS:
                wear(name, "gear", 0.03 * h, "THEME10")
            elif ".pole." in name:
                wear(name, "ball", 0.02 * h, pal)
            elif name.startswith("CTL-hand.ik"):
                wear(name, "cube", (0.05 * h, 0.06 * h, 0.025 * h), pal, (0, 0.05 * h, 0))
            elif name.startswith("CTL-foot.ik"):
                sole = self.soles[s]
                a = self.H[self.m[f"foot.{s}"]]
                f0, f1 = (sole["heel"] - a).dot(sole["heading"]), (sole["tip"] - a).dot(sole["heading"])
                wear(name, "square", (0.055 * h, 0.55 * (f1 - f0), 1), pal, (0, (f0 + f1) / 2, sole["ground"] - a.dot(self.up)))
            elif name.startswith("CTL-foot.roll"):
                wear(name, "arc", 0.05 * h, pal)
            elif name.startswith("CTL-fist"):
                wear(name, "square", (0.035 * h, 0.012 * h, 1), pal, (0, 0, -0.045 * h))
            elif any(name.startswith(f"CTL-{f}") for f in ("thumb", "index", "middle", "ring", "pinky")):
                master = name.count(".") == 1
                wear(name, "stick" if master else "ring", length * 0.9 if master else 0.011 * h, pal,
                     (0, 0, -0.02 * h) if master else (0, length * 0.5, 0))
            else:
                wear(name, "ring", (0.045 if ("arm" in name or "hand" in name or "toe" in name) else 0.065 if s else 0.1) * h, pal,
                     (0, length * (0.5 if s else 0.2), 0))

        # rotation orders: the least-used axis goes in the middle, because that is the one that causes gimbal lock
        for pb in P:
            n = pb.name
            if not n.startswith("CTL-"):
                continue
            pb.rotation_mode = "XYZ" if n in ("CTL-root", "CTL-torso", SETTINGS) or n.startswith(("CTL-foot", "CTL-toe")) else "YZX"
            if any(n.startswith(f"CTL-{f}") for f in ("thumb", "index", "middle", "ring", "pinky", "fist")) or n.startswith("CTL-chest"):
                pb.rotation_mode = "XYZ"
            free_loc = n in ("CTL-root", "CTL-torso", "CTL-hips") or ".ik." in n and "toe" not in n or ".pole." in n
            pb.lock_location = (not free_loc,) * 3
            pb.lock_scale = (n != "CTL-root",) * 3
            if ".pole." in n or n == SETTINGS:
                pb.lock_rotation = (True,) * 3
            if n.startswith(("CTL-forearm.fk", "CTL-shin.fk")) or n.startswith("CTL-fist") or \
                    any(n.startswith(f"CTL-{f}.{i}") for f in ("index", "middle", "ring", "pinky") for i in (1, 2)):
                pb.lock_rotation = (False, True, True)  # hinges
        arm.data.display_type = "STICK"
        arm.show_in_front = True


def widgets(store):
    def make(name, pts, edges=None):
        me = bpy.data.meshes.new(name)
        me.from_pydata(pts, edges or [(i, (i + 1) % len(pts)) for i in range(len(pts))], [])
        ob = bpy.data.objects.new(name, me)
        store.objects.link(ob)
        return ob
    turn = [2 * math.pi * i / 32 for i in range(32)]
    out = {"ring": make("WGT-ring", [(math.cos(a), 0, math.sin(a)) for a in turn]),
           "ground": make("WGT-ground", [(math.cos(a), math.sin(a) + (0.25 if abs(a - math.pi / 2) < 0.15 else 0), 0) for a in turn]),
           "square": make("WGT-square", [(-1, -1, 0), (1, -1, 0), (1, 1, 0), (-1, 1, 0)]),
           "gear": make("WGT-gear", [((1 if i % 4 < 2 else 0.7) * math.cos(a), 0, (1 if i % 4 < 2 else 0.7) * math.sin(a)) for i, a in enumerate(turn)]),
           "arc": make("WGT-arc", [(0, -math.cos(a), math.sin(a)) for a in turn[2:15]], [(i, i + 1) for i in range(12)]),
           "stick": make("WGT-stick", [(0, 0, 0), (0, 1, 0), (0.08, 1.08, 0), (0, 1.16, 0), (-0.08, 1.08, 0)], [(0, 1), (1, 2), (2, 3), (3, 4), (4, 1)])}
    c = [(x, y, z) for x in (-1, 1) for y in (-1, 1) for z in (-1, 1)]
    out["cube"] = make("WGT-cube", c, [(i, j) for i in range(8) for j in range(i) if sum(a != b for a, b in zip(c[i], c[j])) == 1])
    n = len(turn)
    out["ball"] = make("WGT-ball", [(math.cos(a), math.sin(a), 0) for a in turn] + [(0, math.cos(a), math.sin(a)) for a in turn]
                       + [(math.cos(a), 0, math.sin(a)) for a in turn], [(k * n + i, k * n + (i + 1) % n) for k in range(3) for i in range(n)])
    return out


def build(arm, m, ik_arms=False, ik_legs=True):
    if arm.data.pose_position != "POSE":
        arm.data.pose_position = "POSE"
    bl.mute_animation(arm)
    bl.clear_pose(arm)
    b = Builder(arm, m)
    b.declare()
    b.create()
    b.wire(ik_arms, ik_legs)
    b.dress()
    arm["bone_map"] = json.dumps(m)
    arm["control_rig"] = 1
    with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "rig_ui.py"), encoding="utf-8") as f:
        text = bpy.data.texts.new("rig_ui.py")
        text.write(f.read())
        text.use_module = True
    bl.refresh(arm)
    b.report["controls"] = sum(x[0].startswith("CTL-") for x in b.bones)
    b.report["mechanism"] = len(b.bones) - b.report["controls"]
    b.report["deform_followed"] = len(b.follow)
    return b.report


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("input")
    ap.add_argument("output", help=".blend to write")
    ap.add_argument("--armature")
    ap.add_argument("--map", help="bone map JSON (see bonemap.py); recognised automatically when omitted")
    ap.add_argument("--ik-arms", action="store_true", help="start with arms in IK (default FK: arcs come for free)")
    ap.add_argument("--fk-legs", action="store_true", help="start with legs in FK (default IK: feet stay planted)")
    a = ap.parse_args(bl.script_args())
    bl.open_file(a.input)
    arm = bl.armature(a.armature)
    report = build(arm, bonemap.load(arm, a.map), a.ik_arms, not a.fk_legs)
    print("RIG", json.dumps(report, indent=1))
    print("SAVED", bl.save(a.output))


if __name__ == "__main__":
    main()
