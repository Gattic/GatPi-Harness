"""Look at the animation: render frames side by side, with motion arcs, onion skins and a skeleton overlay.

    blender -b --python review_sheet.py -- shot.blend sheet.png --frames 1-24 [--views side,front] [--arcs hand.L,foot.L]
                                            [--onion] [--follow] [--crop arm.L] [--bones] [--cols 8] [--size 260]

--frames   1-24, 1-48:4 (every 4th) or 1,5,9.5 (fractions allowed). Use CONSECUTIVE frames to judge limbs: a sheet that
           skips frames shows good poses and hides every pop, ripple and slide.
--views    front, back, left, right, side (= left), top, 34 (three-quarter), cam (the scene camera), relative to where the character faces
--arcs     draws the path of these joints, one dot per frame: dot spacing IS the timing, kinks are broken arcs.
           Roles from bonemap.py (hand.L, head, foot.R, spine.0) or real bone names
--onion    all frames in one picture per view, instead of a grid: line of action and spacing at a glance
--follow   keep the character centred (travelling shots); otherwise the framing is fixed, which is what shows sliding
--crop     fill the cell with one limb: arm.L, leg.R, hand.L, head
--ghost    another file with the same action, drawn as a skeleton in red under the current one (before/after)

Renders with Cycles on the CPU, so it works on a server with no display or GPU. Nothing in the scene is saved.
"""
import argparse
import math
import os
import sys
import tempfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
sys.dont_write_bytecode = True  # skills are installed by digest: leave no __pycache__ beside the scripts
import bpy
import numpy as np
from mathutils import Matrix, Vector

import bl
import bonemap

FONT = {  # 3 x 5 pixel digits, rows top to bottom, bits left to right
    "0": (7, 5, 5, 5, 7), "1": (2, 6, 2, 2, 7), "2": (7, 1, 7, 4, 7), "3": (7, 1, 7, 1, 7), "4": (5, 5, 7, 1, 1), "5": (7, 4, 7, 1, 7),
    "6": (7, 4, 7, 5, 7), "7": (7, 1, 1, 2, 2), "8": (7, 5, 7, 5, 7), "9": (7, 5, 7, 1, 7), ".": (0, 0, 0, 0, 2), "-": (0, 0, 7, 0, 0)}
INK = np.array([0.13, 0.14, 0.17])
PAPER = np.array([0.93, 0.93, 0.91])
HUES = [(0.86, 0.25, 0.20), (0.13, 0.42, 0.80), (0.10, 0.58, 0.36), (0.85, 0.55, 0.08), (0.55, 0.28, 0.72), (0.05, 0.60, 0.68)]


def parse_frames(text):
    out = []
    for part in text.split(","):
        if "-" in part[1:]:
            i = part.index("-", 1)
            span, _, step = part[i + 1:].partition(":")
            lo, hi, st = float(part[:i]), float(span), float(step or 1)
            out += [lo + k * st for k in range(int((hi - lo) / st + 1e-6) + 1)]
        else:
            out.append(float(part))
    return out


