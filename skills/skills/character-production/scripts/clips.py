"""Which clips does this kind of game need, which are there, and are they the right length?

    python clips.py --list
    python clips.py "third person action" [char.glb | folder of .glb | list.txt] [--fps 30] [--all] [--csv todo.csv] [--sets my_sets.json]

Plain Python, no Blender. Without a file it prints the list as a brief: lengths, loops, root motion, events. With one it matches names
(walk_fwd = walk_forward = WalkF), and reports what is missing, what is too long or too short to feel right, and what is not on the list.
"""
import argparse
import csv
import glob
import json
import os
import re
import struct
import sys

SAME = {"fwd": "forward", "f": "forward", "bwd": "back", "backward": "back", "backwards": "back", "b": "back", "l": "left", "r": "right", "atk": "attack", "death": "die", "dead": "die", "dying": "die", "hurt": "hit", "damage": "hit",
        "gethit": "hit", "jog": "run", "falling": "fall", "landing": "land", "dodge": "roll", "standup": "getup", "shoot": "fire", "guard": "block", "crouched": "crouch", "sneak": "crouch", "spawn": "intro", "taunt": "win", "victory": "win"}


def words(name):
    s = re.split(r"[|:]", name)[-1]
    s = re.sub(r"(?i)^(anim|animation|armature|am|a|as|seq)[_ ]", "", s)
    s = re.sub(r"([a-z])([A-Z0-9])", r"\1 \2", s).lower()
    out = [SAME.get(w, w) for w in re.split(r"[^a-z0-9]+", s) if w]
    return [w.lstrip("0") or "0" for w in out if w not in ("loop", "anim", "rm", "ip", "inplace", "root", "motion", "the", "a", "c", "d")]


def score(a, b):
    a, b = words(a), words(b)
    if a == b:
        return 1.0
    if "".join(a) == "".join(b):
        return 0.98
    A, B = set(a), set(b)
    return 0.9 * len(A & B) / len(A | B) if A & B else 0.0


def lengths(path):
    """{clip: seconds} of a .glb, of all .glb in a folder, or of a text file with 'name frames' lines."""
    if os.path.isdir(path):
        out = {}
        for f in sorted(glob.glob(os.path.join(path, "**", "*.glb"), recursive=True)):
            got = lengths(f)
            out |= {os.path.splitext(os.path.basename(f))[0]: next(iter(got.values()))} if len(got) == 1 else got
        return out
    if path.lower().endswith(".glb"):
        with open(path, "rb") as f:
            raw = f.read(20)
            if raw[:4] != b"glTF":
                sys.exit(f"STOP: {path} is not a GLB file")
            j = json.loads(f.read(struct.unpack_from("<I", raw, 12)[0]))
        out = {}
        for i, a in enumerate(j.get("animations", [])):
            t = [j["accessors"][s["input"]] for s in a["samplers"]]
            out[a.get("name", f"clip {i}")] = max((x.get("max", [0])[0] for x in t), default=0) - min((x.get("min", [0])[0] for x in t), default=0)
        return out
    out = {}
    with open(path, encoding="utf-8") as f:
        for x in f:
            p = re.split(r"[\t,; ]+", x.strip())
            if p and p[0] and not p[0].startswith("#"):
                out[p[0]] = float(p[1]) / 30 if len(p) > 1 and re.match(r"^[\d.]+$", p[1]) else None
    return out


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("genre", nargs="?")
    ap.add_argument("have", nargs="?")
    ap.add_argument("--list", action="store_true")
    ap.add_argument("--all", action="store_true", help="count the optional clips as missing too")
    ap.add_argument("--fps", type=float, help="write lengths at this rate")
    ap.add_argument("--csv")
    ap.add_argument("--sets", default=os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "assets", "clip_sets.json"))
    a = ap.parse_args()
    with open(a.sets, encoding="utf-8") as f:
        sets = {k: v for k, v in json.load(f).items() if not k.startswith("_")}
    if a.list or not a.genre:
        for k, v in sets.items():
            print(f"{k}: {len(v['clips'])} clips, {sum(bool(c.get('must')) for c in v['clips'])} needed. {v['about']}")
        return
    best = max(sets, key=lambda k: (a.genre.lower() == k, score(a.genre, k)))
    if a.genre.lower() != best and score(a.genre, best) == 0:
        sys.exit(f"STOP: no list for {a.genre!r}; there are {', '.join(sets)}")
    S = sets[best]
    base = S.get("fps", 30)
    fps = a.fps or base
    rate = fps / base
    have = lengths(a.have) if a.have else None
    pairs, used = {}, set()
    if have:
        rank = sorted(((score(n, c["name"]), n, c["name"]) for n in have for c in S["clips"]), reverse=True)
        for s, n, c in rank:
            if s >= 0.6 and c not in pairs and n not in used:
                pairs[c] = n
                used.add(n)
    print(f"{best.upper()} at {fps:g} fps. {S['about']}")
    rows, missing, off = [], [], 0
    for c in S["clips"]:
        lo, hi = (round(x * rate) for x in c["frames"])
        mark = ""
        if have is not None:
            n = pairs.get(c["name"])
            if n is None:
                mark = "MISSING" if c.get("must") else "missing, optional"
                if c.get("must") or a.all:
                    missing.append(c["name"])
            else:
                f = have[n]
                f = None if f is None else f * fps
                mark = f"{n}: " + ("there" if f is None else f"{f:.0f} frames")
                if f is not None and hi > 1 and not 0.7 * lo <= f <= 1.4 * hi:
                    mark += "  << " + ("longer than it can feel quick" if f > hi else "too short to read") + f" ({lo}-{hi})"
                    off += 1
        ev = ", ".join(f"{k} @{round(v * (lo + hi) / 2)}" for k, v in c.get("events", {}).items())
        rows.append([c["name"], f"{lo}-{hi}" if lo != hi else str(lo), "loop" if c["loop"] else "", c.get("root", ""), "needed" if c.get("must") else "", ev, c.get("note", ""), mark])
    w = [max(len(r[i]) for r in rows) for i in range(6)]
    for r in rows:
        print("  " + "  ".join(x.ljust(n) for x, n in zip(r[:6], w)).rstrip() + (f"  ({r[6]})" if r[6] else "") + (f"   {r[7]}" if r[7] else ""))
    if have is not None:
        extra = [n for n in have if n not in used]
        print(f"{len(pairs)} of {len(S['clips'])} there, {len(missing)} to make{': ' + ', '.join(missing) if missing else ''}; {off} of unusual length" + (f"; not on the list: {', '.join(extra[:12])}{'...' if len(extra) > 12 else ''}" if extra else ""))
    if a.csv:
        with open(a.csv, "w", newline="", encoding="utf-8") as f:
            csv.writer(f).writerows([["clip", "frames", "loop", "root", "needed", "events", "note", "state"], *rows])
        print("SAVED " + a.csv)
    sys.exit(1 if missing else 0)


if __name__ == "__main__":
    main()
