"""One verdict for a finished character: runs every checker of the neighbouring skills that applies, and puts the results on one page.

    blender -b --python ship_check.py -- char.(blend|glb) [--glb export.glb] [--loops walk,run] [--actions A,B] [--skip topology,face] [--json x.json]

  mesh     topology_audit.py     (skin-deformation)          will it bend
  skin     skin_audit.py         (skin-deformation)          weights
  rig      rig_audit.py          (character-rigging)         skeleton
  face     face_audit.py         (facial-animation)          shapes, if there is a face
  motion   anim_probe.py         (character-animation)       every clip
  export   check_glb.py          (game-ready-characters)     the file that ships
A checker whose skill is not installed beside this one is named and left out: a gap in the check, not a pass.
SHIP = nothing to repair, FIX FIRST = visible faults, BLOCKED = it will not load or play.
"""
import argparse
import glob
import json
import os
import re
import subprocess
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
sys.dont_write_bytecode = True  # skills are installed by digest: leave no __pycache__ beside the scripts
import bpy

import bl

WHERE = {"mesh": ("topology_audit.py", "skin-deformation"), "skin": ("skin_audit.py", "skin-deformation"), "rig": ("rig_audit.py", "character-rigging"), "face": ("face_audit.py", "facial-animation"),
         "motion": ("anim_probe.py", "character-animation"), "export": ("check_glb.py", "game-ready-characters")}


def script(name):
    here = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
    hit = sorted(glob.glob(os.path.join(here, "*", "scripts", name))) + sorted(glob.glob(os.path.join(here, "*", "*", "scripts", name)))
    return hit[0] if hit else None


def run(path, args, plain=False):
    exe = bpy.app.binary_path or ""
    if not plain and os.path.basename(exe).lower().startswith("blender"):
        cmd = [exe, "-b", "--python", path, "--", *args]
    elif plain and os.path.basename(exe).lower().startswith("blender"):
        cmd = [exe, "-b", "--python-exit-code", "1", "--python", path, "--", *args]
    else:
        cmd = [sys.executable, path, *args]
    p = subprocess.run(cmd, capture_output=True, text=True, errors="replace", timeout=1800)
    return p.returncode, p.stdout, p.stderr


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("file")
    ap.add_argument("--glb")
    ap.add_argument("--loops", default="")
    ap.add_argument("--actions")
    ap.add_argument("--skip", default="")
    ap.add_argument("--json")
    a = ap.parse_args(bl.script_args())
    skip = set(a.skip.split(","))
    bl.open_file(a.file)
    acts = [x.name for x in bpy.data.actions if x.frame_range[1] - x.frame_range[0] >= 2]
    arm = next((o for o in bpy.context.scene.objects if o.type == "ARMATURE"), None)
    if arm:                                                           # only clips that move this skeleton
        def moves(act):
            ad = arm.animation_data_create()
            old = ad.action
            bl.assign_action(arm, act)
            hit = any('pose.bones["' in f.data_path and f.data_path.split('"')[1] in arm.pose.bones for f in bl.fcurves(arm))
            if old:
                bl.assign_action(arm, old)
            return hit
        acts = [n for n in acts if moves(bpy.data.actions[n])]
    acts = [x for x in a.actions.split(",")] if a.actions else acts
    loops = {x for x in a.loops.split(",") if x}
    face = any(o.type == "MESH" and o.data.shape_keys and len(o.data.shape_keys.key_blocks) > 8 for o in bpy.context.scene.objects)
    glb = a.glb or (a.file if a.file.lower().endswith((".glb", ".gltf")) else None)
    jobs = [("mesh", [a.file], ""), ("skin", [a.file], ""), ("rig", [a.file], "")] if arm else []
    if face:
        jobs.append(("face", [a.file], ""))
    jobs += [("motion", [a.file, "--action", n, *(["--loop"] if n in loops else [])], n) for n in acts] if arm else []
    if glb:
        jobs.append(("export", [glb, *(["--loops", a.loops] if a.loops else [])], ""))
    rows, details, gaps = [], [], []
    for kind, args, label in jobs:
        if kind in skip:
            continue
        name, home = WHERE[kind]
        path = script(name)
        if not path:
            if name not in [g[0] for g in gaps]:
                gaps.append((name, home))
            continue
        code, out, err = run(path, args, plain=kind == "export")
        lines = out.splitlines()
        count = {k: sum(bool(re.match(rf"{k}\b", x)) for x in lines) for k in ("STOP", "FIX", "NOTE")}
        flags = [x.strip() for x in lines if "<<" in x]
        crashed = "Traceback" in err or "Traceback" in out
        bad = [x.strip() for x in lines if re.match(r"(STOP|FIX)\b", x)] + (flags if kind == "motion" else [])
        if crashed:
            bad.append("the checker itself failed: " + (err.strip().splitlines() or ["?"])[-1][:200])
        if not lines and err.strip() and not crashed:
            bad.append(err.strip().splitlines()[-1][:200])
            count["STOP"] += 1
        rows.append((kind, label, count["STOP"], count["FIX"], count["NOTE"], len(flags) if kind == "motion" else 0, crashed))
        details += [(kind, label, x) for x in bad]
    stop, fix, look = sum(r[2] for r in rows), sum(r[3] for r in rows), sum(r[5] for r in rows)
    print(f"CHECKED {os.path.basename(a.file)}")
    print(f"  {'what':8}{'clip':26}{'STOP':>5}{'FIX':>5}{'NOTE':>6}{'look':>6}")
    for k, lb, s, f, n, fl, cr in rows:
        print(f"  {k:8}{lb[:25]:26}{s:5}{f:5}{n:6}{fl:6}" + ("  checker failed" if cr else ""))
    for g, h in gaps:
        print(f"  not checked: {g} belongs to the skill {h}, which is not here")
    for k, lb, x in details:
        print(f"{k}{' ' + lb if lb else ''}: {x}")
    if not rows:
        print("VERDICT: nothing could be checked")
        sys.exit(1)
    verdict = "BLOCKED" if stop or any(r[6] for r in rows) else "FIX FIRST" if fix else "SHIP"
    print(f"VERDICT: {verdict}" + (f", {look} measured things to look at in the clips (a slide on ice is not a fault)" if look else "") + (f"; {len(gaps)} checks missing" if gaps else ""))
    print("  Numbers do not see appeal: look at preview.py from three sides, at the size and speed it will have, before calling it finished")
    if a.json:
        bl.write_json(a.json, {"verdict": verdict, "rows": rows, "findings": details, "missing": gaps})
    sys.exit(0 if verdict == "SHIP" else 1)


if __name__ == "__main__":
    main()