class Canvas:
    """Rows run top to bottom."""

    def __init__(self, w, h):
        self.w, self.h = w, h
        self.px = np.tile(PAPER, (h, w, 1))

    def paste(self, rgba, x, y, alpha=1.0):
        h, w = rgba.shape[:2]
        a = rgba[..., 3:4] * alpha
        self.px[y:y + h, x:x + w] = self.px[y:y + h, x:x + w] * (1 - a) + rgba[..., :3] * a

    def dot(self, x, y, r, colour):
        x0, x1, y0, y1 = int(x - r - 1), int(x + r + 2), int(y - r - 1), int(y + r + 2)
        if x1 <= 0 or y1 <= 0 or x0 >= self.w or y0 >= self.h:
            return
        x0, y0 = max(0, x0), max(0, y0)
        yy, xx = np.mgrid[y0:min(self.h, y1), x0:min(self.w, x1)]
        a = np.clip(r + 0.5 - np.hypot(xx - x, yy - y), 0, 1)[..., None]
        view = self.px[y0:y0 + a.shape[0], x0:x0 + a.shape[1]]
        view[:] = view * (1 - a) + np.array(colour) * a

    def line(self, p, q, colour, width=1.2):
        n = int(max(abs(p[0] - q[0]), abs(p[1] - q[1])) * 1.4) + 1
        if n > 6000:
            return
        for i in range(n + 1):
            t = i / n
            self.dot(p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t, width / 2, colour)

    def text(self, s, x, y, scale=2, colour=INK):
        for ch in s:
            for r, bits in enumerate(FONT.get(ch, (0,) * 5)):
                for c in range(3):
                    if bits >> (2 - c) & 1:
                        self.px[y + r * scale:y + (r + 1) * scale, x + c * scale:x + (c + 1) * scale] = colour
            x += 4 * scale

    def save(self, path):
        img = bpy.data.images.new("sheet", self.w, self.h, alpha=False)
        rgba = np.ones((self.h, self.w, 4), np.float32)
        rgba[..., :3] = np.clip(self.px[::-1], 0, 1)
        img.pixels.foreach_set(rgba.ravel())
        img.filepath_raw, img.file_format = os.path.abspath(path), "PNG"
        img.save()


