"""Render a character into a sprite sheet: N directions x frames, one scale, one foot point, hard pixels, a palette, and the data an engine needs.

    blender -b --python sprite_sheet.py -- char.blend hero.png [--actions walk,idle,attack] [--dirs 8|4|2|1] [--view iso|side|top|tactics|AZ,EL]
        [--cell 64] [--height 48] [--every 2 | --frames 8] [--palette 16 | --palette colours.png] [--bands 3] [--outline 1a1a2e]
        [--colour] [--in-place] [--loop walk,idle] [--only Body,Hair]

  --cell      size of a cell in pixels (w or WxH); --height = how many pixels tall the figure stands (scale is the same in every cell)
  --view      iso 30 deg above (2:1 tiles), side 0, top 60, tactics 45
  --every     keep every n-th frame; --frames = this many, evenly spread; a loop's last frame (the same as the first) is dropped
  --palette   number of colours, chosen over all cells at once, or a picture or .hex/.gpl file that contains the allowed ones
  --bands     light in this many flat steps (0 = as rendered); --outline adds a one-pixel line in this colour
Writes hero.png and hero.json (frames, pivots, directions, fps, loops). The foot point lies on the same whole pixel in every cell, so the
sprite does not swim. Direction 0 looks at the viewer, the others follow clockwise seen from above (S, SW, W, NW, N, NE, E, SE).
"""
import argparse
import json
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
import preview

VIEWS = {"iso": 30.0, "side": 0.0, "top": 60.0, "tactics": 45.0}
COMPASS = {8: ["S", "SW", "W", "NW", "N", "NE", "E", "SE"], 4: ["S", "W", "N", "E"], 2: ["W", "E"], 1: ["S"]}


def read_image(path):
    im = bpy.data.images.load(os.path.abspath(path), check_existing=False)
    im.colorspace_settings.name = "Non-Color"                         # the numbers in the file, not light
    w, h = im.size
    px = np.empty(w * h * 4, np.float32)
    im.pixels.foreach_get(px)
    bpy.data.images.remove(im)
    return px.reshape(h, w, 4)[::-1].copy()


def write_image(path, px):
    h, w = px.shape[:2]
    im = bpy.data.images.new("sheet", w, h, alpha=True)
    im.colorspace_settings.name = "Non-Color"
    im.alpha_mode = "STRAIGHT"
    im.pixels.foreach_set(px[::-1].astype(np.float32).ravel())
    im.filepath_raw, im.file_format = os.path.abspath(path), "PNG"
    im.save()
    bpy.data.images.remove(im)


def lab(c):
    """sRGB to OKLab: distances there are what the eye sees."""
    x = np.where(c <= 0.04045, c / 12.92, ((c + 0.055) / 1.055) ** 2.4)
    m = np.cbrt(np.maximum(x @ np.array([[0.4122214708, 0.2119034982, 0.0883024619], [0.5363325363, 0.6806995451, 0.2817188376], [0.0514459929, 0.1073969566, 0.6299787005]]), 0))
    return m @ np.array([[0.2104542553, 1.9779984951, 0.0259040371], [0.7936177850, -2.4285922050, 0.7827717662], [-0.0040720468, 0.4505937099, -0.8086757660]])


def read_palette(path):
    if path.lower().endswith((".hex", ".txt", ".gpl")):
        out = []
        with open(path, encoding="utf-8") as f:
            for x in f:
                p = x.split()
                if len(p) == 1 and len(p[0].lstrip("#")) == 6:
                    out.append([int(p[0].lstrip("#")[i:i + 2], 16) / 255 for i in (0, 2, 4)])
                elif len(p) >= 3 and all(v.isdigit() for v in p[:3]):
                    out.append([int(v) / 255 for v in p[:3]])
        return np.array(out)
    px = read_image(path).reshape(-1, 4)
    return np.unique(np.round(px[px[:, 3] > 0.5][:, :3] * 255), axis=0) / 255


def make_palette(c, k, seed=0):
    """k colours for all pixels c (n x 3): k-means in OKLab, darkest and lightest kept."""
    rng = np.random.default_rng(seed)
    u, n = np.unique(np.round(c * 63), axis=0, return_counts=True)
    u, n = u / 63, np.sqrt(n)                                        # small bright details count for more than their area
    if len(u) <= k:
        return u
    L = lab(u)
    C = [L[L[:, 0].argmin()], L[L[:, 0].argmax()]]
    while len(C) < k:
        d = np.min([((L - x) ** 2).sum(1) for x in C], 0) * n
        C.append(L[rng.choice(len(L), p=d / d.sum())] if rng.random() < 0.3 else L[d.argmax()])
    C = np.array(C)
    for _ in range(30):
        j = ((L[:, None] - C[None]) ** 2).sum(2).argmin(1)
        C = np.array([np.average(L[j == i], axis=0, weights=n[j == i]) if (j == i).any() else C[i] for i in range(k)])
    j = ((L[:, None] - C[None]) ** 2).sum(2).argmin(1)
    return np.array([u[j == i][((L[j == i] - C[i]) ** 2).sum(1).argmin()] for i in range(k) if (j == i).any()])


