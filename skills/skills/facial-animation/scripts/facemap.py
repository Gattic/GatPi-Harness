"""Recognise the shapes of a face, whatever they are called, and say how each speech sound is made with them.

    blender -b --python facemap.py -- face.(blend|glb|fbx) [--mesh NAME] [--out facemap.json]

Canonical names are the 52 of ARKit (eyeBlinkLeft, jawOpen, ...). Understood spellings: eyeBlinkLeft, eyeBlink_L, EyeBlink.L, Oculus and
Ready Player Me visemes (viseme_aa), VRM and VRoid (Fcl_MTH_A, aa, blinkLeft), and English words (Smile_L, Jaw Open).
The result is plain JSON, to be corrected by hand and passed to the other scripts with --map:
  shapes   {canonical name: [[shape key, weight], ...]}
  visemes  {sound: [[shape key, weight], ...]} for the 12 mouth shapes lipsync.py uses
"""
import argparse
import json
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
sys.dont_write_bytecode = True  # skills are installed by digest: leave no __pycache__ beside the scripts
import bpy

import bl

ARKIT = """browDownLeft browDownRight browInnerUp browOuterUpLeft browOuterUpRight cheekPuff cheekSquintLeft cheekSquintRight eyeBlinkLeft
eyeBlinkRight eyeLookDownLeft eyeLookDownRight eyeLookInLeft eyeLookInRight eyeLookOutLeft eyeLookOutRight eyeLookUpLeft eyeLookUpRight
eyeSquintLeft eyeSquintRight eyeWideLeft eyeWideRight jawForward jawLeft jawOpen jawRight mouthClose mouthDimpleLeft mouthDimpleRight
mouthFrownLeft mouthFrownRight mouthFunnel mouthLeft mouthLowerDownLeft mouthLowerDownRight mouthPressLeft mouthPressRight mouthPucker
mouthRight mouthRollLower mouthRollUpper mouthShrugLower mouthShrugUpper mouthSmileLeft mouthSmileRight mouthStretchLeft mouthStretchRight
mouthUpperUpLeft mouthUpperUpRight noseSneerLeft noseSneerRight tongueOut""".split()

# the mouth of each sound in ARKit movements. Written small on purpose: speech uses a third of what a face can do
RECIPES = {
    "rest": {},
    "MBP": {"mouthClose": 0.0, "mouthPress": 0.35, "mouthRollLower": 0.15, "mouthRollUpper": 0.1},      # closed: jaw 0, lips pressed
    "AA": {"jawOpen": 0.55, "mouthLowerDown": 0.15, "mouthUpperUp": 0.08},                              # father
    "E": {"jawOpen": 0.28, "mouthStretch": 0.25, "mouthSmile": 0.12, "mouthLowerDown": 0.2, "mouthUpperUp": 0.12},      # bed, day
    "I": {"jawOpen": 0.12, "mouthStretch": 0.3, "mouthSmile": 0.22, "mouthLowerDown": 0.18, "mouthUpperUp": 0.12},      # see
    "O": {"jawOpen": 0.35, "mouthFunnel": 0.45, "mouthPucker": 0.25},                                   # go, thought
    "U": {"jawOpen": 0.12, "mouthPucker": 0.65, "mouthFunnel": 0.3},                                    # you, wood, W, Q
    "FV": {"jawOpen": 0.06, "mouthRollLower": 0.45, "mouthUpperUp": 0.25, "mouthShrugLower": 0.15},     # lower lip under the teeth
    "TH": {"jawOpen": 0.16, "mouthLowerDown": 0.2, "mouthUpperUp": 0.1, "tongueOut": 0.3},
    "L": {"jawOpen": 0.22, "mouthLowerDown": 0.2, "mouthUpperUp": 0.1, "mouthStretch": 0.1},            # L, N, T, D: tongue up, mouth ajar
    "S": {"jawOpen": 0.05, "mouthStretch": 0.22, "mouthLowerDown": 0.22, "mouthUpperUp": 0.14},         # S, Z, X: teeth together
    "CH": {"jawOpen": 0.07, "mouthFunnel": 0.5, "mouthUpperUp": 0.1, "mouthLowerDown": 0.12},           # SH, CH, J
    "R": {"jawOpen": 0.14, "mouthPucker": 0.3, "mouthFunnel": 0.25},
    "K": {"jawOpen": 0.18, "mouthLowerDown": 0.12, "mouthUpperUp": 0.06},                               # K, G, NG, H: made in the throat
}
OCULUS = {"rest": "sil", "MBP": "PP", "AA": "aa", "E": "E", "I": "I", "O": "O", "U": "U", "FV": "FF", "TH": "TH", "L": "nn", "S": "SS", "CH": "CH", "R": "RR", "K": "kk"}
VOWELS = {"AA": ("a", "aa"), "I": ("i", "ih"), "U": ("u", "ou"), "E": ("e", "ee"), "O": ("o", "oh")}
WORDS = {  # plain English names, after side and case are taken off
    "blink": "eyeBlink", "eyeclose": "eyeBlink", "eyesclosed": "eyeBlink", "close": None, "smile": "mouthSmile", "frown": "mouthFrown", "jawopen": "jawOpen", "mouthopen": "jawOpen",
    "pucker": "mouthPucker", "kiss": "mouthPucker", "funnel": "mouthFunnel", "sneer": "noseSneer", "squint": "eyeSquint", "eyewide": "eyeWide", "wide": "eyeWide",
    "browup": "browOuterUp", "browraise": "browOuterUp", "browsup": "browInnerUp", "browdown": "browDown", "browsdown": "browDown", "lookup": "eyeLookUp", "lookdown": "eyeLookDown", "puff": "cheekPuff", "cheekpuff": "cheekPuff", "tongueout": "tongueOut", "lipspress": "mouthPress"}


