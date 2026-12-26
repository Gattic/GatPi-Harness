"""Recognise a humanoid skeleton: which bone is the left forearm, whatever the rig calls it.

    blender -b --python bonemap.py -- character.glb [--armature NAME] [--out map.json]

Names decide the limb ENDS (hands, feet, head, fingers); the hierarchy decides everything between them. That order
matters. The same word means different joints in different rigs ("Shoulder" is a clavicle in Mixamo and an upper arm
in Poser; "Leg" is a shin in Mixamo and a thigh elsewhere), but a forearm is always the joint above the hand.
Names are compared as whole tokens, never substrings: "forearm" contains "ear", "spring" contains "ring".

The result is plain JSON that you can correct by hand and pass back with --map to any script that takes one:
  hips, root, head: name      spine, neck: [names, bottom to top]
  clavicle.L upper_arm.L forearm.L hand.L thigh.L shin.L foot.L toe.L  (and .R)
  fingers.L: {"thumb": [names], "index": [...], ...}      twist: {bone: [its twist/roll segments]}
"""
import argparse
import json
import re
import sys

PREFIX = re.compile(r"^(mixamorig\d*|valvebiped|bip0*1|biped|cc_base|j_bip|jnt|bn|def|org|mch|ctrl|ctl|deform)(?=[ _.\-]|[A-Z]|$)[ _.\-]*", re.I)
COMPOUND = {
    "upperarm": "upper arm", "uparm": "upper arm", "lowerarm": "lower arm", "loarm": "lower arm", "forearm": "lower arm",
    "upperleg": "upper leg", "upleg": "upper leg", "lowerleg": "lower leg", "lowleg": "lower leg", "toebase": "toe",
    "upperchest": "upper chest", "collarbone": "collar", "handthumb": "hand thumb", "handindex": "hand index",
    "handmiddle": "hand middle", "handring": "hand ring", "handpinky": "hand pinky", "shldr": "upper arm", "headtop": "head top",
}
LEFT, RIGHT = {"l", "left", "lft", "lf"}, {"r", "right", "rgt", "rt"}
LEAF = {"end", "tip", "leaf", "nub", "top"}
NOT_A_JOINT = {"twist", "roll", "ik", "fk", "pole", "target", "helper", "ctrl", "socket", "attach", "weapon", "prop",
               "corrective", "adjust", "muscle", "bendy", "virtual", "track"}
FINGERS = {"thumb": "thumb", "index": "index", "pointer": "index", "middle": "middle", "mid": "middle", "ring": "ring",
           "pinky": "pinky", "little": "pinky", "pinkie": "pinky"}


class Name:
    """A bone name split into meaningful tokens, a side, an index and flags."""

    def __init__(self, raw):
        text = re.split(r"[|:]", raw)[-1] or raw
        while True:
            stripped = PREFIX.sub("", text)
            if stripped == text or not stripped:
                break
            text = stripped
        text = re.sub(r"([a-z])([A-Z])", r"\1 \2", text)
        text = re.sub(r"([A-Z]+)([A-Z][a-z])", r"\1 \2", text)
        text = re.sub(r"(?<=[A-Za-z])(?=\d)|(?<=\d)(?=[A-Za-z])", " ", text).lower()
        words = []
        for t in re.split(r"[^a-z0-9]+", text):
            words += COMPOUND.get(t, t).split()
        self.side = next(("L" if w in LEFT else "R" for w in words if w in LEFT | RIGHT), None)
        numbers = [int(w) for w in words if w.isdigit()]
        self.index = numbers[-1] if numbers else None
        self.leaf = bool(LEAF & set(words))
        self.helper = bool(NOT_A_JOINT & set(words))
        self.words = [w for w in words if not w.isdigit() and w not in LEFT | RIGHT | LEAF]
        self.stem = " ".join(self.words)

    def has(self, *options):
        return any(o in self.words for o in options)

    @property
    def finger(self):
        return next((FINGERS[w] for w in self.words if w in FINGERS), None)


class Skeleton:
    """bones: iterable of (name, parent name or None, head position or None)."""

    def __init__(self, bones):
        bones = list(bones)
        known = {b[0] for b in bones}
        self.order = [b[0] for b in bones]
        self.parent = {b[0]: b[1] if b[1] in known else None for b in bones}
        self.head = {b[0]: b[2] if len(b) > 2 else None for b in bones}
        self.children = {n: [] for n in self.order}
        for n, p in self.parent.items():
            if p:
                self.children[p].append(n)
        self.name = {n: Name(n) for n in self.order}

    def up(self, bone):
        """Ancestors from the parent to the root."""
        seen = set()
        bone = self.parent[bone]
        while bone and bone not in seen:
            seen.add(bone)
            yield bone
            bone = self.parent[bone]

    def down(self, bone):
        stack = list(reversed(self.children[bone]))
        while stack:
            b = stack.pop()
            yield b
            stack += reversed(self.children[b])

    def common(self, a, b):
        line = [a, *self.up(a)]
        return next((x for x in [b, *self.up(b)] if x in line), None)

    def size(self, bone):
        return sum(1 for _ in self.down(bone))


