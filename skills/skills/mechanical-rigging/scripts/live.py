"""Use these scripts from inside an open Blender session without risking what is on screen.

Every script in this folder opens files, changes modes and frames, and some replace the scene. Fine in a Blender without
a window, a disaster in the one somebody is working in. So the open scene is saved as a COPY, a second, windowless Blender
works on the copy, and only the wanted piece is brought back. The user's file, selection and undo history stay as they are.

Run this inside the open Blender (a Blender MCP "execute code" tool, the Python console, or the text editor):

    import sys; sys.path.insert(0, r"/path/to/scripts"); import live
    print(live.run("rig_audit.py", "@scene"))                              # "@scene" = the copy of what is open now
    print(live.run("anim_probe.py", "@scene", "--loop"))
    job = live.start("retarget.py", "--target", "@scene", "--source", r"/clips/walk.glb", "--out", "@out")
    print(live.check(job))                                                  # long jobs: start, then ask again; the window stays usable
    live.bring_action(job, "walk", armature="Rig")                          # take the result over, as an unassigned action by default
    live.bring_objects(job, ["Rig_game"])

"@out" is a .blend beside the copy, "@out.png", "@out.glb" ... a file of that kind there. live.path(job, "@out.png") gives the real path.
"""
import os
import subprocess
import sys
import tempfile
import time

import bpy

HERE = os.path.dirname(os.path.abspath(__file__))
_jobs = {}


def _command(script, args):
    exe = bpy.app.binary_path
    if exe and "blender" in os.path.basename(exe).lower():
        return [exe, "-b", "--factory-startup", "--python-exit-code", "1", "--python", script, "--", *args]
    return [sys.executable, script, *args]                                  # the bpy package has no Blender binary


def path(job, name="@out"):
    """The real path behind @scene, @out or @out.ext of a job."""
    if name == "@scene":
        return os.path.join(_jobs[job]["dir"], "scene.blend")
    return os.path.join(_jobs[job]["dir"], "out" + (name[4:] or ".blend"))


def start(script, *args):
    """Copy the open scene, start the script on the copy, return a job number at once."""
    job = len(_jobs) + 1
    folder = tempfile.mkdtemp(prefix=f"blender_job{job}_")
    _jobs[job] = {"dir": folder, "script": os.path.basename(script), "t": time.time()}
    full = script if os.path.isabs(script) else os.path.join(HERE, script)
    if not os.path.exists(full):
        raise FileNotFoundError(full)
    if any(a == "@scene" for a in args):
        if bpy.context.object and bpy.context.object.mode == "EDIT":        # a copy made in Edit Mode holds the mesh from before the edit
            bpy.context.object.update_from_editmode()
        bpy.ops.wm.save_as_mainfile(filepath=path(job, "@scene"), copy=True, relative_remap=True, compress=True)
    real = [path(job, a) if a == "@scene" or a == "@out" or a.startswith("@out.") else a for a in map(str, args)]
    log = open(os.path.join(folder, "log.txt"), "w", encoding="utf-8")
    env = {k: v for k, v in os.environ.items() if not k.startswith("PYTHON")}
    _jobs[job]["p"] = subprocess.Popen(_command(full, real), stdout=log, stderr=subprocess.STDOUT, cwd=folder, env=env)
    return job


def check(job, tail=60):
    """What the script has printed so far, and whether it is done."""
    j = _jobs[job]
    code = j["p"].poll()
    noise = ("Blender quit", "Read blend", "Info: Saved", "scripts disabled", "INFO", "Fra:", "Saved:")
    lines = [x.rstrip() for x in open(os.path.join(j["dir"], "log.txt"), encoding="utf-8", errors="replace") if x.strip() and not any(n in x for n in noise)]
    state = f"running for {time.time() - j['t']:.0f} s" if code is None else "done" if code == 0 else f"ended with code {code}: read the last lines"
    return f"[job {job} {j['script']}: {state}]\n" + "\n".join(lines[-tail:])


def run(script, *args, wait=120):
    """start() and wait. After `wait` seconds it returns with the job still running; use check(job) later."""
    job = start(script, *args)
    try:
        _jobs[job]["p"].wait(wait)
    except subprocess.TimeoutExpired:
        pass
    return check(job)


def bring_action(job, action, armature=None, assign=False, source="@out"):
    """Append an action from a job's result. Existing actions are never overwritten: Blender numbers the new one."""
    file = source if os.path.isabs(source) else path(job, source)
    with bpy.data.libraries.load(file) as (there, here):
        if action not in there.actions:
            raise KeyError(f"no action {action!r} in the result; there are {list(there.actions)}")
        here.actions = [action]
    act = here.actions[0]
    act.use_fake_user = True
    if assign:
        ob = bpy.data.objects[armature] if armature else bpy.context.object
        ad = ob.animation_data or ob.animation_data_create()
        ad.action = act
        if hasattr(ad, "action_slot") and ad.action_slot is None and len(act.slots):
            ad.action_slot = act.slots[0]
    return act.name


def bring_objects(job, names, source="@out", collection=None):
    """Append objects (with their meshes, armatures, actions) from a job's result into the open scene."""
    file = source if os.path.isabs(source) else path(job, source)
    with bpy.data.libraries.load(file) as (there, here):
        missing = [n for n in names if n not in there.objects]
        if missing:
            raise KeyError(f"not in the result: {missing}; there are {list(there.objects)[:20]}")
        here.objects = list(names)
    into = bpy.data.collections[collection] if collection else bpy.context.scene.collection
    for ob in here.objects:
        into.objects.link(ob)
    return [ob.name for ob in here.objects]