def split_side(name):
    """('eyeBlink', 'Left') from eyeBlink_L, EyeBlinkLeft, L_eyeBlink, blink.R ..."""
    for pat, side in ((r"(?i)(left)$|[_. ]l$|(?-i:(?<=[a-z])L)$", "Left"), (r"(?i)(right)$|[_. ]r$|(?-i:(?<=[a-z])R)$", "Right")):
        m = re.search(pat, name)
        if m and m.start() > 0:
            return name[:m.start()].rstrip("_. "), side
    for pat, side in ((r"(?i)^(left|l)[_. ]+", "Left"), (r"(?i)^(right|r)[_. ]+", "Right")):
        m = re.match(pat, name)
        if m:
            return name[m.end():], side
    return name, ""


def recognise(names):
    """{canonical: [[shape, weight]]}, {viseme: [[shape, weight]]} from shape key names."""
    plain = lambda s: re.sub(r"[^a-z0-9]", "", s.lower())
    known = {plain(x): x for x in ARKIT}
    shapes, native = {}, {}
    for n in names:
        tail = re.split(r"\.(?=Fcl|vrc|[A-Za-z]{3,})", n)[-1]
        stem, side = split_side(tail)
        stem = re.sub(r"(?i)^(blendshape\d*|bs|cor|shape|face|head|mesh)[_. ]+", "", stem)
        hit = known.get(plain(stem + side)) or known.get(plain(stem) + (side.lower() if side else ""))
        vm = re.match(r"(?i)^(?:vrc\.)?v(?:iseme)?[_.](\w+)$", tail)
        if hit:
            shapes.setdefault(hit, [[n, 1.0]])
            continue
        if vm:
            for v, o in OCULUS.items():
                if vm.group(1).lower() == o.lower():
                    native[v] = [[n, 1.0]]
            continue
        vr = re.match(r"Fcl_(MTH|EYE|BRW|ALL)_(\w+)$", tail)
        if vr:
            part, what = vr.groups()
            if part == "MTH" and what in "AIUEO":
                native[{"A": "AA"}.get(what, what)] = [[n, 1.0]]
            elif part == "EYE" and what.startswith("Close"):
                for s, k in (("_L", "Left"), ("_R", "Right")):
                    if what == "Close" + s:
                        shapes[f"eyeBlink{k}"] = [[n, 1.0]]
                    elif what == "Close":
                        shapes.setdefault(f"eyeBlink{k}", None)
                        shapes["_both_blink"] = [[n, 1.0]]
            elif part == "EYE" and what == "Surprised":
                shapes["_both_wide"] = [[n, 1.0]]
            elif part == "BRW":
                shapes.setdefault({"Angry": "_both_browDown", "Surprised": "browInnerUp", "Sorrow": "_brow_sad"}.get(what, "_" + what), [[n, 1.0]])
            continue
        low = plain(stem)
        for v, forms in VOWELS.items():
            if tail.lower() in forms and v not in native:
                native[v] = [[n, 1.0]]
        w = WORDS.get(low)
        if w:
            c = w + side if w + side in ARKIT else w if w in ARKIT else None
            if c:
                shapes.setdefault(c, [[n, 1.0]])
            elif not side and w + "Left" in ARKIT:
                shapes.setdefault("_both_" + {"eyeBlink": "blink", "eyeWide": "wide"}.get(w, w), [[n, 1.0]])
    for k in [k for k, v in shapes.items() if v is None]:
        del shapes[k]
    visemes = {}
    for v, recipe in RECIPES.items():
        if v in native:
            visemes[v] = native[v]
            continue
        row = []
        for c, w in recipe.items():
            for x in ([c] if c in ARKIT else [c + "Left", c + "Right"]):
                if x in shapes and w:
                    row += [[s, round(w * k, 4)] for s, k in shapes[x]]
        if not row and native and v not in ("rest", "MBP"):      # only vowels exist: consonants borrow a little of the nearest one
            near, k = {"FV": ("I", 0.15), "TH": ("E", 0.35), "L": ("E", 0.35), "S": ("I", 0.35), "CH": ("U", 0.45), "R": ("U", 0.35), "K": ("AA", 0.3)}.get(v, (None, 0))
            if near in native:
                row = [[s, round(w * k, 4)] for s, w in native[near]]
        visemes[v] = row
    return shapes, visemes