def facing(arm, m):
    """(left, forward, up) of the character in world space, at rest."""
    up = Vector((0, 0, 1))
    if m:
        left = bl.rest_head(arm, m["thigh.L"]) - bl.rest_head(arm, m["thigh.R"])
        left.z = 0
        left.normalize()
        return left, left.cross(up), up
    return Vector((1, 0, 0)), Vector((0, -1, 0)), up


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("file")
    ap.add_argument("out")
    ap.add_argument("--armature")
    ap.add_argument("--map")
    ap.add_argument("--action", help="play this action instead of the assigned one")
    ap.add_argument("--frames", help="default: about 12 frames over the action")
    ap.add_argument("--views", default="side,front")
    ap.add_argument("--arcs", default="")
    ap.add_argument("--onion", action="store_true")
    ap.add_argument("--follow", action="store_true")
    ap.add_argument("--crop")
    ap.add_argument("--bones", action="store_true", help="overlay the skeleton")
    ap.add_argument("--ghost")
    ap.add_argument("--cols", type=int, default=8)
    ap.add_argument("--size", type=int, default=260, help="cell height in pixels")
    ap.add_argument("--samples", type=int, default=6)
    ap.add_argument("--colour", action="store_true", help="keep the materials instead of clay")
    a = ap.parse_args(bl.script_args())
    bl.open_file(a.file)
    arm = bl.armature(a.armature)
    sc = bpy.context.scene
    if a.action:
        bl.assign_action(arm, bpy.data.actions[a.action])
    elif arm.animation_data is None or (arm.animation_data.action is None and not arm.animation_data.nla_tracks):
        if len(bpy.data.actions) == 1:
            bl.assign_action(arm, bpy.data.actions[0])
    m = None
    if a.map:
        m = bonemap.load(arm, a.map)
    else:
        try:
            m = bonemap.load(arm) if "bone_map" in arm else bonemap.recognise(bonemap.from_armature(arm))[0]
        except ValueError:
            pass                                        # creatures work too; only role names are unavailable
    roles = bonemap.flat(m) if m else {}

    def joint(name):
        b = roles.get(name, name)
        if b not in arm.pose.bones:
            sys.exit(f"No joint {name!r}. Roles: {sorted(roles)}")
        return b

    if a.frames:
        frames = parse_frames(a.frames)
    else:
        act = arm.animation_data.action if arm.animation_data else None
        lo, hi = act.frame_range if act else (sc.frame_current, sc.frame_current)
        step = max(1, round((hi - lo) / 11)) if hi > lo else 1
        frames = [lo + i * step for i in range(int((hi - lo) / step) + 1)]

    deform = {b.name for b in arm.data.bones if b.use_deform}
    if m and m.get("root"):
        deform.discard(m["root"])
    skeleton = [(b.name, next((c.name for c in b.children if c.name in deform), None)) for b in arm.data.bones if b.name in deform]
    arcs = [joint(x) for x in a.arcs.split(",") if x]
    crops = {"arm": ("upper_arm", "forearm", "hand"), "leg": ("thigh", "shin", "foot", "toe"), "hand": ("hand",), "head": ("head",), "foot": ("foot", "toe")}
    focus = None
    if a.crop:
        kind, _, s = a.crop.partition(".")
        focus = [joint(f"{x}.{s}" if s else x) for x in crops.get(kind, (a.crop,)) if (f"{x}.{s}" if s else x) in roles or kind not in crops]

    # ---- sample everything once, so framing and overlays agree with the picture
    meshes = [o for o in bl.skinned_meshes(arm) if o.visible_get() and not o.hide_render] or \
             [o for o in sc.objects if o.type == "MESH" and o.visible_get() and not o.hide_render and not o.name.startswith("WGT")]
    keep = {o.name for o in meshes}
    a.bones = a.bones or not meshes                     # a clip without a mesh is reviewed as a stick figure
    data = []

    def bounds():
        dg = bpy.context.evaluated_depsgraph_get()
        pts = []
        for o in meshes:
            ev = o.evaluated_get(dg)
            co = np.empty(len(ev.data.vertices) * 3, np.float32)
            ev.data.vertices.foreach_get("co", co)
            mw = np.array(ev.matrix_world)
            pts.append(co.reshape(-1, 3) @ mw[:3, :3].T + mw[:3, 3])
        return np.concatenate(pts) if pts else np.array([list(arm.matrix_world @ pb.head) for pb in arm.pose.bones if pb.name in deform])
    for f in frames:
        bl.set_frame(f)
        v = bounds()
        joints = {n: (np.array(arm.matrix_world @ arm.pose.bones[n].head), np.array(arm.matrix_world @ arm.pose.bones[n].tail)) for n, _ in skeleton}
        data.append({"lo": v.min(0), "hi": v.max(0), "joints": joints})

    ghost = None
    if a.ghost:
        here = bpy.context.scene
        names = [n for n, _ in skeleton]
        new = bl.import_file(a.ghost) if not a.ghost.endswith(".blend") else None
        if new is None:
            with bpy.data.libraries.load(os.path.abspath(a.ghost)) as (src, dst):
                dst.objects = [n for n in src.objects if n == arm.name]
            new = [o for o in dst.objects if o]
            for o in new:
                here.collection.objects.link(o)
        other = next(o for o in new if o.type == "ARMATURE")
        ghost = []
        for f in frames:
            bl.set_frame(f)
            ghost.append({n: (np.array(other.matrix_world @ other.pose.bones[n].head), np.array(other.matrix_world @ other.pose.bones[n].tail))
                          for n in names if n in other.pose.bones})
        for o in new:
            o.hide_render = True

    left, fwd, up = (np.array(x) for x in facing(arm, m))
    looks = {"front": -fwd, "back": fwd, "left": -left, "right": left, "side": -left, "top": -up - 1e-3 * fwd,
             "34": -(fwd + 0.75 * left + 0.35 * up)}       # direction the camera looks

    # ---- a neutral studio
    sc.render.engine = "CYCLES"
    sc.cycles.device, sc.cycles.samples, sc.cycles.use_denoising = "CPU", a.samples, False
    sc.cycles.max_bounces = 2
    sc.render.film_transparent = True
    sc.render.use_persistent_data = True
    sc.render.use_motion_blur = False
    sc.render.use_compositing = sc.render.use_sequencer = False
    sc.render.resolution_percentage = 100
    sc.render.image_settings.file_format, sc.render.image_settings.color_mode = "PNG", "RGBA"
    sc.view_settings.view_transform = "Standard"
    sc.view_settings.look = "None"
    own_camera = sc.camera
    for o in sc.objects:
        if o.type in ("MESH", "LIGHT", "CURVE", "FONT", "SURFACE", "META") and o.name not in keep:
            o.hide_render = True
    world = bpy.data.worlds.new("review")
    if bpy.app.version < (5, 0, 0):                       # later versions always use nodes and complain when asked
        world.use_nodes = True
    world.node_tree.nodes["Background"].inputs[0].default_value = (0.75, 0.80, 0.9, 1)
    world.node_tree.nodes["Background"].inputs[1].default_value = 0.55
    sc.world = world
    sun = bpy.data.objects.new("review sun", bpy.data.lights.new("review sun", "SUN"))
    sun.data.energy, sun.data.angle = 2.6, 0.2
    sc.collection.objects.link(sun)
    if not a.colour:
        clay = bpy.data.materials.new("review clay")
        clay.use_nodes = True
        bsdf = next(n for n in clay.node_tree.nodes if n.type == "BSDF_PRINCIPLED")
        bsdf.inputs["Base Color"].default_value = (0.42, 0.44, 0.48, 1)
        bsdf.inputs["Roughness"].default_value = 0.7
        bpy.context.view_layer.material_override = clay
    cam = bpy.data.objects.new("review camera", bpy.data.cameras.new("review camera"))
    cam.data.type = "ORTHO"
    sc.collection.objects.link(cam)

    lo_all, hi_all = np.min([d["lo"] for d in data], 0), np.max([d["hi"] for d in data], 0)
    size = max(float(np.linalg.norm(d["hi"] - d["lo"])) for d in data)
    floor = float(min(d["lo"][2] for d in data))

    def camera_for(view, i):
        """Returns world to pixel for one cell, after placing the camera."""
        d = data[i]
        if view == "cam":
            if not own_camera:
                sys.exit("--views cam needs a scene camera")
            sc.camera = own_camera
            aspect = sc_aspect
            from bpy_extras.object_utils import world_to_camera_view

            def to_px(p):
                c = world_to_camera_view(sc, own_camera, Vector(p))
                return c.x * cw, (1 - c.y) * ch
            return to_px
        look = looks[view] / np.linalg.norm(looks[view])
        right = np.cross(look, up)
        right /= np.linalg.norm(right)
        top = np.cross(right, look)
        if focus:
            pts = np.array([p for n in focus for p in d["joints"][n]])
            centre, span = (pts.min(0) + pts.max(0)) / 2, crop_span
        else:
            lo, hi = (d["lo"], d["hi"]) if a.follow else (lo_all, hi_all)
            centre, span = (lo + hi) / 2, spans[view]
        rot = Matrix((right, top, -look)).transposed()
        cam.matrix_world = Matrix.Translation(Vector(centre - look * size * 4)) @ rot.to_4x4()
        cam.data.ortho_scale = span * max(1.0, cw / ch)
        cam.data.clip_end = size * 20
        sun.matrix_world = (rot @ Matrix.Rotation(-0.7, 3, "X") @ Matrix.Rotation(-0.6, 3, "Y")).to_4x4()
        sc.camera = cam
        k = ch / span

        def to_px(p):
            v = np.asarray(p) - centre
            return cw / 2 + float(v @ right) * k, ch / 2 - float(v @ top) * k
        return to_px

    def side_hue(name):                                 # left blue, right red, trunk dark: crossings stay readable
        s = bonemap.Name(name).side
        return HUES[1] if s == "L" else HUES[0] if s == "R" else INK

    views = a.views.split(",")
    sc_aspect = sc.render.resolution_x / sc.render.resolution_y
    ch = a.size
    spans, widths = {}, []
    for v in views:
        if v == "cam":
            widths.append(sc_aspect)
            continue
        if v not in looks:
            sys.exit(f"Unknown view {v!r}; use {sorted(looks)} or cam")
        look = looks[v] / np.linalg.norm(looks[v])
        right = np.cross(look, up)
        right /= np.linalg.norm(right)
        top = np.cross(right, look)
        boxes = [(d["lo"], d["hi"]) for d in data] if a.follow else [(lo_all, hi_all)]
        w = max(float(np.abs(right) @ (hi - lo)) for lo, hi in boxes)
        h = max(float(np.abs(top) @ (hi - lo)) for lo, hi in boxes)
        spans[v] = 1.08 * max(h, w / 2.2)
        widths.append(max(0.45, min(2.2, w * 1.08 / spans[v])))
    crop_span = 0.0
    if focus:
        def reach(d):
            p = np.array([x for n in focus for x in d["joints"].get(n, ())])
            return float(np.linalg.norm(np.ptp(p, axis=0)))
        crop_span = 1.45 * max(reach(d) for d in data)
        widths = [1.0] * len(views)
    cw = int(ch * max(widths))
    sc.render.resolution_x, sc.render.resolution_y = cw, ch

    cells = [(v, i) for v in views for i in range(len(frames))]
    cols = 1 if a.onion else min(a.cols, len(frames))
    rows_per_view = 1 if a.onion else math.ceil(len(frames) / cols)
    sheet = Canvas(cw * (len(views) if a.onion else cols) + 2, (ch + 2) * (1 if a.onion else rows_per_view * len(views)) + 2)
    tmp = os.path.join(tempfile.mkdtemp(), "cell.png")
    for n, (v, i) in enumerate(cells):
        bl.set_frame(frames[i])
        to_px = camera_for(v, i)
        sc.render.filepath = tmp
        with bl.quiet():
            bpy.ops.render.render(write_still=True)
        img = bpy.data.images.load(tmp, check_existing=False)
        px = np.empty(cw * ch * 4, np.float32)
        img.pixels.foreach_get(px)
        bpy.data.images.remove(img)
        px = px.reshape(ch, cw, 4)[::-1]
        vi = views.index(v)
        x0, y0 = (vi * cw, 1) if a.onion else ((i % cols) * cw, (vi * rows_per_view + i // cols) * (ch + 2) + 1)
        part = Canvas(cw, ch)
        if a.onion:
            part.px = sheet.px[y0:y0 + ch, x0:x0 + cw].copy()
        ground = to_px((0, 0, floor))[1]
        if v not in ("top", "cam", "34") and 0 < ground < ch and (not a.onion or i == 0):
            part.px[int(ground):int(ground) + 1] = [0.6, 0.6, 0.6]
        if ghost:
            for name, (p, q) in ghost[i].items():
                part.line(to_px(p), to_px(q), HUES[0], 1.6)
        last = i == len(frames) - 1
        part.paste(px, 0, 0, 1.0 if not a.onion or last else 0.12 + 0.4 * i / max(1, len(frames) - 1))
        if a.bones:
            for name, (p, q) in data[i]["joints"].items():
                part.line(to_px(p), to_px(q), (0.95, 0.75, 0.1) if meshes else side_hue(name), 1.6 if meshes else 3.0)
        for k, b in enumerate(arcs):
            pts = [to_px(d["joints"][b][0] if b in d["joints"] else p) for d in data] if not a.follow and not focus else []
            upto = len(pts) if a.onion else i + 1
            if a.onion and not last:
                break
            colour = HUES[k % len(HUES)]
            for p, q in zip(pts[:upto], pts[1:upto]):
                part.line(p, q, colour, 1.2)
            for p in pts[:upto]:
                part.dot(*p, 2.4, colour)
        sheet.px[y0:y0 + ch, x0:x0 + cw] = part.px
        if not a.onion:
            sheet.text(f"{frames[i]:g}", x0 + 5, y0 + 5)
    sheet.save(a.out)
    print(f"SHEET {os.path.abspath(a.out)} {sheet.w}x{sheet.h}: views {views}, frames {[round(f, 2) for f in frames]}")


if __name__ == "__main__":
    main()
