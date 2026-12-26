"""Cameras from shot lists: shot size, angle, lens and move in film words, solved so that the figure really sits in the frame like that.

    blender -b --python stage_shot.py -- scene.blend out.blend shots.json
    blender -b --python stage_shot.py -- scene.blend out.blend --subject Hero --size "medium close up" [--angle 35] [--height eye] [--lens 50]
        [--move "follow, push 0.2, handheld 0.3"] [--frames 1,96] [--fstop 2.8] [--name A]

One shot in shots.json:   {"name": "A", "frames": [1, 48], "subject": "Hero", "size": "medium", "angle": 35, "height": "eye", "lens": 50,
                           "move": "follow, push 0.2", "screen": "auto", "fstop": 2.8, "focus": [["Hero", 1], ["Door", 30]]}
  size    extreme close up, close up, medium close up, medium, cowboy, full, long, extreme long, two (with "with": "Other"),
          over shoulder (with "over": "Other": the lens follows from the size, the camera stands behind Other)
  angle   degrees round the figure from its face: 0 front, 35 three-quarter, 90 profile, 180 back; positive is the figure's own left side
  height  eye, low, high, top, worm, or degrees (positive looks down)
  screen  auto (more room where it looks), centre, left, right, or -1..1
  move    follow, pan, push 0.2, pull 0.2, orbit 30, truck 1.5, crane 1.0, zoom 85, dolly-zoom 85, handheld 0.3, hold 12 (frames of rest at
          the end), linear (constant speed, for turntables). Lengths in figure heights, push as a share of the distance
Every shot gets a camera, keys and a timeline marker that switches to it. What came out is measured and printed; shot_check.py judges it.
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
from mathutils import Matrix

import bl
from subject import Lens, Subject, frame_ratio, look, place

#        top mark, bottom mark, where they lie in the frame (1 = top edge, -1 = bottom edge)
SIZES = {"extreme close up": ("brow", "mouth", 1.0, -1.0), "close up": ("crown", "collar", 0.96, -1.0), "medium close up": ("crown", "chest", 0.86, -1.0), "medium": ("crown", "waist", 0.84, -1.0),
         "cowboy": ("crown", "thigh", 0.84, -1.0), "full": ("crown", "sole", 0.82, -0.86), "long": ("crown", "sole", 0.42, -0.5), "extreme long": ("crown", "sole", 0.1, -0.14)}
SHORT = {"ecu": "extreme close up", "cu": "close up", "mcu": "medium close up", "ms": "medium", "medium shot": "medium", "mls": "cowboy", "american": "cowboy", "fs": "full", "wide": "full", "full shot": "full", "ls": "long",
         "long shot": "long", "els": "extreme long", "establishing": "extreme long", "ots": "over shoulder", "two shot": "two", "2s": "two"}
HEIGHTS = {"eye": 0, "low": -14, "high": 24, "top": 80, "worm": -32}


def marks_of(S, f):
    m = dict(S.at(f)[0])
    h = m["crown"] - m["chin"]
    m["brow"], m["mouth"] = m["chin"] + 0.72 * h, m["chin"] + 0.16 * h
    m["eyes"], m["brow"], m["mouth"] = m["eyes"], m["brow"] * (0, 0, 1) + m["eyes"] * (1, 1, 0), m["mouth"] * (0, 0, 1) + m["eyes"] * (1, 1, 0)
    return m


def soften(P, fps, seconds):
    """Low-pass over time without lag: what a good operator does with a walking figure."""
    n = max(1, int(round(seconds * fps * 2)))
    k = np.hanning(2 * n + 3)[1:-1]
    k /= k.sum()
    Q = np.concatenate([2 * P[:1] - P[n:0:-1], P, 2 * P[-1:] - P[-2:-n - 2:-1]]) if len(P) > n + 1 else np.concatenate([np.repeat(P[:1], n, 0), P, np.repeat(P[-1:], n, 0)])
    return np.stack([np.convolve(Q[:, i], k, "valid") for i in range(P.shape[1])], 1)


def solve(top, bottom, centre, yt, yb, x, b, lens, ratio, d0=None):
    """Distance and aim so that `top` and `bottom` land on heights yt, yb and `centre` on x. Returns position, axes, distance."""
    S = (top + bottom) / 2
    S = np.array([centre[0], centre[1], S[2]])
    d = d0 or max(np.linalg.norm(top - bottom), 1e-6) * lens / 24 * 1.2
    yaw = pitch = 0.0
    for _ in range(60):
        L = Lens(S + b * d, look(b, yaw, pitch), lens, 36.0, ratio)
        a, c, xc = L.see(top)[0][1], L.see(bottom)[0][1], L.see(centre)[0][0]
        if d0 is None:
            d *= float(np.clip((a - c) / (yt - yb), 0.5, 2)) if a > c else 1.5
        yaw += 0.8 * math.atan((xc - x) / L.kx)
        pitch += 0.8 * math.atan(((a + c) / 2 - (yt + yb) / 2) / L.ky)
        if abs(a - yt) + abs(c - yb) + abs(xc - x) < 1e-5:
            break
    return S + b * d, look(b, yaw, pitch), d


FILL = {"extreme close up": 3.0, "close up": 1.8, "medium close up": 1.4, "medium": 1.15, "cowboy": 1.0, "full": 0.84, "long": 0.44, "extreme long": 0.13}


def solve_box(points, fill, x, b, lens, ratio, d0=None):
    """The same for things that are not a standing figure (or one seen from above): their outline fills this share of the frame, wide or high."""
    S = (points.min(0) + points.max(0)) / 2
    d = d0 or np.ptp(points, axis=0).max() * lens / 18
    yaw = pitch = 0.0
    for _ in range(80):
        L = Lens(S + b * d, look(b, yaw, pitch), lens, 36.0, ratio)
        q = L.see(points)
        if q[:, 2].min() < 0.05 * d:
            d *= 1.5
            continue
        lo, hi = q[:, :2].min(0), q[:, :2].max(0)
        half = ((hi - lo) / 2).max()
        room = min(abs(x), max(0.0, 0.94 - (hi - lo)[0] / 2))           # a wide thing has no room to stand off centre
        if d0 is None:
            d *= float(np.clip(half / fill, 0.6, 1.6))
        cx, cy = (lo + hi) / 2
        yaw += 0.7 * math.atan((cx - math.copysign(room, x)) / L.kx)
        pitch += 0.7 * math.atan(cy / L.ky)
        if (d0 or abs(half - fill) < 1e-4) and abs(cy) < 1e-4:
            break
    return S + b * d, look(b, yaw, pitch), d


def parse_move(s):
    out = {}
    for part in (s or "").split(","):
        m = re.match(r"\s*([a-z-]+)\s*(-?[\d.]+)?\s*%?\s*$", part)
        if m:
            v = float(m[2]) if m[2] else True
            out[m[1]] = v / 100 if m[1] in ("push", "pull") and v is not True and v > 1 else v
        elif part.strip():
            sys.exit(f"STOP: move {part.strip()!r} not understood")
    odd = set(out) - {"follow", "track", "pan", "push", "pull", "orbit", "truck", "crane", "zoom", "dolly-zoom", "handheld", "hold", "linear", "static"}
    if odd:
        sys.exit(f"STOP: unknown moves {sorted(odd)}")
    return out


def shake(n, fps, amount, seed):
    """A held camera: breathing, sway and a little tremor. Five channels: yaw, pitch, roll in degrees, x and z in thousandths of the distance."""
    rng = np.random.default_rng(seed)
    t = np.arange(n) / fps
    out = np.zeros((n, 5))
    for c, scale in enumerate((0.55, 0.45, 0.22, 4.0, 4.0)):
        for hz, a in ((0.23, 1.0), (0.51, 0.6), (1.1, 0.28), (2.3, 0.10), (4.7, 0.035)):
            out[:, c] += a * scale * np.sin(2 * math.pi * (hz * rng.uniform(0.8, 1.25) * t + rng.random()))
    return out * amount


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("file")
    ap.add_argument("out")
    ap.add_argument("shots", nargs="?")
    for x in ("subject", "size", "angle", "height", "lens", "move", "screen", "name", "frames", "fstop", "with", "over"):
        ap.add_argument("--" + x)
    ap.add_argument("--aspect", type=float, help="2.39, 1.85, 1.778, 1, 0.5625")
    ap.add_argument("--seed", type=int, default=1)
    a = ap.parse_args(bl.script_args())
    bl.open_file(a.file)
    sc = bpy.context.scene
    fps = sc.render.fps / sc.render.fps_base
    if a.aspect:
        sc.render.resolution_x, sc.render.resolution_y = (round(1080 * a.aspect / 2) * 2, 1080) if a.aspect >= 1 else (1080, round(1080 / a.aspect / 2) * 2)
        sc.render.pixel_aspect_x = sc.render.pixel_aspect_y = 1
    ratio = frame_ratio(sc)
    if a.shots:
        with open(a.shots, encoding="utf-8") as f:
            shots = json.load(f)
        shots = shots.get("shots", shots) if isinstance(shots, dict) else shots
    else:
        shots = [{k: v for k, v in {"name": a.name or "A", "subject": a.subject, "size": a.size, "angle": a.angle, "height": a.height, "lens": a.lens, "move": a.move, "screen": a.screen, "fstop": a.fstop,
                                    "with": getattr(a, "with"), "over": a.over, "frames": [int(x) for x in a.frames.split(",")] if a.frames else None}.items() if v is not None}]
    who = {}
    figure = lambda n: who.setdefault(n, None) or who.update({n: Subject(n)}) or who[n]
    for m in [m for m in sc.timeline_markers if m.camera and m.name in {s.get("name") for s in shots}]:
        sc.timeline_markers.remove(m)
    done = []
    for i, s in enumerate(shots):
        name = s.get("name") or chr(65 + i)
        f0, f1 = s.get("frames") or (sc.frame_start, sc.frame_end)
        frames = list(range(int(f0), int(f1) + 1))
        n = len(frames)
        S = figure(s.get("subject") or sys.exit(f"STOP: shot {name} has no subject"))
        size = str(s.get("size", "medium")).lower().strip()
        size = SHORT.get(size, size)
        mv = parse_move(s.get("move"))
        lens = float(s.get("lens") or {"extreme close up": 85, "close up": 85, "medium close up": 65, "medium": 50, "cowboy": 40, "full": 35, "long": 32, "extreme long": 24}.get(size, 50))
        el = s.get("height", "eye")
        el = math.radians(HEIGHTS[el] if el in HEIGHTS else float(el))
        az = math.radians(float(s.get("angle", 30)))
        M = [marks_of(S, f) for f in frames]
        other = figure(s["with"]) if s.get("with") else figure(s["over"]) if s.get("over") else None
        O = [marks_of(other, f) for f in frames] if other else None
        if size == "two" and not other:
            sys.exit(f'STOP: shot {name}: "two" needs "with": the other one')
        key = "over shoulder" if s.get("over") else size
        base = SIZES.get(size if key != "over shoulder" else (size if size in SIZES else "medium close up"), SIZES["medium"])
        top, bottom, yt, yb = base
        T = np.array([place(m, top) for m in M])
        B = np.array([place(m, bottom) for m in M])
        C = np.array([m["eyes"] if size in ("extreme close up", "close up", "medium close up") else (m["eyes"] + m["waist"]) / 2 for m in M])
        if size == "two":
            To, Bo, Co = (np.array([place(m, k) for m in O]) for k in ("crown", "waist", "eyes"))
            far = np.linalg.norm((C - Co) * (1, 1, 0), axis=1).max()
            T = np.where(T[:, 2:] > To[:, 2:], T, To)
            B = np.array([place(m, "waist") for m in M])
            C, T, B = (C + Co) / 2, T * (0, 0, 1) + (C + Co) / 2 * (1, 1, 0), B * (0, 0, 1) + (C + Co) / 2 * (1, 1, 0)
            tall = (T - B)[:, 2].max()
            grow = max(1.0, (far * 1.75 / ratio) / max(tall, 1e-6))     # wide enough for both
            B = B - np.array([0, 0, 1]) * (T - B)[:, 2:] * (grow - 1)
        body, eyes_to = S.at(frames[0])[1], S.at(frames[0])[2]
        turn = lambda v, x: np.array([v[0] * math.cos(x) - v[1] * math.sin(x), v[0] * math.sin(x) + v[1] * math.cos(x), 0])
        if size == "two" and "angle" not in s:
            d = (O[0]["eyes"] - M[0]["eyes"]) * (1, 1, 0)
            flat = np.array([-d[1], d[0], 0]) / max(np.linalg.norm(d), 1e-9)
        else:
            flat = turn(body, az)
        # room to look into: the figure goes to the side its back is on
        scr = s.get("screen", "auto")
        if scr == "auto":
            right = np.cross([0, 0, 1.0], flat)
            side = float(eyes_to @ right)
            scr = -0.28 * np.clip(side / 0.6, -1, 1) if size not in ("extreme close up", "two") else 0.0
        else:
            scr = {"centre": 0.0, "center": 0.0, "left": -1 / 3, "right": 1 / 3}.get(scr, scr)
        scr = float(scr)
        follow = bool(mv.get("follow") or mv.get("track"))
        if follow:                                                    # the figure is kept, its bounce is not
            sm = lambda P: np.c_[soften(P[:, :2], fps, 0.35), soften(P[:, 2:], fps, 0.7)]
            T, B, C = sm(T), sm(B), sm(C)
        elif not mv.get("pan"):
            T, B, C = (np.repeat(P[:1], n, 0) for P in (T, B, C))
        hold = int(mv.get("hold") or 0)
        u = np.clip(np.arange(n) / max(n - 1 - hold, 1), 0, 1)
        u = u * u * (3 - 2 * u) if n > 1 and not mv.get("linear") else u
        lens2 = mv.get("zoom") or mv.get("dolly-zoom")
        lenses = lens + ((float(lens2) - lens) * u if lens2 else 0 * u)
        H = S.height
        boxed = (S.kind == "object" or abs(el) > math.radians(50)) and key in FILL
        if boxed:                                                     # its outline round its own middle, carried along the smoothed path
            mid_ = np.array([S.at(f)[3].min(0) / 2 + S.at(f)[3].max(0) / 2 for f in frames])
            way = np.c_[soften(mid_[:, :2], fps, 0.35), soften(mid_[:, 2:], fps, 0.7)] if follow else mid_ if mv.get("pan") else np.repeat(mid_[:1], n, 0)
            shape_ = [S.at(f)[3] - m for f, m in zip(frames, mid_)]
        pos, rot = np.zeros((n, 3)), np.zeros((n, 3, 3))
        d_ref = None
        if key == "over shoulder":
            A_, B_ = C[0], np.array(O[0]["eyes"])
            line = (B_ - A_) * (1, 1, 0)
            gap = np.linalg.norm(line)
            line /= max(gap, 1e-9)
            sgn = 1 if float(s.get("angle", 30)) >= 0 else -1
            across = np.cross([0, 0, 1.0], line) * sgn
            x = sgn * 0.26 if s.get("screen", "auto") == "auto" else scr

            def stand(out, i):
                """Camera behind the other's shoulder, `out` figure heights beside the line: lens and aim follow from the size."""
                p = B_ + line * 0.42 * other.height + across * out * other.height + np.array([0, 0, 0.03 * H])
                v = p - (T[i] + B[i]) / 2
                d = np.linalg.norm(v)
                ln = float(np.clip(18.0 * (yt - yb) * d / max(np.linalg.norm(T[i] - B[i]), 1e-6) / ratio, 18, 200))
                return p, solve(T[i], B[i], C[i], yt, yb, x, v / d, ln, ratio, d)[1], ln
            shape = other.skin(frames[0])
            lo_, hi_ = 0.0, 0.6
            for _ in range(24):                                       # as close to the line as the other's head and hair allow without touching the face
                mid_ = (lo_ + hi_) / 2
                p, R, ln = stand(mid_, 0)
                L = Lens(p, R, ln, 36, ratio)
                q = L.see(shape)
                chin = L.see(M[0]["chin"])[0]
                q = q[(q[:, 2] > 0.02 * H) & (q[:, 1] > chin[1] - 0.1) & (q[:, 1] < 1.2)]
                inner = (-q[:, 0] * sgn).min() if len(q) else 9         # the other fills the side opposite to the face
                if inner > 0.30:
                    hi_ = mid_
                else:
                    lo_ = mid_
            lo_ = hi_
            for i in range(n):
                pos[i], rot[i], lenses[i] = stand(lo_, i)
        else:
            for i in range(n):
                k = 0 if not (follow or mv.get("pan")) else i
                b = turn(flat, math.radians(float(mv.get("orbit") or 0)) * u[i]) * math.cos(el) + np.array([0, 0, math.sin(el)])
                grow = 1.0 - (mv.get("push") or 0) * u[i] + (mv.get("pull") or 0) * u[i]
                L = lenses[i] if mv.get("dolly-zoom") else lens
                if boxed:
                    pts = shape_[k] + way[i]
                    if mv.get("pan") and i:
                        v = pos[0] - way[i]
                        pos[i], rot[i] = pos[0], solve_box(pts, 1, scr, v / np.linalg.norm(v), lens, ratio, float(np.linalg.norm(v)))[1]
                        continue
                    if d_ref is None or mv.get("dolly-zoom"):         # far enough for every way it turns during the shot
                        turnings = range(0, n, max(1, n // 12)) if follow else (0,)
                        d_ref = max(solve_box(shape_[j] + way[j], FILL[key], scr, b, L, ratio)[2] for j in turnings)
                    pos[i], rot[i], _ = solve_box(pts if not follow else np.array([way[i] - np.ptp(shape_[k], axis=0) / 2, way[i] + np.ptp(shape_[k], axis=0) / 2]), 1, scr, b, L, ratio, d_ref * max(grow, 0.05))
                    continue
                if mv.get("pan") and i:
                    v = pos[0] - (T[i] + B[i]) / 2
                    pos[i], (_, rot[i], _) = pos[0], solve(T[i], B[i], C[i], yt, yb, scr, v / np.linalg.norm(v), lens, ratio, float(np.linalg.norm(v)))
                    continue
                if d_ref is None or mv.get("dolly-zoom"):
                    d_ref = solve(T[k], B[k], C[k], yt, yb, scr, b, L, ratio)[2]
                p, R, _ = solve(T[k], B[k], C[k], yt, yb, scr, b, L, ratio, d_ref * max(grow, 0.05))
                pos[i], rot[i] = p, R
            if mv.get("truck"):
                pos += rot[:, :, 0] * float(mv["truck"]) * H * u[:, None]
            if mv.get("crane"):
                pos[:, 2] += float(mv["crane"]) * H * u
                for i in range(n):                                    # a crane keeps looking at the figure
                    k = i if follow else 0
                    v = pos[i] - (T[k] + B[k]) / 2
                    rot[i] = solve(T[k], B[k], C[k], yt, yb, scr, v / np.linalg.norm(v), lenses[i], ratio, float(np.linalg.norm(v)))[1]
        if mv.get("handheld"):
            w = shake(n, fps, 1.0 if mv["handheld"] is True else float(mv["handheld"]), a.seed + i)
            w[:, :3] *= 35.0 / np.maximum(lenses, 35)[:, None] ** 0.8 / 35 ** 0.2      # long lenses are held steadier, or nothing would be seen
            for i in range(n):
                d = np.linalg.norm(pos[i] - C[min(i, len(C) - 1)])
                pos[i] = pos[i] + (rot[i][:, 0] * w[i, 3] + rot[i][:, 1] * w[i, 4]) * d / 1000
                rot[i] = rot[i] @ np.array((Matrix.Rotation(math.radians(w[i, 0]), 3, "Y") @ Matrix.Rotation(math.radians(w[i, 1]), 3, "X") @ Matrix.Rotation(math.radians(w[i, 2]), 3, "Z")))
        # ---- write it
        old = bpy.data.objects.get("CAM-" + name)
        if old:
            bpy.data.objects.remove(old)
        cd = bpy.data.cameras.new("CAM-" + name)
        cam = bpy.data.objects.new("CAM-" + name, cd)
        sc.collection.objects.link(cam)
        cd.sensor_width, cd.sensor_fit, cd.lens = 36.0, "HORIZONTAL", float(lenses[0])
        dist = [float(np.linalg.norm(p - q)) for p, q in zip(pos, C)]
        cd.clip_start, cd.clip_end = max(min(dist) * 0.02, 1e-4), max(dist) * 60
        moving = np.ptp(pos, axis=0).max() > 1e-6 * H or np.ptp(rot, axis=0).max() > 1e-6
        cam.rotation_mode = "XYZ"
        e = None
        for i in range(n) if moving else (0,):
            q = Matrix(rot[i].tolist())
            e = q.to_euler("XYZ", e) if e else q.to_euler("XYZ")
            cam.location, cam.rotation_euler = pos[i].tolist(), e
            if moving:
                cam.keyframe_insert("location", frame=frames[i])
                cam.keyframe_insert("rotation_euler", frame=frames[i])
        if np.ptp(lenses) > 1e-3:
            for i in range(n):
                cd.lens = float(lenses[i])
                cd.keyframe_insert("lens", frame=frames[i])
        # ---- focus
        rack = s.get("focus") or [[s["subject"], f0]]
        if s.get("fstop"):
            cd.dof.use_dof, cd.dof.aperture_fstop = True, float(s["fstop"])
        depth = []
        steps = sorted((int(t), figure(w)) for w, t in rack)
        rack_f = max(4, round(0.35 * fps))
        for i, f in enumerate(frames):
            z = lambda F: float(-((F.at(f)[0]["eyes"] - pos[i]) @ rot[i])[2])
            d = z(steps[0][1])
            for t, F in steps[1:]:
                x = np.clip((f - t) / rack_f, 0, 1)
                d = d + (z(F) - d) * x * x * (3 - 2 * x)
            depth.append(max(d, 0.01))
        depth = soften(np.array(depth)[:, None], fps, 0.15)[:, 0] if n > 8 and moving else np.array(depth)
        for i, f in enumerate(frames) if np.ptp(depth) > 0.002 * H else [(0, frames[0])]:
            cd.dof.focus_distance = float(depth[i])
            if np.ptp(depth) > 0.002 * H:
                cd.dof.keyframe_insert("focus_distance", frame=f) if hasattr(cd.dof, "keyframe_insert") else cd.keyframe_insert("dof.focus_distance", frame=f)
        for block in (cam, cd):
            for fc in bl.fcurves(block):
                for k in fc.keyframe_points:
                    k.interpolation = "LINEAR"
        mk = sc.timeline_markers.new(name, frame=int(f0))
        mk.camera = cam
        # ---- measure
        L0, L1 = (Lens(pos[i], rot[i], lenses[i], 36, ratio) for i in (0, -1))
        a0, a1 = (Lx.see(np.array([place(M[i], top), place(M[i], bottom), M[i]["eyes"]])) for Lx, i in ((L0, 0), (L1, -1)))
        line = f"SHOT {name}: {key if key != size else size} of {S.name}, {n} frames ({n / fps:.1f} s), {lenses[0]:.0f}{'-' + format(lenses[-1], '.0f') if np.ptp(lenses) > 1 else ''} mm at {dist[0]:.2f}{'-' + format(dist[-1], '.2f') if abs(dist[0] - dist[-1]) > 0.01 * dist[0] else ''} units"
        print(line)
        print(f"  eyes at {50 + 50 * a0[2, 0]:.0f}% across, {50 + 50 * a0[2, 1]:.0f}% up at the start, {50 + 50 * a1[2, 0]:.0f}% / {50 + 50 * a1[2, 1]:.0f}% at the end; headroom {50 * (1 - max(a0[0, 1], -1)):.0f}% -> {50 * (1 - max(a1[0, 1], -1)):.0f}%")
        if s.get("fstop"):
            unit = H / 1.75                                           # a figure stands for 1.75 m
            m, f_ = depth[0] / unit, lenses[0] / 1000
            hyper = f_ * f_ / (float(s["fstop"]) * 0.00003) + f_
            near, far = hyper * m / (hyper + m - f_), hyper * m / (hyper - m + f_) if m < hyper else math.inf
            print(f"  f/{s['fstop']}: sharp from {near:.2f} to {far:.2f} m ({100 * (far - near):.0f} cm)" + ("  << one eye sharp, the other soft: stop down or step back" if far - near < 0.05 else ""))
        done.append({**{k: v for k, v in s.items() if k != "frames"}, "name": name, "frames": [int(f0), int(f1)], "size": key if key != size else size, "camera": cam.name})
    sc["shots"] = json.dumps(done)
    sc.frame_start, sc.frame_end = min(d["frames"][0] for d in done), max(d["frames"][1] for d in done)
    bl.set_frame(sc.frame_start)
    sc.camera = bpy.data.objects[done[0]["camera"]]
    bl.save(a.out)
    print("SAVED " + a.out)


if __name__ == "__main__":
    main()