def face_mesh(name=None):
    """The named mesh, or the one whose shapes look most like a face."""
    obs = [o for o in bpy.context.scene.objects if o.type == "MESH" and o.data.shape_keys]
    if name:
        return next((o for o in obs if o.name == name), None) or sys.exit(f"STOP: no mesh {name!r} with shape keys; there are {[o.name for o in obs]}")
    if not obs:
        sys.exit("STOP: no mesh with shape keys in this file")
    return max(obs, key=lambda o: (sum(map(len, recognise([k.name for k in o.data.shape_keys.key_blocks[1:]]))), len(o.data.vertices)))


def load(ob, path=None):
    if path:
        with open(path, encoding="utf-8") as f:
            d = json.load(f)
        return d["shapes"], d["visemes"]
    return recognise([k.name for k in ob.data.shape_keys.key_blocks[1:]])


def side_pair(shapes, base):
    """Shapes for a movement that may exist per side or for both sides at once: {'Left': [...], 'Right': [...]} or {'both': [...]}"""
    if base + "Left" in shapes and base + "Right" in shapes:
        return {"Left": shapes[base + "Left"], "Right": shapes[base + "Right"]}
    both = shapes.get("_both_" + {"eyeBlink": "blink", "eyeWide": "wide"}.get(base, base)) or shapes.get(base)
    return {"both": both} if both else {}


