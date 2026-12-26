"""Judge cameras: is the figure in the frame, is it cut at a bad place, is something in the way, is the move clean, do the cuts work.

    blender -b --python shot_check.py -- scene.blend [--subject Hero[,Other]] [--json x.json] [--ignore headroom,cut]

Reads the timeline markers that switch cameras (or the scene camera alone) and, if stage_shot.py made them, the shot list stored in the file.
FIX = the audience will notice, NOTE = decide. Every line says shot and frame.
"""
import argparse
import json
import math
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
sys.dont_write_bytecode = True  # skills are installed by digest: leave no __pycache__ beside the scripts
import bpy
import numpy as np
from mathutils import Vector

import bl
from subject import Lens, Subject, frame_ratio

BAD_CUTS = {"chin": "neck", "elbow": "elbows", "hand": "wrists", "knee": "knees", "ankle": "ankles"}


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("file")
    ap.add_argument("--subject")
    ap.add_argument("--json")
    ap.add_argument("--ignore", default="")
    a = ap.parse_args(bl.script_args())
    bl.open_file(a.file)
    sc = bpy.context.scene
    fps = sc.render.fps / sc.render.fps_base
    ratio = frame_ratio(sc)
    found = []

    def say(level, kind, text, repair=""):
        if kind not in a.ignore.split(","):
            found.append((level, kind, text, repair))
    known = {s["name"]: s for s in json.loads(sc["shots"])} if "shots" in sc else {}
    marks = sorted((m for m in sc.timeline_markers if m.camera), key=lambda m: m.frame)
    shots = []
    for i, m in enumerate(marks):
        k = known.get(m.name, {})
        end = min(marks[i + 1].frame - 1 if i + 1 < len(marks) else sc.frame_end, sc.frame_end)
        if m.frame <= end:
            shots.append({"name": m.name, "cam": m.camera, "a": m.frame, "b": end, "who": [x for x in (k.get("subject"), k.get("with")) if x], "over": k.get("over"), "size": k.get("size"), "move": k.get("move") or ""})
    if not shots:
        if not sc.camera:
            sys.exit("STOP: no camera in this scene")
        shots = [{"name": sc.camera.name, "cam": sc.camera, "a": sc.frame_start, "b": sc.frame_end, "who": [], "over": None, "size": None, "move": ""}]
    given = [x for x in (a.subject or "").split(",") if x]
    if not given and not any(s["who"] for s in shots):
        given = [o.name for o in sc.objects if o.type == "ARMATURE"][:1] or sys.exit("STOP: say who it is about: --subject NAME")
    who = {n: Subject(n) for n in {*given, *(x for s in shots for x in s["who"])}}
    for s in shots:
        frames = list(range(s["a"], s["b"] + 1))
        S = [who[n] for n in (s["who"] or given)]
        nm, n = s["name"], len(frames)
        cam = s["cam"]
        pos, rot, lens, clip = np.zeros((n, 3)), np.zeros((n, 3, 3)), np.zeros(n), 0
        for i, f in enumerate(frames):
            bl.set_frame(f)
            e = cam.evaluated_get(bpy.context.evaluated_depsgraph_get())
            M = np.array(e.matrix_world)
            pos[i], rot[i], lens[i], clip = M[:3, 3], M[:3, :3] / np.linalg.norm(M[:3, :3], axis=0), e.data.lens * 36.0 / e.data.sensor_width, e.data.clip_start
        if cam.data.type != "PERSP":
            say("NOTE", "lens", f"{nm}: orthographic camera: sizes were not judged")
            continue
        L = [Lens(pos[i], rot[i], lens[i], 36, ratio) for i in range(n)]
        s.update(pos=pos, rot=rot, lens=lens, frames=frames, S=S)
        # ---- length
        if n < 0.4 * fps and len(shots) > 1:
            say("NOTE", "length", f"{nm}: {n / fps:.2f} s long: too short to read as a shot", "at least half a second, about 1.5 s for a new place, longer for a wide shot")
        # ---- the figure in the frame
        for F in S:
            if s["over"] == F.name:
                continue
            V = {k: np.array([L[i].see(F.at(f)[0][k])[0] for i, f in enumerate(frames) if k in F.at(f)[0]]) for k in F.at(frames[0])[0]}
            eyes, crown = V["eyes"], V["crown"]
            inside = (np.abs(eyes[:, :2]) < 1).all(1) & (eyes[:, 2] > clip)
            if not inside.all():
                bad = [frames[i] for i in np.nonzero(~inside)[0]]
                share = len(bad) / n
                say("FIX" if share > 0.15 else "NOTE", "frame", f"{nm}: the eyes of {F.name} are outside the frame on {len(bad)} of {n} frames (first {bad[0]})", "follow or pan with the figure, start wider, or place it further back in the frame")
                if share > 0.9:
                    continue
            head = np.abs(np.array([V["crown"][i, 1] - V["chin"][i, 1] for i in range(n)]))        # head height in half frames
            room = 1 - crown[:, 1]
            seen = V["sole.L"][:, 1].min() > -1 if "sole.L" in V else False
            mid = n // 2
            if head[mid] < 0.9 and abs(rot[mid][2, 2]) < 0.77:
                if np.median(room) < 0.05 and np.median(room) > -0.25 * np.median(head):
                    say("NOTE", "headroom", f"{nm}: the crown touches the edge ({50 * np.median(room):.0f}% headroom)", "either clear room above, or cut well into the hair")
                elif np.median(room) > 0.62 and not seen:
                    say("NOTE", "headroom", f"{nm}: {50 * np.median(room):.0f}% of the frame is empty above the head", "tilt down: eyes near the upper third")
            elif np.median(eyes[:, 1]) < -0.1 and abs(rot[mid][2, 2]) < 0.77:
                say("NOTE", "headroom", f"{nm}: in this close shot the eyes lie below the middle", "eyes on the upper third, even if the crown is cut off")
            # cut at a joint
            low = {}
            for k, v in V.items():
                j = k.split(".")[0]
                if j in BAD_CUTS:
                    low.setdefault(j, []).append(np.median(v[:, 1]))
            for j, v in low.items():
                if j in ("hand", "elbow"):
                    continue
                y = min(v)
                if -1.0 - 0.10 * np.median(head) - 0.012 < y < -1.0 + 0.16 * np.median(head):
                    say("NOTE", "joint", f"{nm}: the lower edge cuts {F.name} at the {BAD_CUTS[j]}", "a joint on the edge looks like an amputation: go between joints (mid-thigh, mid-shin, waist, chest)")
            # room to look into
            look = np.array([F.at(f)[2] for f in frames])
            side = np.einsum("na,na->n", look, rot[:, :, 0])
            i = np.abs(side) > 0.5
            if i.mean() > 0.6 and head[mid] < 1.3:
                x = np.median(eyes[i, 0] * np.sign(side[i]))
                if x > 0.25:
                    say("NOTE", "leadroom", f"{nm}: {F.name} looks at the near edge of the frame, the empty side is behind", "put the figure on the other third; keep it only if something comes from behind")
        # ---- in the way, and too close
        deps = bpy.context.evaluated_depsgraph_get
        hidden, close = {}, None
        for i in np.unique(np.linspace(0, n - 1, min(n, 12)).astype(int)):
            bl.set_frame(frames[i])
            d = deps()
            own = {o.name for F in S for o in F.meshes} | {F.ob.name for F in S}
            for F in S:
                if s["over"] == F.name:
                    continue
                m = F.at(frames[i])[0]
                bl.set_frame(frames[i])
                d = deps()
                for k in ("eyes", "chest"):
                    if (np.abs(L[i].see(m[k])[0][:2]) > 1).any():
                        continue
                    v = Vector(m[k]) - Vector(pos[i])
                    hit, p, _, _, o, _ = sc.ray_cast(d, Vector(pos[i]) + v.normalized() * clip, v.normalized(), distance=v.length * 0.995)
                    if hit and o.name not in own and not (s["over"] and k == "chest"):
                        hidden.setdefault((F.name, k, o.name), []).append(frames[i])
            for u in np.linspace(-0.9, 0.9, 5):                       # something in front of the lens
                for w in np.linspace(-0.9, 0.9, 3):
                    v = Vector((rot[i] @ np.array([u / L[i].kx, w / L[i].ky, -1.0])).tolist()).normalized()
                    hit, p, _, _, o, _ = sc.ray_cast(d, Vector(pos[i]), v, distance=max(clip * 1.5, 0.05 * S[0].height))
                    if hit:
                        close = close or (frames[i], o.name, (p - Vector(pos[i])).length)
        for (w, k, o), fr in hidden.items():
            say("FIX" if k == "eyes" and len(fr) > 2 else "NOTE", "hidden", f"{nm}: {o} hides the {k} of {w} at frame {fr[0]}" + (f" and {len(fr) - 1} more" if len(fr) > 1 else ""), "move the camera round (stage_shot.py --angle), or move the prop: nobody sees the scene but through this frame")
        if close and not s["over"]:
            say("FIX", "clip", f"{nm}: {close[1]} is {close[2]:.3f} units from the lens at frame {close[0]}: it will be cut open or fill the frame", "further away with a longer lens")
        # ---- the move
        if n > 4:
            H = S[0].height
            v = np.linalg.norm(np.diff(pos, axis=0), axis=1) * fps / H
            fwd = -rot[:, :, 2]
            w = np.degrees(np.arccos(np.clip((fwd[1:] * fwd[:-1]).sum(1), -1, 1))) * fps
            fov = 2 * np.degrees(np.arctan(1 / L[0].kx))
            if len(v) > 6:
                base = np.median(np.abs(np.diff(v))) + 0.02
                k = int(np.abs(np.diff(v)).argmax())
                if np.abs(np.diff(v)).max() > 12 * base and np.abs(np.diff(v)).max() > 0.5:
                    say("FIX", "jerk", f"{nm}: the camera jumps at frame {frames[k + 1]} ({v[k]:.1f} to {v[k + 1]:.1f} figure heights a second)", "a missing key, two paths joined, or a constraint that switches: ease over 8 to 12 frames")
            moving = v.max() > 0.05 or w.max() > 1.0
            follow = any(x in s["move"] for x in ("follow", "track", "pan"))
            if moving and not follow and "handheld" not in s["move"]:
                r0, r1 = (v[0] / max(v.max(), 1e-9), v[-1] / max(v.max(), 1e-9)) if v.max() > 0.05 else (w[0] / w.max(), w[-1] / w.max())
                if max(r0, r1) > 0.5 and len(shots) == 1:
                    say("NOTE", "ease", f"{nm}: the move {'starts' if r0 > 0.5 else 'ends'} at full speed", "ease in and out, or cut in the middle of the move on purpose")
            fast = np.percentile(w, 90)
            if fast > fov / 3.0 * (24 / fps) ** 0 and not np.isnan(fast) and "whip" not in s["move"]:
                x0 = np.array([L[i].see(S[0].at(f)[0]["chest"])[0][0] for i, f in enumerate(frames)])
                if np.percentile(np.abs(np.diff(x0)) * fps, 80) > 0.5:      # an operator who stays on the figure may pan fast, the figure is what is watched
                    say("NOTE", "strobe", f"{nm}: pans {fast:.0f} deg a second: the frame passes in {fov / fast:.1f} s", "under about 5 s a pan stutters at 24 fps: slower, on a figure that is held in frame, or a whip of 4 to 8 frames")
            roll = np.degrees(np.arcsin(np.clip(rot[:, 2, 0], -1, 1)))
            if np.abs(np.median(roll)) > 1.2 and np.abs(rot[:, 2, 2]).max() < 0.95:
                say("NOTE", "roll", f"{nm}: the horizon leans by {np.median(roll):.0f} deg", "level it, or lean it by 10 deg or more so that it is meant")
    # ---- the cuts
    good = [s for s in shots if "pos" in s]
    for A, B in zip(good, good[1:]):
        if B["a"] != A["b"] + 1 or not {x.name for x in A["S"]} & {x.name for x in B["S"]}:
            pass
        same = [x for x in A["S"] if x in B["S"]]
        f = B["a"]
        cut = f"{A['name']} | {B['name']} (frame {f})"
        pair = list({x.name: x for x in [*A["S"], *B["S"]]}.values())
        for s in (A, B):
            if s["over"] and s["over"] in who and who[s["over"]] not in pair:
                pair.append(who[s["over"]])
        va, vb = A["pos"][-1], B["pos"][0]
        if len(pair) >= 2:                                            # the line runs between the two who deal with each other
            p, q = pair[0].at(f)[0]["eyes"], pair[1].at(f)[0]["eyes"]
        else:
            p = pair[0].at(f)[0]["eyes"]
            q = p + pair[0].at(f)[2] * (1, 1, 0)                       # one figure: the line is where it looks
        side = lambda c: float((q - p)[0] * (c - p)[1] - (q - p)[1] * (c - p)[0])
        ln = max(np.linalg.norm((q - p)[:2]), 1e-9)
        sa, sb = side(va) / ln / max(np.linalg.norm((va - p)[:2]), 1e-9), side(vb) / ln / max(np.linalg.norm((vb - p)[:2]), 1e-9)
        if sa * sb < 0 and min(abs(sa), abs(sb)) > 0.17:
            say("FIX" if len(pair) >= 2 else "NOTE", "line", f"cut {cut}: the camera crosses the line: left and right change places on screen", "stay on one side; or show the crossing, or go through a shot from on the line")
        if same:
            F = same[0]
            c = F.at(f)[0]["chest"]
            u, w = (x / max(np.linalg.norm(x), 1e-9) for x in (va - c, vb - c))
            ang = math.degrees(math.acos(np.clip(u @ w, -1, 1)))
            ha, hb = (abs(np.subtract(*[Lens(s["pos"][i], s["rot"][i], s["lens"][i], 36, ratio).see(F.at(f)[0][k])[0][1] for k in ("crown", "chin")])) for s, i in ((A, -1), (B, 0)))
            r = max(ha, hb) / max(min(ha, hb), 1e-9)
            if ang < 30 and r < 1.4:
                say("FIX", "jumpcut", f"cut {cut}: only {ang:.0f} deg and {100 * (r - 1):.0f}% in size apart: reads as a mistake, not as a cut", "30 deg or more, or the next shot size but one")
            xa, xb = (Lens(s["pos"][i], s["rot"][i], s["lens"][i], 36, ratio).see(F.at(f)[0]["eyes"])[0][0] for s, i in ((A, -1), (B, 0)))
            if abs(xa - xb) > 1.1 and B["b"] - B["a"] < 1.5 * fps:
                say("NOTE", "eyetrace", f"cut {cut}: {F.name} jumps across {50 * abs(xa - xb):.0f}% of the frame", "in fast cutting keep the point of interest where the eye already is")
    print(f"SHOTS: {len(shots)} ({', '.join(s['name'] for s in shots)}), frames {shots[0]['a']}-{shots[-1]['b']}, about {', '.join(who)}")
    found.sort(key=lambda x: x[0] != "FIX")
    for lv, k, t, rep in found:
        print(f"{lv:4}  [{k}] {t}" + (f"\n      -> {rep}" if rep else ""))
    fx = sum(x[0] == "FIX" for x in found)
    print(f"{fx} FIX, {len(found) - fx} NOTE")
    if a.json:
        bl.write_json(a.json, [{"level": x, "kind": k, "finding": t, "repair": r} for x, k, t, r in found])
    sys.exit(1 if fx else 0)


if __name__ == "__main__":
    main()
