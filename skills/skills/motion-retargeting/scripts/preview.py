"""Watch it: render any animated scene to a video or a contact sheet, on a machine without display or GPU.

    blender -b --python preview.py -- shot.(blend|glb|fbx) out.mp4|out.png [--view 34|side|front|back|top|cam|AZ,EL]
        [--frames 1-48] [--size 480] [--loops 3] [--follow OBJECT[:BONE]] [--action NAME] [--colour] [--samples 5] [--cols 8] [--only A,B]

  out.mp4   a clip with the frame number burnt in, at the scene's frame rate. --loops 3 repeats a cycle, the only honest way to judge it
  out.png   a sheet of all --frames in one picture, for looking at single frames without a player
Characters, machines, cloth, props: every visible mesh is shown, in neutral clay unless --colour. Without --view cam a fixed camera
frames the whole motion; --follow keeps an object or bone centred. For arcs, onion skins and skeletons use review_sheet.py.
Needs ffmpeg with an H.264 encoder on the PATH for video; without it the numbered frames are left in a folder beside the output.
"""
import argparse
import math
import os
import shutil
import subprocess
import sys
import tempfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
sys.dont_write_bytecode = True  # skills are installed by digest: leave no __pycache__ beside the scripts
import bpy
import numpy as np
from mathutils import Matrix, Vector

import bl
from review_sheet import Canvas, parse_frames

VIEWS = {"front": (0, 5), "34": (40, 14), "side": (90, 5), "back": (180, 5), "34back": (140, 14), "top": (0, 89.9)}


def studio(sc, clay=True, samples=5):
    """Neutral light and material, cheap settings. Returns the sun, to be turned with the camera."""
    sc.render.engine = "CYCLES"
    sc.cycles.device, sc.cycles.samples, sc.cycles.use_denoising = "CPU", samples, False
    sc.cycles.max_bounces = 2
    sc.render.film_transparent = True
    sc.render.use_persistent_data = True
    sc.render.use_motion_blur = sc.render.use_compositing = sc.render.use_sequencer = False
    sc.render.resolution_percentage = 100
    sc.render.image_settings.file_format, sc.render.image_settings.color_mode = "PNG", "RGBA"
    sc.view_settings.view_transform, sc.view_settings.look = "Standard", "None"
    world = bpy.data.worlds.new("review")
    if bpy.app.version < (5, 0, 0):                       # later versions always use nodes and complain when asked
        world.use_nodes = True
    world.node_tree.nodes["Background"].inputs[0].default_value = (0.75, 0.80, 0.9, 1)
    world.node_tree.nodes["Background"].inputs[1].default_value = 0.55
    sc.world = world
    for o in sc.objects:
        if o.type == "LIGHT":
            o.hide_render = True
    sun = bpy.data.objects.new("review sun", bpy.data.lights.new("review sun", "SUN"))
    sun.data.energy, sun.data.angle = 2.6, 0.2
    sc.collection.objects.link(sun)
    if clay:
        mat = bpy.data.materials.new("review clay")
        if bpy.app.version < (5, 0, 0):                       # later versions always use nodes and complain when asked
            mat.use_nodes = True
        bsdf = next(n for n in mat.node_tree.nodes if n.type == "BSDF_PRINCIPLED")
        bsdf.inputs["Base Color"].default_value = (0.42, 0.44, 0.48, 1)
        bsdf.inputs["Roughness"].default_value = 0.7
        bpy.context.view_layer.material_override = mat
    return sun


def points(obs):
    dg = bpy.context.evaluated_depsgraph_get()
    out = []
    for o in obs:
        e = o.evaluated_get(dg)
        try:
            me = e.to_mesh()
        except RuntimeError:
            continue
        if me and len(me.vertices):
            v = np.empty(len(me.vertices) * 3, np.float32)
            me.vertices.foreach_get("co", v)
            M = np.array(e.matrix_world)
            v = v.reshape(-1, 3) @ M[:3, :3].T + M[:3, 3]
            out.append(np.stack([v.min(0), v.max(0)]))
        e.to_mesh_clear()
    if not out:
        return None
    b = np.concatenate(out)
    lo, hi = b.min(0), b.max(0)
    return np.array([[x, y, z] for x in (lo[0], hi[0]) for y in (lo[1], hi[1]) for z in (lo[2], hi[2])])


