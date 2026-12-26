"""Work from a reference: put a photo, drawing or video frame next to the same frame of the rig, and measure how the limbs differ.

    blender -b --python beside.py -- shot.blend out.png --ref pose.jpg --frame 8 [--view 34|side|AZ,EL] [--box X,Y,W,H]
        [--marks marks.json] [--find-view]
    blender -b --python beside.py -- video.mp4 chart.png --chart [--every 2] [--from 1.0 --to 2.5]        read the timing of a video

Shows reference, render, and the reference with the rig's outline in red, scaled to the same body height. --box is where the figure
stands in the reference, as fractions of its width and height from the top left; needed unless the picture has a transparent background.

--marks turns looking into numbers. Look at the reference and write down where joints are, as fractions from the top left:
    {"head": [0.51, 0.12], "hand.R": [0.22, 0.30], "forearm.R": [0.35, 0.34], "upper_arm.R": [0.46, 0.27], "hips": [0.52, 0.55], ...}
(a name stands for the joint where that bone begins: "forearm.R" is the right elbow.) The rig is projected into the view, both figures
are laid on each other by size and place, and for each limb you get its turn in the picture: positive = turn it clockwise.
--find-view tries all camera angles and says from where the reference was most likely seen, given the pose the rig has now.
A picture is flat: limbs pointing at the camera look short. Read depth from overlap and size, and say when you had to guess.
"""
import argparse
import json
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

import bl
import bonemap
from preview import VIEWS
from review_sheet import Canvas

LIMBS = [("spine", "hips", "head"), ("shoulders", "upper_arm.R", "upper_arm.L"), ("pelvis", "thigh.R", "thigh.L")] + \
        [(f"{n}.{s}", f"{a}.{s}", f"{b}.{s}") for s in "LR" for n, a, b in (("upper arm", "upper_arm", "forearm"), ("forearm", "forearm", "hand"), ("thigh", "thigh", "shin"), ("shin", "shin", "foot"), ("foot", "foot", "toe"))]


def load(path):
    img = bpy.data.images.load(os.path.abspath(path), check_existing=False)
    w, h = img.size
    px = np.empty(w * h * 4, np.float32)
    img.pixels.foreach_get(px)
    bpy.data.images.remove(img)
    return px.reshape(h, w, 4)[::-1]


def resize(px, w, h):
    """Box filter down, nearest up: enough for looking."""
    H, W = px.shape[:2]
    ys, xs = np.linspace(0, H, h + 1), np.linspace(0, W, w + 1)
    c = np.cumsum(np.cumsum(np.pad(px, ((1, 0), (1, 0), (0, 0))), 0, dtype=np.float64), 1, dtype=np.float64)
    y0, y1 = ys[:-1].astype(int), np.maximum(ys[1:].astype(int), ys[:-1].astype(int) + 1)
    x0, x1 = xs[:-1].astype(int), np.maximum(xs[1:].astype(int), xs[:-1].astype(int) + 1)
    y1, x1 = np.minimum(y1, H), np.minimum(x1, W)
    s = c[y1][:, x1] - c[y0][:, x1] - c[y1][:, x0] + c[y0][:, x0]
    return (s / ((y1 - y0)[:, None] * (x1 - x0)[None])[..., None]).astype(np.float32)