def surface(obs, most=6000):
    """Points of everything that is drawn, as it stands on this frame."""
    dep, out = bpy.context.evaluated_depsgraph_get(), []
    for o in obs:
        e = o.evaluated_get(dep)
        me = e.to_mesh()
        c = np.zeros(len(me.vertices) * 3)
        me.vertices.foreach_get("co", c)
        M = np.array(e.matrix_world)
        out.append(c.reshape(-1, 3)[::max(1, len(me.vertices) * len(obs) // most)] @ M[:3, :3].T + M[:3, 3])
        e.to_mesh_clear()
    return np.concatenate(out)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("file")
    ap.add_argument("out")
    ap.add_argument("--actions")
    ap.add_argument("--dirs", type=int, default=8, choices=[1, 2, 4, 8])
    ap.add_argument("--view", default="iso")
    ap.add_argument("--cell", default="64")
    ap.add_argument("--height", type=int)
    ap.add_argument("--every", type=int)
    ap.add_argument("--frames", type=int)
    ap.add_argument("--palette")
    ap.add_argument("--bands", type=int, default=3)
    ap.add_argument("--outline")
    ap.add_argument("--colour", action="store_true")
    ap.add_argument("--in-place", action="store_true")
    ap.add_argument("--loop", default="")
    ap.add_argument("--only")
    ap.add_argument("--over", type=int, default=4, help="rendered this many times larger, then reduced")
    a = ap.parse_args(bl.script_args())
    bl.open_file(a.file)
    sc = bpy.context.scene
    fps = sc.render.fps / sc.render.fps_base
    arm = next((o for o in sc.objects if o.type == "ARMATURE"), None)
    W, H = (int(x) for x in a.cell.split("x")) if "x" in a.cell else (int(a.cell),) * 2
    el = math.radians(VIEWS[a.view] if a.view in VIEWS else float(a.view.split(",")[1]))
    az0 = 0.0 if a.view in VIEWS else float(a.view.split(",")[0])
    only = set(a.only.split(",")) if a.only else None
    obs = [o for o in sc.objects if o.type in ("MESH", "CURVE", "FONT") and o.visible_get() and not o.hide_render and not o.name.startswith("WGT") and (not only or o.name in only)]
    if not obs:
        sys.exit("STOP: nothing visible to render")
    for o in sc.objects:
        o.hide_render = o not in obs
    acts = []
    if a.actions:
        for n in a.actions.split(","):
            acts.append(bpy.data.actions.get(n.strip()) or sys.exit(f"STOP: no action {n!r}; there are {[x.name for x in bpy.data.actions]}"))
    elif arm and arm.animation_data and arm.animation_data.action:
        acts = [arm.animation_data.action]
    loops = {x.strip() for x in a.loop.split(",") if x.strip()}
    root = None
    if arm:
        root = next((b for b in arm.data.bones if b.use_deform and any(k in b.name.lower() for k in ("pelvis", "hips", "hip"))), None) or next((b for b in arm.data.bones if not b.parent), None)
    # ---- which frames, and where the figure stands on them
    clips = []
    for act in acts or [None]:
        if act:
            bl.assign_action(arm, act)
        lo, hi = (round(x) for x in act.frame_range) if act else (sc.frame_current, sc.frame_current)
        loop = bool(act) and act.name in loops
        n = hi - lo + (0 if loop else 1)
        fr = [lo + round(i * n / a.frames) for i in range(a.frames)] if a.frames and a.frames < n else list(range(lo, lo + n, a.every or 1))
        if loop and a.every and n % a.every:
            print(f"  << {act.name}: {n} frames do not divide by {a.every}: the loop will limp. --frames {round(n / a.every)} spreads them evenly")
        clips.append({"name": act.name if act else "still", "act": act, "frames": fr, "loop": loop, "fps": fps * len(fr) / n if n else fps})
    if arm:
        bl.set_frame(clips[0]["frames"][0])
    foot0, tall = None, 0.0
    data = {}
    for c in clips:
        if c["act"]:
            bl.assign_action(arm, c["act"])
        for f in c["frames"]:
            bl.set_frame(f)
            P = surface(obs)
            r = np.array(arm.matrix_world @ arm.pose.bones[root.name].head) if root else np.zeros(3)
            if foot0 is None:
                foot0 = np.array([r[0], r[1], 0.0 if abs(P[:, 2].min()) < 0.15 * np.ptp(P[:, 2]) else P[:, 2].min()])
                tall = P[:, 2].max() - foot0[2]
            if f == c["frames"][0]:
                r0 = r
            move = (r - r0) * (1, 1, 0) if a.in_place else np.zeros(3)
            data[(c["name"], f)] = (P, foot0 + move)
    # ---- one scale for all: the figure stands --height pixels tall
    px = a.height or round(0.72 * H)
    ppu = px / (tall * math.cos(el) + 1e-9) if el < math.radians(75) else px / tall
    dirs = COMPASS[a.dirs]
    angle = {d: math.radians(az0 + i * 360 / a.dirs) for i, d in enumerate(dirs)} if a.dirs != 2 else {"W": math.radians(az0 + 90), "E": math.radians(az0 - 90)}

    def axes(d):
        """Camera axes when the figure (facing -Y) is turned to direction d: the camera goes the other way round it."""
        z = angle[d]
        back = Vector((math.sin(z) * math.cos(el), -math.cos(z) * math.cos(el), math.sin(el)))
        right = Vector((math.cos(z), math.sin(z), 0))
        return right, back.cross(right), back
    lim = [1e9, 1e9, -1e9, -1e9]
    for d in dirs:
        r, u, _ = (np.array(v) for v in axes(d))
        for P, ft in data.values():
            q = (P - ft) * ppu
            x, y = q @ r, q @ u
            lim = [min(lim[0], x.min()), min(lim[1], y.min()), max(lim[2], x.max()), max(lim[3], y.max())]
    margin = 1 + (1 if a.outline else 0)
    pivot = [W // 2, H - margin - max(0, math.ceil(-lim[1]))]            # pixels from the top left of the cell; the ground under the figure
    need = (2 * math.ceil(max(-lim[0], lim[2])) + 2 * margin, math.ceil(lim[3]) + math.ceil(-lim[1]) + 2 * margin)
    if need[0] > W or need[1] > H:
        k = min((W - 2 * margin) / (need[0] - 2 * margin), (H - 2 * margin) / (need[1] - 2 * margin))
        print(f"  << poses need cells of {need[0]}x{need[1]}, not {W}x{H}: arms or weapons will be cut off. --cell {need[0]}x{need[1]}, or --height {int(px * k)}")
    # ---- render large, reduce
    sun = preview.studio(sc, not a.colour, 6)
    cam = bpy.data.objects.new("sprite camera", bpy.data.cameras.new("sprite camera"))
    cam.data.type = "ORTHO"
    sc.collection.objects.link(cam)
    sc.camera = cam
    k = a.over
    sc.render.resolution_x, sc.render.resolution_y = W * k, H * k
    cam.data.ortho_scale = max(W, H) / ppu
    far = 10 * tall
    cam.data.clip_end = 4 * far
    tmp = os.path.join(tempfile.mkdtemp(prefix="sprite_"), "r.png")
    cells = []
    for c in clips:
        if c["act"]:
            bl.assign_action(arm, c["act"])
        for d in dirs:
            r, u, b = axes(d)
            R = Matrix([r, u, b]).transposed()
            sun.matrix_world = (R @ Matrix.Rotation(-0.75, 3, "X") @ Matrix.Rotation(-0.65, 3, "Y")).to_4x4()
            for f in c["frames"]:
                bl.set_frame(f)
                ft = Vector(data[(c["name"], f)][1])
                cam.matrix_world = Matrix.Translation(ft + r * ((W / 2 - pivot[0]) / ppu) + u * ((pivot[1] - H / 2) / ppu) + b * far) @ R.to_4x4()
                sc.render.filepath = tmp
                with bl.quiet():
                    bpy.ops.render.render(write_still=True)
                big = read_image(tmp).reshape(H, k, W, k, 4).swapaxes(1, 2).reshape(H, W, k * k, 4)
                al = big[..., 3]
                cover = al.mean(2)
                rgb = (big[..., :3] * al[..., None]).sum(2) / np.maximum(al.sum(2), 1e-6)[..., None]
                cells.append(np.dstack([rgb, cover]))
    sheet = np.array(cells)
    solid = sheet[..., 3] >= 0.5                                      # a pixel is there or it is not
    rgb = np.clip(sheet[..., :3], 0, 1)
    if a.bands:
        v = rgb.max(-1)
        lo_, hi_ = np.percentile(v[solid], [2, 98])
        s = np.clip((v - lo_) / max(hi_ - lo_, 1e-6), 0, 0.999)
        flat = lo_ + (np.floor(s * a.bands) + 0.5) / a.bands * (hi_ - lo_)
        rgb = rgb * (flat / np.maximum(v, 1e-6))[..., None]
    lone = 0
    if solid.any():                                                   # single stray pixels flicker: they go
        n4 = sum(np.roll(solid, s, ax) for s, ax in ((1, 1), (-1, 1), (1, 2), (-1, 2)))
        lone = int((solid & (n4 == 0)).sum())
        solid = solid & (n4 > 0)
    line = np.zeros_like(solid)
    if a.outline:
        line = ~solid & (np.roll(solid, 1, 1) | np.roll(solid, -1, 1) | np.roll(solid, 1, 2) | np.roll(solid, -1, 2))
        line[:, 0], line[:, -1], line[:, :, 0], line[:, :, -1] = (line[:, 0] & solid[:, 1], line[:, -1] & solid[:, -2], line[:, :, 0] & solid[:, :, 1], line[:, :, -1] & solid[:, :, -2])
    used = None
    if a.palette:
        pal = make_palette(rgb[solid], int(a.palette) - (1 if a.outline else 0)) if a.palette.isdigit() else read_palette(a.palette)
        near = lab(pal)
        c_, back = np.unique(np.round(rgb[solid] * 255).astype(int), axis=0, return_inverse=True)
        j = ((lab(c_ / 255.0)[:, None] - near[None]) ** 2).sum(2).argmin(1)
        rgb[solid] = pal[j][back.ravel()]
        used = len(np.unique(j)) + (1 if a.outline else 0)
    if a.outline:
        rgb[line] = [int(a.outline.lstrip("#")[i:i + 2], 16) / 255 for i in (0, 2, 4)]
    img = np.concatenate([np.where((solid | line)[..., None], rgb, 0), (solid | line)[..., None].astype(float)], -1)
    # ---- lay out: a row per clip and direction
    rows = [(c, d) for c in clips for d in dirs]
    cols = max(len(c["frames"]) for c in clips)
    atlas = np.zeros((len(rows) * H, cols * W, 4))
    meta = {"image": os.path.basename(a.out), "cell": [W, H], "pivot": pivot, "pixels_per_unit": round(ppu, 4), "elevation": round(math.degrees(el), 3), "directions": dirs, "clips": {}}
    i, touch, feet = 0, [], []
    for y, (c, d) in enumerate(rows):
        e = meta["clips"].setdefault(c["name"], {"fps": round(c["fps"], 3), "loop": c["loop"], "frames": len(c["frames"]), "rows": {}})
        e["rows"][d] = y
        for x in range(len(c["frames"])):
            cell = img[i]
            atlas[y * H:(y + 1) * H, x * W:(x + 1) * W] = cell
            al = cell[..., 3] > 0
            if al[0].any() or al[-1].any() or al[:, 0].any() or al[:, -1].any():
                touch.append(f"{c['name']}/{d}/{x}")
            if al.any():
                feet.append(np.nonzero(al.any(1))[0].max())
            i += 1
    os.makedirs(os.path.dirname(os.path.abspath(a.out)), exist_ok=True)
    write_image(a.out, atlas)
    with open(os.path.splitext(a.out)[0] + ".json", "w", encoding="utf-8") as f:
        json.dump(meta, f, indent=1)
    said = ", ".join(f"{c['name']} {len(c['frames'])}{' loop' if c['loop'] else ''} at {c['fps']:.1f} fps" for c in clips)
    print(f"SPRITES {a.out}: {atlas.shape[1]}x{atlas.shape[0]}, {len(cells)} cells of {W}x{H}, {len(dirs)} directions, clips {said}")
    print(f"  the figure stands {px} pixels tall, pivot at {pivot} in every cell; {used or 'full'} colours; {lone} stray pixels removed; lowest pixel between rows {min(feet)} and {max(feet)}")
    if touch:
        print(f"  << {len(touch)} cells touch the edge ({', '.join(touch[:4])}...): larger --cell or smaller --height")
    if max(atlas.shape[:2]) > 4096:
        print("  << wider or higher than 4096 pixels: split by clip, fewer frames or a smaller cell")


if __name__ == "__main__":
    main()