class Writer:
    """Collects curves for face targets and writes them. A target is a shape key name (on every mesh that has it: head, teeth, brows),
    "bone:NAME:rx" (rx ry rz in degrees about the bone's own axes, lx ly lz in units) or "object:NAME:rz" (added to its rest)."""

    def __init__(self, ob, action, start, count):
        self.ob, self.name, self.start, self.count, self.data = ob, action, start, count, {}

    def add(self, row, values, mode="add"):
        import numpy as np
        for target, w in row:
            old = self.data.get(target, 0.0)
            self.data[target] = old + np.asarray(values) * w if mode == "add" else np.maximum(old, np.asarray(values) * w)

    def _curve(self, holder, path, index, values, tolerance):
        """holder: the ID that carries the action. Keys only where the curve bends, straight between, so it stays editable."""
        frames = keep_keys(values, tolerance)
        args = {"index": index} if index >= 0 else {}
        fc = next((f for f in bl.fcurves(holder) if f.data_path == path and f.array_index == max(index, 0)), None)
        if fc is None:
            holder.keyframe_insert(path, frame=self.start, **args)
            fc = next(f for f in bl.fcurves(holder) if f.data_path == path and f.array_index == max(index, 0))
        else:                                                                   # keep what lies outside this stretch
            for k in [k for k in fc.keyframe_points if self.start - 0.5 <= k.co.x <= self.start + self.count - 0.5][::-1]:
                fc.keyframe_points.remove(k, fast=True)
        if len(fc.keyframe_points) == 1 and abs(fc.keyframe_points[0].co.x - self.start) < 0.5:
            fc.keyframe_points.remove(fc.keyframe_points[0], fast=True)
        first = len(fc.keyframe_points)
        fc.keyframe_points.add(len(frames))
        for i, f in enumerate(frames):
            k = fc.keyframe_points[first + i]
            k.co, k.interpolation = (self.start + f, float(values[f])), "LINEAR"
        fc.keyframe_points.sort() if hasattr(fc.keyframe_points, "sort") else None
        fc.update()
        return len(frames)

    def write(self, tolerance=0.006, limit=1.0):
        import math

        import numpy as np
        total, over = 0, {}
        for target, v in self.data.items():
            v = np.broadcast_to(np.asarray(v, float), (self.count,)).copy()
            kind = target.split(":")
            if kind[0] in ("bone", "object") and len(kind) == 3:
                holder, path = None, None
                if kind[0] == "bone":
                    holder = next((o for o in bpy.context.scene.objects if o.type == "ARMATURE" and kind[1] in o.pose.bones), None)
                    owner = holder and holder.pose.bones[kind[1]]
                else:
                    holder = owner = bpy.data.objects.get(kind[1])
                if owner is None:
                    sys.exit(f"STOP: {target!r} in the map: no such {kind[0]}")
                i = "xyz".index(kind[2][1])
                if kind[2][0] == "r" and owner.rotation_mode in ("QUATERNION", "AXIS_ANGLE"):
                    owner.rotation_mode = "XYZ"
                base = (0.0 if kind[0] == "bone" else (owner.rotation_euler if kind[2][0] == "r" else owner.location)[i])
                path = ("rotation_euler" if kind[2][0] == "r" else "location")
                path = owner.path_from_id(path) if kind[0] == "bone" else path
                if kind[2][0] == "r":
                    v = np.radians(v)
                self._own(holder)
                total += self._curve(holder, path, i, base + v, tolerance * (math.radians(20) if kind[2][0] == "r" else 0.02))
                continue
            if v.max() > limit + 1e-6:
                over[target] = float(v.max())
            v = np.clip(v, 0, limit)
            for o in bpy.context.scene.objects:
                if o.type == "MESH" and o.data.shape_keys and target in o.data.shape_keys.key_blocks:
                    key = o.data.shape_keys
                    kb = key.key_blocks[target]
                    kb.slider_max = max(kb.slider_max, limit)
                    self._own(key)
                    total += self._curve(key, kb.path_from_id("value"), -1, v, tolerance)
        return total, over

    def _own(self, holder):
        ad = holder.animation_data_create()
        if ad.action and ad.action.name == self.name:
            return
        act = bpy.data.actions.get(self.name)
        if act is None:
            act = bpy.data.actions.new(self.name)
            act.use_fake_user = True
        if hasattr(act, "slots"):
            slot = next((s for s in act.slots if s.name_display == holder.name and s.target_id_type == holder.id_type), None) or act.slots.new(id_type=holder.id_type, name=holder.name)
            ad.action, ad.action_slot = act, slot
        else:                                            # before 4.4 an action belongs to one kind of data: a second one is needed for bones
            if act.id_root not in ("", holder.id_type) and len(act.fcurves):
                act = bpy.data.actions.get(f"{self.name}.{holder.name}") or bpy.data.actions.new(f"{self.name}.{holder.name}")
                act.use_fake_user = True
            ad.action = act