def _ends(sk, side, test):
    """Highest bones on this side that satisfy test(name), ignoring helpers."""
    hits = [b for b in sk.order if sk.name[b].side == side and not sk.name[b].helper and not sk.name[b].leaf and test(sk.name[b])]
    hits = [b for b in hits if not any(a in hits for a in sk.up(b))]
    return sorted(hits, key=sk.size, reverse=True)


def _limb_above(sk, end, stop, twist):
    """Real joints between a limb end and the torso, nearest first. Split segments (forearm, forearm.001) count once."""
    joints = []
    for b in sk.up(end):
        if b in stop:
            break
        n = sk.name[b]
        if n.side is None and len(joints) >= 2:             # reached the trunk (3ds Max Biped hangs thighs from a spine bone)
            break
        if n.helper:
            twist.setdefault(None, []).append(b)
            continue
        if joints and sk.name[joints[-1]].stem == n.stem and sk.name[joints[-1]].side == n.side:
            twist.setdefault(b, []).extend([joints[-1], *twist.pop(joints[-1], [])])     # the upper segment is the joint
            joints[-1] = b
        else:
            joints.append(b)
    return joints


def recognise(bones):
    """Return (map, warnings) for a humanoid. Raises ValueError when hands or feet cannot be found."""
    sk = Skeleton(bones)
    m, warnings, twist = {}, [], {}
    hands, feet = {}, {}
    for s in "LR":
        found = _ends(sk, s, lambda n: n.has("hand", "wrist") and not n.finger)
        if not found:       # a bone carrying three or more different fingers is a hand whatever its name
            found = [b for b in sk.order if sk.name[b].side in (s, None)
                     and len({sk.name[c].finger for c in sk.down(b) if sk.name[c].finger and sk.name[c].side in (s, None)}) >= 3
                     and not any(sk.name[c].side not in (s, None) for c in sk.down(b))][-1:]
        if found:
            hands[s] = found[0]
        found = _ends(sk, s, lambda n: n.has("foot", "ankle"))
        if found:
            feet[s] = found[0]
    if len(feet) < 2 or len(hands) < 2:
        raise ValueError(f"not recognised as a humanoid (hands found: {hands}, feet found: {feet}). "
                         "Write the map by hand, or treat it as a creature.")

    chest = sk.common(hands["L"], hands["R"])
    hips = sk.common(feet["L"], feet["R"])
    if hips is None or chest is None:
        raise ValueError("left and right limbs share no ancestor: the deform hierarchy is broken into separate trees. "
                         "Generated control rigs often do this; extract a single deform skeleton first.")
    if not sk.name[hips].has("hips", "hip", "pelvis"):      # some rigs hang the thighs from a spine bone or from the root
        near = [b for b in sk.order if sk.name[b].has("hips", "hip", "pelvis") and sk.name[b].side is None and not sk.name[b].helper]
        if near and (hips in sk.up(near[0]) or near[0] in sk.up(hips)):
            hips = near[0]

    for s in "LR":
        arm = _limb_above(sk, hands[s], {chest, *sk.up(chest)}, twist)
        leg = _limb_above(sk, feet[s], {hips, *sk.up(hips)}, twist)
        if len(arm) < 2 or len(leg) < 2:
            raise ValueError(f"side {s}: found {len(arm)} arm joints and {len(leg)} leg joints above the hand and foot, need 2 of each")
        m[f"hand.{s}"], m[f"forearm.{s}"], m[f"upper_arm.{s}"] = hands[s], arm[0], arm[1]
        if len(arm) > 2:
            m[f"clavicle.{s}"] = arm[2]
        if len(arm) > 3:
            warnings.append(f"extra joints above the {s} arm, left unmapped: {arm[3:]}")
        m[f"foot.{s}"], m[f"shin.{s}"], m[f"thigh.{s}"] = feet[s], leg[0], leg[1]
        if len(leg) > 2:
            warnings.append(f"extra joints above the {s} leg, left unmapped: {leg[2:]}")
        toe = [b for b in sk.children[feet[s]] if sk.name[b].has("toe", "toes", "ball") and not sk.name[b].leaf]
        toe = toe or [b for b in sk.children[feet[s]] if not sk.name[b].leaf and not sk.name[b].helper and not sk.name[b].has("heel")]
        if toe:
            m[f"toe.{s}"] = toe[0]
        fingers = {}
        for b in sk.down(hands[s]):
            n = sk.name[b]
            if n.finger and not n.leaf and not n.helper and not n.has("metacarpal", "palm", "meta", "carpal"):
                fingers.setdefault(n.finger, []).append(b)
        # a fourth joint is normally an end marker that nobody labelled; the thumb and fingers bend at three
        m[f"fingers.{s}"] = {f: chain[:3] for f, chain in fingers.items()}

    m["hips"] = hips
    spine = []
    for b in [chest, *sk.up(chest)]:
        if b == hips or b in sk.up(hips):
            break
        if not sk.name[b].helper:
            spine.append(b)
    spine.reverse()
    low_neck = [b for b in spine if sk.name[b].has("neck")]  # Biped hangs the clavicles from the neck
    spine = [b for b in spine if b not in low_neck]
    m["spine"] = spine
    if not spine:
        warnings.append("no spine joint between hips and arms")
    heads = [b for b in sk.down(chest) if sk.name[b].has("head", "skull") and not sk.name[b].leaf and sk.name[b].side is None]
    if heads:
        head = heads[0]
    else:                                                   # follow the unsided chain up from the chest
        head = chest
        while True:
            nxt = [c for c in sk.children[head] if sk.name[c].side is None and not sk.name[c].leaf and not sk.name[c].helper]
            nxt = [c for c in nxt if sk.name[c].stem == sk.name[chest].stem or sk.name[c].has("neck")]
            if not nxt:
                break
            head = nxt[0]
        if head == chest:
            head = None
            warnings.append("no head found")
        else:
            warnings.append(f"no bone is named head; took the top of the spine chain: {head}")
    if head:
        m["head"] = head
        neck = []
        for b in sk.up(head):
            if b == chest:
                break
            neck.append(b)
        m["neck"] = low_neck + neck[::-1]
    top = list(sk.up(hips))
    if top:
        m["root"] = top[-1]

    limbs = {v for k, v in m.items() if isinstance(v, str) and k not in ("root",)}
    for b in sk.order:                                      # attach every twist/roll helper to the joint it belongs to
        if sk.name[b].helper and sk.name[b].has("twist", "roll"):
            owner = next((a for a in sk.up(b) if a in limbs), None)
            if owner and b not in twist.setdefault(owner, []):
                twist[owner].append(b)
    twist.pop(None, None)
    m["twist"] = {k: v for k, v in twist.items() if v}

    if sk.head[m["thigh.L"]] is not None:
        left, right = sk.head[m["thigh.L"]], sk.head[m["thigh.R"]]
        toe_l = sk.head.get(m.get("toe.L") or "")
        if toe_l is not None:
            ankle = sk.head[m["foot.L"]]
            facing = (toe_l[0] - ankle[0], toe_l[1] - ankle[1])
            across = (left[0] - right[0], left[1] - right[1])
            # seen from above, left x up must point where the toes point
            if across[1] * facing[0] - across[0] * facing[1] < 0:
                warnings.append("bones named LEFT are on the character's right (judging by the toes): sides are swapped")
    return m, warnings