def chart(a):
    exe = shutil.which("ffmpeg") or sys.exit("STOP: ffmpeg is needed to read a video")
    rate = subprocess.run([shutil.which("ffprobe") or "ffprobe", "-v", "error", "-select_streams", "v", "-show_entries", "stream=r_frame_rate", "-of", "csv=p=0", a.file], capture_output=True, text=True).stdout.strip().split(",")[0]
    num, _, den = rate.partition("/")
    fps = float(num) / float(den or 1)
    d = tempfile.mkdtemp()
    cut = (["-ss", str(a.start)] if a.start else []) + ["-i", a.file] + (["-t", str(a.end - (a.start or 0))] if a.end else [])
    subprocess.run([exe, "-loglevel", "error", *cut, "-vf", f"select=not(mod(n\\,{a.every})),scale=-2:{a.size}", "-vsync", "0", os.path.join(d, "%05d.png")], check=True)
    files = sorted(os.listdir(d))[:200]
    if not files:
        sys.exit("STOP: no frames in that range")
    first = round((a.start or 0) * fps)
    cells = []
    for i, f in enumerate(files):
        px = load(os.path.join(d, f))
        c = Canvas(px.shape[1], px.shape[0])
        c.px[:] = px[..., :3]
        n = f"{first + i * a.every}"
        c.px[4:22, 4:12 + 8 * len(n)] = (0.95, 0.95, 0.93)
        c.text(n, 8, 8, 2)
        cells.append(c)
    W, H = cells[0].w, cells[0].h
    cols = max(1, min(a.cols, len(cells)))
    big = Canvas(cols * (W + 4), math.ceil(len(cells) / cols) * (H + 4))
    for i, c in enumerate(cells):
        x, y = i % cols * (W + 4), i // cols * (H + 4)
        big.px[y:y + H, x:x + W] = c.px
    big.save(a.out)
    shutil.rmtree(d, ignore_errors=True)
    print(f"CHART {a.out}: every {a.every}. frame of {fps:g} fps, numbered from the start of the video. Note the frame of each contact, extreme and hold, then divide by {fps / 24:.3g} for keys at 24")


def axes(az, el):
    az, el = math.radians(az), math.radians(el)
    back = np.array([math.sin(az) * math.cos(el), -math.cos(az) * math.cos(el), math.sin(el)])
    right = np.array([math.cos(az), math.sin(az), 0.0])
    return right, np.cross(back, right)