def h264(exe):
    """Encoder options for the H.264 encoder this ffmpeg has: builds without libx264 usually carry OpenH264."""
    listed = subprocess.run([exe, "-hide_banner", "-encoders"], capture_output=True, text=True).stdout
    for name, quality in (("libx264", ["-crf", "20"]), ("libopenh264", ["-b:v", "4M"])):
        if f" {name} " in listed:
            return ["-c:v", name, *quality]
    return None


def video(frames, out, fps):
    """PNG files to mp4. False when there is no ffmpeg that can encode H.264."""
    exe = shutil.which("ffmpeg")
    codec = h264(exe) if exe else None
    if not codec:
        return False
    with tempfile.NamedTemporaryFile("w", suffix=".txt", delete=False) as f:
        f.write("".join(f"file '{p}'\nduration {1 / fps:.6f}\n" for p in frames) + f"file '{frames[-1]}'\n")
    subprocess.run([exe, "-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", f.name, "-vf", "pad=ceil(iw/2)*2:ceil(ih/2)*2,format=yuv420p",
                    "-r", f"{fps:g}", *codec, "-movflags", "+faststart", out], check=True)
    os.unlink(f.name)
    return True


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("file")
    ap.add_argument("out")
    ap.add_argument("--view", default="34")
    ap.add_argument("--frames")
    ap.add_argument("--size", type=int, default=480, help="picture height")
    ap.add_argument("--loops", type=int, default=1)
    ap.add_argument("--follow")
    ap.add_argument("--action")
    ap.add_argument("--only", help="show only these objects")
    ap.add_argument("--hide", default="", help="leave these objects out (name fragments)")
    ap.add_argument("--colour", action="store_true")
    ap.add_argument("--samples", type=int, default=5)
    ap.add_argument("--cols", type=int, default=8)
    ap.add_argument("--no-numbers", action="store_true")
    a = ap.parse_args(bl.script_args())
    bl.open_file(a.file)
    sc = bpy.context.scene
    if a.action:
        act = bpy.data.actions.get(a.action) or sys.exit(f"No action {a.action!r}; there are {[x.name for x in bpy.data.actions]}")
        hit = False
        for o in sc.objects:                             # a clip may drive several objects, one slot each
            for block in (o, getattr(o.data, "shape_keys", None) if o.type == "MESH" else None):
                if block and block.animation_data:
                    for t in block.animation_data.nla_tracks:
                        t.mute = True
                    if o.type == "ARMATURE" or not hasattr(act, "slots") or any(s.identifier[2:] == block.name for s in act.slots):
                        bl.assign_action(block, act)
                        hit = True
        if not hit:
            bl.assign_action(bl.armature(), act)
        sc.frame_start, sc.frame_end = (round(x) for x in act.frame_range)
    frames = parse_frames(a.frames) if a.frames else list(range(sc.frame_start, sc.frame_end + 1))
    sheet = a.out.lower().endswith(".png")
    if sheet and not a.frames and len(frames) > 24:
        frames = frames[:: math.ceil(len(frames) / 24)]
    only = set(a.only.split(",")) if a.only else None
    hide = [x for x in a.hide.split(",") if x]
    obs = [o for o in sc.objects if o.type in ("MESH", "CURVE", "SURFACE", "FONT", "META") and not o.hide_render and o.visible_get()
           and o.display_type not in ("WIRE", "BOUNDS") and not o.name.startswith("WGT") and (not only or o.name in only) and not any(h in o.name for h in hide)]
    if not obs:
        sys.exit("STOP: nothing visible to render")
    for o in sc.objects:
        if o not in obs:
            o.hide_render = True
    target = None
    if a.follow:
        name, _, bone = a.follow.partition(":")
        ob = bpy.data.objects.get(name) or sys.exit(f"No object {name!r}")
        target = (lambda: np.array(ob.matrix_world @ ob.pose.bones[bone].head)) if bone else lambda: np.array(ob.evaluated_get(bpy.context.evaluated_depsgraph_get()).matrix_world.translation)
    boxes, heads = [], []
    for f in frames:
        bl.set_frame(f)
        boxes.append(points(obs))
        heads.append(target() if target else np.zeros(3))
    boxes = [b if b is not None else np.zeros((8, 3)) for b in boxes]
    sun = studio(sc, not a.colour, a.samples)
    H = a.size
    if a.view == "cam":
        if not sc.camera:
            sys.exit("STOP: --view cam needs a scene camera")
        W = round(H * sc.render.resolution_x / sc.render.resolution_y)
    else:
        az, el = VIEWS[a.view] if a.view in VIEWS else (float(x) for x in a.view.split(","))
        az, el = math.radians(az), math.radians(el)
        back = np.array([math.sin(az) * math.cos(el), -math.cos(az) * math.cos(el), math.sin(el)])     # azimuth 0 looks at a character that faces -Y
        right = np.array([math.cos(az), math.sin(az), 0.0])
        top = np.cross(back, right)
        rel = [b - h for b, h in zip(boxes, heads)]
        pts = np.concatenate(rel)
        x, y = pts @ right, pts @ top
        cx, cy = (x.min() + x.max()) / 2, (y.min() + y.max()) / 2
        z = pts @ back
        cz = (z.min() + z.max()) / 2                      # a scene may stand far from the origin
        w, h = np.ptp(x) * 1.08 + 1e-6, np.ptp(y) * 1.08 + 1e-6
        ratio = min(2.4, max(0.5, w / h))
        W = round(H * ratio)
        cam = bpy.data.objects.new("review camera", bpy.data.cameras.new("review camera"))
        cam.data.type = "ORTHO"
        cam.data.ortho_scale = max(w, h * ratio) if ratio >= 1 else max(h, w / ratio)
        far = 4 * max(np.ptp(pts, axis=0).max(), 1e-3) + 1
        cam.data.clip_end = 4 * far
        rot = Matrix([right, top, back]).transposed()
        sc.collection.objects.link(cam)
        sc.camera = cam
        sun.matrix_world = (rot @ Matrix.Rotation(-0.7, 3, "X") @ Matrix.Rotation(-0.6, 3, "Y")).to_4x4()
    sc.render.resolution_x, sc.render.resolution_y = W, H
    folder = tempfile.mkdtemp(prefix="preview_")
    cells = []
    for i, f in enumerate(frames):
        bl.set_frame(f)
        if a.view == "cam":                              # cuts are timeline markers with a camera
            cut = [m for m in sc.timeline_markers if m.camera and m.frame <= f]
            if cut:
                sc.camera = max(cut, key=lambda m: m.frame).camera
            sun.matrix_world = (sc.camera.matrix_world.to_3x3().normalized() @ Matrix.Rotation(-0.7, 3, "X") @ Matrix.Rotation(-0.6, 3, "Y")).to_4x4()
        else:
            c = heads[i] + right * cx + top * cy + back * (cz + far)
            cam.matrix_world = Matrix.Translation(Vector(c)) @ rot.to_4x4()
        sc.render.filepath = os.path.join(folder, "r.png")
        with bl.quiet():
            bpy.ops.render.render(write_still=True)
        img = bpy.data.images.load(sc.render.filepath, check_existing=False)
        px = np.empty(W * H * 4, np.float32)
        img.pixels.foreach_get(px)
        bpy.data.images.remove(img)
        cell = Canvas(W, H)
        cell.paste(px.reshape(H, W, 4)[::-1], 0, 0)
        if not a.no_numbers:
            cell.text(f"{f:g}", 8, 8, max(2, H // 160))
        if sheet:
            cells.append(cell)
        else:
            p = os.path.join(folder, f"f{i:05d}.png")
            cell.save(p)
            cells.append(p)
    os.makedirs(os.path.dirname(os.path.abspath(a.out)), exist_ok=True)
    fps = sc.render.fps / sc.render.fps_base
    if sheet:
        cols = min(a.cols, len(cells))
        rows = math.ceil(len(cells) / cols)
        big = Canvas(cols * W + (cols - 1) * 4, rows * H + (rows - 1) * 4)
        for i, c in enumerate(cells):
            x, y = i % cols * (W + 4), i // cols * (H + 4)
            big.px[y:y + H, x:x + W] = c.px
        big.save(a.out)
        print(f"SHEET {a.out} {big.w}x{big.h}: frames {[round(f, 2) for f in frames]}")
    elif video(cells * a.loops, os.path.abspath(a.out), fps):
        print(f"VIDEO {a.out} {W}x{H}, {len(cells)} frames x {a.loops} at {fps:g} fps, {len(cells) * a.loops / fps:.1f} s")
    else:
        keep = os.path.splitext(os.path.abspath(a.out))[0] + "_frames"
        shutil.copytree(folder, keep, dirs_exist_ok=True)
        print(f"NOTE no ffmpeg with an H.264 encoder on this machine: numbered frames are in {keep}")
    shutil.rmtree(folder, ignore_errors=True)


if __name__ == "__main__":
    main()
