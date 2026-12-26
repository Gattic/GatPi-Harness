"""FK/IK snapping, space switching without a jump, and the sidebar panel for rigs made by build_control_rig.py.

Embedded in the .blend as a registered text: the panel appears when 'Auto Run Python Scripts' is on, otherwise open the text
and press Run. The rig itself never needs it: every driver is a simple expression.
From a script:  import rig_ui;  rig_ui.snap(arm, "arm.L", "IK");  rig_ui.switch_space(arm, "CTL-hand.ik.L", "space_hand.L", 2)
"""
import bpy
from mathutils import Matrix, Vector

SETTINGS = "CTL-settings"
LIMBS = {"arm": ("upper_arm", "forearm", "hand", "elbow"), "leg": ("thigh", "shin", "foot", "knee")}


def _update(arm):
    arm.update_tag()
    bpy.context.view_layer.update()


def snap(arm, limb, to, key=False):
    """limb: 'arm.L', 'leg.R'...  to: 'FK' or 'IK'. The deforming pose stays identical; returns the controls that moved.

    With key=True the switch is keyed the way it survives playback: the old mode is held up to the previous frame, and the
    controls of both modes are keyed on this frame, so nothing blends between two different poses.
    """
    kind, s = limb.split(".")
    A, B, C, joint = LIMBS[kind]
    P, R = arm.pose.bones, arm.data.bones
    prop = f"ik_{kind}.{s}"
    now = {x: P[f"MCH-{x}.{s}"].matrix.copy() for x in (A, B, C, "toe") if f"MCH-{x}.{s}" in P}
    moved = []
    if to == "FK":
        for x in (A, B, C, "toe"):
            name = f"CTL-{x}.fk.{s}"
            if name in P:
                P[name].matrix = now[x]                 # FK controls share the blended chain's rest axes, so this is exact
                _update(arm)
                moved.append(name)
    else:
        pole = f"CTL-{joint}.pole.{s}"
        reach = (R[pole].head_local - R[f"MCH-{B}.{s}"].head_local).length
        root, mid, end = (now[x].translation.copy() for x in (A, B, C))
        if kind == "arm":
            P[f"CTL-hand.ik.{s}"].matrix = now[C]
            moved.append(f"CTL-hand.ik.{s}")
        else:
            P[f"CTL-foot.roll.{s}"].rotation_euler = (0, 0, 0)
            P[f"CTL-foot.ik.{s}"].matrix = now[C] @ R[f"MCH-{C}.{s}"].matrix_local.inverted() @ R[f"CTL-foot.ik.{s}"].matrix_local
            moved += [f"CTL-foot.ik.{s}", f"CTL-foot.roll.{s}"]
        _update(arm)
        if f"CTL-toe.ik.{s}" in P:
            P[f"CTL-toe.ik.{s}"].matrix = now["toe"]
            moved.append(f"CTL-toe.ik.{s}")
        axis = (end - root).normalized()
        out = (mid - root) - axis * (mid - root).dot(axis)
        if out.length < 1e-3 * (end - root).length:     # straight limb: the hinge axis still says which way it folds
            out = -(now[B].to_3x3().col[2])
        P[pole].matrix = Matrix.Translation(mid + out.normalized() * reach) @ P[pole].matrix.to_3x3().to_4x4()
        moved.append(pole)
        _update(arm)
    value = 1.0 if to == "IK" else 0.0
    settings = P[SETTINGS]
    if key:
        f = bpy.context.scene.frame_current
        settings.keyframe_insert(f'["{prop}"]', frame=f - 1)
    settings[prop] = value
    _update(arm)
    if key:
        settings.keyframe_insert(f'["{prop}"]', frame=f)
        for name in moved:
            P[name].keyframe_insert("location", frame=f)
            P[name].keyframe_insert("rotation_euler", frame=f)
    return moved


def switch_space(arm, control, prop, value, key=False):
    """Change what a control moves with while keeping it exactly where it is."""
    P = arm.pose.bones
    keep = P[control].matrix.copy()
    f = bpy.context.scene.frame_current
    if key:
        P[control].keyframe_insert("location", frame=f - 1)
        P[control].keyframe_insert("rotation_euler", frame=f - 1)
        P[SETTINGS].keyframe_insert(f'["{prop}"]', frame=f - 1)
    P[SETTINGS][prop] = value
    _update(arm)
    P[control].matrix = keep
    _update(arm)
    if key:
        for path in ("location", "rotation_euler"):
            P[control].keyframe_insert(path, frame=f)
        P[SETTINGS].keyframe_insert(f'["{prop}"]', frame=f)


class RIG_OT_snap_limb(bpy.types.Operator):
    bl_idname = "rig.snap_limb"
    bl_label = "Snap limb"
    bl_description = "Match the other mode to the current pose, then switch"
    bl_options = {"REGISTER", "UNDO"}
    limb: bpy.props.StringProperty()
    to: bpy.props.StringProperty()

    def execute(self, context):
        snap(context.object, self.limb, self.to, key=context.scene.tool_settings.use_keyframe_insert_auto)
        return {"FINISHED"}


class RIG_PT_controls(bpy.types.Panel):
    bl_space_type, bl_region_type, bl_category = "VIEW_3D", "UI", "Rig"
    bl_label = "Character controls"

    @classmethod
    def poll(cls, context):
        return context.object and context.object.type == "ARMATURE" and "control_rig" in context.object

    def draw(self, context):
        arm, col = context.object, self.layout.column()
        settings = arm.pose.bones[SETTINGS]
        for limb in ("arm.L", "arm.R", "leg.L", "leg.R"):
            box = col.box()
            box.prop(settings, f'["ik_{limb}"]', text=f"{limb}  FK - IK", slider=True)
            row = box.row(align=True)
            for to in ("FK", "IK"):
                op = row.operator("rig.snap_limb", text=f"Snap to {to}")
                op.limb, op.to = limb, to
        for k in sorted(settings.keys()):
            if k.startswith(("space_", "head_free", "arm_free", "leg_free")):
                col.prop(settings, f'["{k}"]', text=k)
        col.separator()
        for c in arm.data.collections:
            col.prop(c, "is_visible", text=c.name, toggle=True)


def register():
    for c in (RIG_OT_snap_limb, RIG_PT_controls):
        try:
            bpy.utils.unregister_class(getattr(bpy.types, c.__name__))
        except (AttributeError, RuntimeError):
            pass
        bpy.utils.register_class(c)


if __name__ == "__main__":         # Run Script; on file load Blender calls register() itself, and importing must not
    register()