def flat(m):
    """role -> bone, one entry per joint, lists expanded as spine.0, spine.1, index.0.L ..."""
    out = {}
    for k, v in m.items():
        if k == "twist":
            continue
        if isinstance(v, str):
            out[k] = v
        elif isinstance(v, list):
            out.update({f"{k}.{i}": b for i, b in enumerate(v)})
        elif isinstance(v, dict):
            for f, chain in v.items():
                out.update({f"{f}.{i}.{k[-1]}": b for i, b in enumerate(chain)})
    return out


def from_armature(arm, deform_only=False):
    """Bones of a Blender armature in the form recognise() takes, positions in world space."""
    return [(b.name, b.parent.name if b.parent else None, tuple(arm.matrix_world @ b.head_local))
            for b in arm.data.bones if b.use_deform or not deform_only]


def load(arm, path=None):
    """The map for a Blender armature: from a JSON file, from the armature itself if it stores one, or recognised."""
    if path and path != "auto":
        with open(path, encoding="utf-8") as f:
            m = json.load(f)
        missing = [b for b in flat(m).values() if b not in arm.data.bones]
        if missing:
            sys.exit(f"map names bones that are not in {arm.name}: {missing}")
        return m
    if "bone_map" in arm:
        return json.loads(arm["bone_map"])
    try:
        m, warnings = recognise(from_armature(arm))
    except ValueError as err:
        sys.exit(f"{arm.name}: {err}")
    for w in warnings:
        print("MAP WARNING", w)
    return m


def main():
    import os
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # `blender --python` does not add this folder
    sys.dont_write_bytecode = True  # skills are installed by digest: leave no __pycache__ beside the scripts
    import bl
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("file")
    ap.add_argument("--armature")
    ap.add_argument("--out", help="write the map as JSON")
    a = ap.parse_args(bl.script_args())
    bl.open_file(a.file)
    arm = bl.armature(a.armature)
    try:
        m, warnings = recognise(from_armature(arm))
    except ValueError as err:
        sys.exit(f"{arm.name}: {err}")
    used = set(flat(m).values()) | {b for v in m["twist"].values() for b in v}
    print(json.dumps(m, indent=1))
    for w in warnings:
        print("WARNING", w)
    rest = [b.name for b in arm.data.bones if b.name not in used]
    print(f"mapped {len(used)} of {len(arm.data.bones)} bones; unmapped: {rest}")
    if a.out:
        bl.write_json(a.out, m)


if __name__ == "__main__":
    main()