def lay_over(A, B):
    """Scale and shift that lay points A on B, and the mean distance left."""
    ca, cb = A.mean(0), B.mean(0)
    s = float(np.sum((A - ca) * (B - cb)) / max(np.sum((A - ca) ** 2), 1e-12))
    s = max(s, 1e-6)
    return s, cb - s * ca, float(np.linalg.norm(s * (A - ca) - (B - cb), axis=1).mean())


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("file")
    ap.add_argument("out")
    ap.add_argument("--ref")
    ap.add_argument("--frame", type=float)
    ap.add_argument("--view", default="34")
    ap.add_argument("--box")
    ap.add_argument("--marks")
    ap.add_argument("--find-view", action="store_true")
    ap.add_argument("--action")
    ap.add_argument("--map")
    ap.add_argument("--size", type=int, default=420)
    ap.add_argument("--chart", action="store_true")
    ap.add_argument("--every", type=int, default=2)
    ap.add_argument("--from", dest="start", type=float)
    ap.add_argument("--to", dest="end", type=float)
    ap.add_argument("--cols", type=int, default=10)
    a = ap.parse_args(bl.script_args())
    if a.chart:
        a.size = 200 if a.size == 420 else a.size
        return chart(a)
    if not a.ref:
        sys.exit("STOP: --ref PICTURE, or --chart for a video")
    bl.open_file(a.file)
    arm = bl.armature()
    if a.action:
        bl.assign_action(arm, bpy.data.actions[a.action])
    flat = bonemap.flat(bonemap.load(arm, a.map))
    f = a.frame if a.frame is not None else bpy.context.scene.frame_current
    bl.set_frame(f)
    J = {r: np.array(bl.world(arm, b).translation) for r, b in flat.items()}
    # views are named from the character, wherever it faces in the world
    left = np.array(bl.rest_head(arm, flat["thigh.L"]) - bl.rest_head(arm, flat["thigh.R"]))
    turned = math.degrees(math.atan2(left[1], left[0]))
    ref = load(a.ref)
    H0, W0 = ref.shape[:2]
    alpha = ref[..., 3]
    if a.box:
        bx, by, bw, bh = (float(x) for x in a.box.split(","))
        box = (bx * W0, by * H0, bw * W0, bh * H0)
    elif alpha.min() < 0.5:
        ys, xs = np.where(alpha > 0.5)
        box = (xs.min(), ys.min(), np.ptp(xs), np.ptp(ys))
    else:
        box = (0, 0, W0, H0)
        if not a.marks:
            print("NOTE no --box: the figure is assumed to fill the picture")
    marks = json.load(open(a.marks)) if a.marks else None
    az, el = VIEWS[a.view] if a.view in VIEWS else (float(x) for x in a.view.split(","))
    place = None
    if marks:
        names = [n for n in marks if n in J]
        if unknown := [n for n in marks if n not in J]:
            print(f"NOTE ignored marks {unknown}; known: hips, head, spine.N, neck.N, clavicle/upper_arm/forearm/hand/thigh/shin/foot/toe with .L or .R")
        if len(names) < 4:
            sys.exit("STOP: at least four marks are needed")
        B = np.array([[marks[n][0] * W0, marks[n][1] * H0] for n in names])
        P = np.array([J[n] for n in names])

        def project(az, el):
            r, t = axes(az + turned, el)
            return np.stack([P @ r, -(P @ t)], 1)

        if a.find_view:
            tries = sorted((lay_over(project(x, y), B)[2], x, y) for x in range(-180, 180, 5) for y in (-20, 0, 10, 25, 45))
            tall = np.ptp(B[:, 1])
            for d, x, y in [tries[0]] + [q for q in tries if abs((q[1] - tries[0][1] + 180) % 360 - 180) > 40][:1]:
                print(f"VIEW {x},{y}: joints {d / tall:.1%} of the figure's height apart")
            _, az, el = tries[0]
        A = project(az, el)
        s, shift, rest = lay_over(A, B)
        place = (s, shift)
        tall = np.ptp(B[:, 1])
        print(f"joints lie {rest / tall:.1%} of the figure's height apart on average, seen from {az:g},{el:g}")
        at = dict(zip(names, zip(s * A + shift, B)))
        for n in sorted(at, key=lambda n: -np.linalg.norm(at[n][0] - at[n][1]))[:5]:
            d = (at[n][1] - at[n][0]) / tall * 100
            print(f"  {n:13s} should be {abs(d[0]):4.1f} % further {'right' if d[0] > 0 else 'left'} and {abs(d[1]):4.1f} % {'lower' if d[1] > 0 else 'higher'} in the picture")
        for n, p, q in LIMBS:
            if p in at and q in at:
                u, v = at[q][0] - at[p][0], at[q][1] - at[p][1]
                turn = (math.degrees(math.atan2(v[1], v[0]) - math.atan2(u[1], u[0])) + 180) % 360 - 180
                size = np.linalg.norm(v) / max(np.linalg.norm(u), 1e-6)
                mark = "  <<" if abs(turn) > 12 and np.linalg.norm(v) > 0.04 * tall else ""
                note = ", looks shorter in the reference: points more towards or away from the camera" if size < 0.75 else ", looks longer in the reference: lies flatter in the picture" if size > 1.33 else ""
                print(f"  {n:13s} turn {turn:+5.0f} deg{note}{mark}")
    # ---- the pictures
    tmp = tempfile.mkdtemp()
    code = [sys.executable] if not bpy.app.binary_path else [bpy.app.binary_path, "-b", "--python"]
    here = os.path.join(os.path.dirname(os.path.abspath(__file__)), "preview.py")
    big = max(a.size, 420) * 2
    cmd = [*code, here, *(["--"] if bpy.app.binary_path else []), os.path.abspath(a.file), os.path.join(tmp, "r.png"), "--frames", f"{f:g}", "--view", f"{az + turned:g},{el:g}", "--size", str(big), "--no-numbers"]
    r = subprocess.run(cmd + (["--action", a.action] if a.action else []), capture_output=True, text=True)
    if not os.path.exists(os.path.join(tmp, "r.png")):
        sys.exit("STOP: the render failed\n" + (r.stdout + r.stderr)[-800:])
    shot = load(os.path.join(tmp, "r.png"))[..., :3]
    shutil.rmtree(tmp, ignore_errors=True)
    body = np.linalg.norm(shot - np.array([0.93, 0.93, 0.91]), axis=2) > 0.06
    ys, xs = np.where(body)
    x0, x1, y0, y1 = xs.min(), xs.max(), ys.min(), ys.max()
    k = a.size / box[3] * 0.9                                                # reference pixels to sheet pixels
    rw, rh = round(W0 * k), round(H0 * k)
    R = resize(ref, rw, rh)
    R = R[..., :3] * R[..., 3:4] + np.array([0.93, 0.93, 0.91]) * (1 - R[..., 3:4])
    if place:                                                                # joints decide size and place
        unit = (y1 - y0) / max(1e-6, _span(arm, az + turned, el))
        scale = place[0] * k / unit
    else:
        scale = box[3] * k / (y1 - y0)
    sw, sh = max(1, round(shot.shape[1] * scale)), max(1, round(shot.shape[0] * scale))
    S = resize(np.dstack([shot, body.astype(np.float32)]), sw, sh)
    if place:
        r, t = axes(az + turned, el)
        ox, oy = _corner(arm, r, t)
        px = (np.array([ox, oy]) * place[0] + place[1]) * k
        dx, dy = round(px[0] - x0 * scale), round(px[1] - y0 * scale)
    else:
        dx = round((box[0] + box[2] / 2) * k - (x0 + x1) / 2 * scale)
        dy = round((box[1] + box[3]) * k - y1 * scale)
    out = Canvas(rw * 3 + 16, rh)
    out.px[:, :rw] = R
    frame = np.tile(np.array([0.93, 0.93, 0.91]), (rh, rw, 1))
    mask = np.zeros((rh, rw))
    ya, yb, xa, xb = max(0, dy), min(rh, dy + sh), max(0, dx), min(rw, dx + sw)
    if yb > ya and xb > xa:
        frame[ya:yb, xa:xb] = S[ya - dy:yb - dy, xa - dx:xb - dx, :3]
        mask[ya:yb, xa:xb] = S[ya - dy:yb - dy, xa - dx:xb - dx, 3]
    out.px[:, rw + 8:2 * rw + 8] = frame
    m = mask > 0.5
    edge = m & ~(np.roll(m, 1, 0) & np.roll(m, -1, 0) & np.roll(m, 1, 1) & np.roll(m, -1, 1))
    edge |= np.roll(edge, 1, 0) | np.roll(edge, 1, 1)
    over = R * 0.75 + 0.2
    over[edge] = (0.86, 0.15, 0.12)
    out.px[:, 2 * rw + 16:] = over
    out.save(a.out)
    print(f"SHEET {a.out}: reference, rig at frame {f:g}, both")


def _projected(arm, r, t):
    from preview import points
    V = []
    dg = bpy.context.evaluated_depsgraph_get()
    for o in bl.skinned_meshes(arm):
        e = o.evaluated_get(dg)
        me = e.to_mesh()
        v = np.empty(len(me.vertices) * 3, np.float32)
        me.vertices.foreach_get("co", v)
        M = np.array(e.matrix_world)
        V.append(v.reshape(-1, 3) @ M[:3, :3].T + M[:3, 3])
        e.to_mesh_clear()
    V = np.concatenate(V)
    return V @ r, -(V @ t)


def _span(arm, az, el):
    _, y = _projected(arm, *axes(az, el))
    return float(np.ptp(y))


def _corner(arm, r, t):
    x, y = _projected(arm, r, t)
    return float(x.min()), float(y.min())


if __name__ == "__main__":
    main()