def keep_keys(v, tolerance):
    """Frames whose values are needed so that straight lines between them stay within the tolerance."""
    import numpy as np
    keep, stack = {0, len(v) - 1}, [(0, len(v) - 1)]
    while stack:
        a, b = stack.pop()
        if b - a < 2:
            continue
        line = np.interp(np.arange(a, b + 1), [a, b], [v[a], v[b]])
        i = int(np.argmax(np.abs(v[a:b + 1] - line)))
        if abs(v[a + i] - line[i]) > tolerance:
            keep.add(a + i)
            stack += [(a, a + i), (a + i, b)]
    return sorted(keep)


def lips(ob, shapes):
    """Pairs of vertices that lie together in the closed mouth and part when the jaw opens: (upper, lower) indices, else None."""
    import numpy as np
    from mathutils.kdtree import KDTree
    row = shapes.get("jawOpen") or shapes.get("AA")
    if not row or row[0][0] not in ob.data.shape_keys.key_blocks:
        return None
    kb = ob.data.shape_keys.key_blocks
    n = len(ob.data.vertices)
    B, D = np.zeros(n * 3), np.zeros(n * 3)
    kb[0].data.foreach_get("co", B)
    kb[row[0][0]].data.foreach_get("co", D)
    W = np.array(ob.matrix_world)[:3, :3]
    B, D = B.reshape(-1, 3) @ W.T, (D - B).reshape(-1, 3) @ W.T
    size = np.ptp(B, axis=0).max()
    tree = KDTree(n)
    for i, p in enumerate(B):
        tree.insert(p, i)
    tree.balance()
    move = np.linalg.norm(D, axis=1)
    linked = [set() for _ in range(n)]
    for e in ob.data.edges:
        linked[e.vertices[0]].add(e.vertices[1])
        linked[e.vertices[1]].add(e.vertices[0])
    out = []
    for i in np.nonzero(move > 0.5 * move.max())[0]:
        for _, j, d in tree.find_n(B[i], 12):
            if j != i and d < 0.02 * size and j not in linked[i] and move[j] < 0.45 * move[i] and not (linked[i] & linked[j]):
                out.append((np.linalg.norm(D[i] - D[j]), j, i))
                break
    if len(out) < 3:
        return None
    out.sort(reverse=True)
    out = [x for x in out if x[0] > 0.6 * out[0][0]]
    return np.array([[j, i] for _, j, i in out])


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("file")
    ap.add_argument("--mesh")
    ap.add_argument("--out")
    a = ap.parse_args(bl.script_args())
    bl.open_file(a.file)
    ob = face_mesh(a.mesh)
    shapes, vis = load(ob)
    names = [k.name for k in ob.data.shape_keys.key_blocks[1:]]
    used = {s for v in shapes.values() for s, _ in v} | {s for v in vis.values() for s, _ in v}
    have = [c for c in ARKIT if c in shapes]
    print(f"{ob.name}: {len(names)} shapes, {len(have)} of the 52 ARKit movements")
    if 0 < len(have) < 52:
        print("  missing: " + ", ".join(c for c in ARKIT if c not in shapes))
    print("  speech: " + ", ".join(f"{v}={'+'.join(s for s, _ in r) if len(r) < 3 else str(len(r)) + ' shapes'}" for v, r in vis.items() if v != "rest" and r)
          + ("; no shape for " + ", ".join(v for v, r in vis.items() if v not in ("rest", "MBP") and not r) if any(not r for v, r in vis.items() if v not in ("rest", "MBP")) else ""))
    if left := [n for n in names if n not in used]:
        print(f"  not used: {', '.join(left[:12])}{'...' if len(left) > 12 else ''}")
    if a.out:
        bl.write_json(a.out, {"mesh": ob.name, "shapes": shapes, "visemes": vis})
        print("SAVED " + a.out)


if __name__ == "__main__":
    main()
