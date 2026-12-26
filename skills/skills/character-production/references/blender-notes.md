# Running and scripting Blender

## Getting a Blender

1. An installed Blender: `blender -b --python SCRIPT.py -- ARGS`.
2. No Blender on the machine: it is a Python package. Each release needs one exact Python version.

| Blender | Python | |
|---|---|---|
| 5.1 and later | 3.13 | `uv venv --python 3.13 env && uv pip install -p env bpy` |
| 4.2 LTS, 4.5 LTS, 5.0 | 3.11 | `uv venv --python 3.11 env && uv pip install -p env "bpy==4.5.*"` |

Then `env/bin/python SCRIPT.py ARGS`, without the `--`. No display or GPU is needed: `review_sheet.py` renders on the CPU.
If `pip` says "no matching distribution", the Python version is wrong, not the package.

Arguments that begin with a minus are fine (`--view -60,15`).

## Working in someone's open Blender (MCP)

A Blender MCP server, or any tool that runs Python in a Blender with a window, works in the scene that a person has open. Their undo history, selection and unsaved changes are at stake. So:

1. **Look first:** object list, frame range, one screenshot. Name what you will change before you change it.
2. **Never open or import over it.** These scripts refuse to (`open_file` stops with a message when Blender has a window).
3. **Run scripts through `live.py`.** It saves a *copy* of what is open now, unsaved changes included, runs a second Blender without a window on the copy, and brings back only what you name:

```python
import sys; sys.path.insert(0, r"/path/to/this/skill/scripts"); import live
print(live.run("review_sheet.py", "@scene", "@out.png", "--frames", "1-24:3"))
job = live.start("some_script.py", "@scene", "@out")       # long jobs: start, ask again later, the window stays usable
print(live.check(job))
live.bring_action(job, "walk", armature="Rig")              # arrives unassigned: the person decides
live.bring_objects(job, ["Rig_game"])
```

4. The scripts must lie on *that* computer. If they are only here, write them there first (each is a plain text file; `bl.py` and whatever it imports go with it), or work on a copy of the file here and send it back.
5. MCP calls time out, often after 60 to 180 seconds. Anything longer: `start` and `check`, not `run`.
6. Small edits (a key, a constraint, a weight) may be made directly. One change per call, `bpy.ops.ed.undo_push(message="...")` after it, then a screenshot.
7. No purge, no "apply all", no deleting of what you did not make.

## Looking at motion

`review_sheet.py` shows neighbouring frames with arcs and bones; `preview.py` makes an MP4 or a sheet of any scene in seconds: `preview.py x.blend look.mp4 --view 34 --loops 3`. If you cannot watch video yourself, make the sheet for your eyes and the film for the person's.

## Versions

The scripts were run on 5.3 and 4.5. They go through `bl.py`, which hides the differences below. Import it in your own scripts too.

## What changed between versions

| Old code | Breaks in | Use |
|---|---|---|
| `action.fcurves`, `action.groups` | 5.0 (removed) | `bl.fcurves(ob)`, or the channelbag of the action's slot |
| `ad.action = act` and nothing plays, no error | 4.4 | also set `ad.action_slot`; `bl.assign_action` does |
| `bone.select` on armature bones | 5.0 | `pose_bone.select` |
| engine id `BLENDER_EEVEE_NEXT` | 5.0 | `BLENDER_EEVEE` again |
| bone layers, `pose.bone_groups` | 4.0 | bone collections, `pose_bone.color` |

An action in 4.4+ can hold several slots: one for the armature, one for shape keys. Code that takes "the first F-curves"
gets whichever slot comes first.

## Traps that produce wrong results without an error

- **Writing a property and reading a pose in the same breath.** After setting channels or custom properties from Python, call
  `ob.update_tag()` and `view_layer.update()`. Drivers do not notice Python writes by themselves.
- **Setting `pose_bone.matrix` for a parent and its child in one go.** The setter uses the parent's *evaluated* matrix. Update
  between hierarchy levels.
- **`animation_data_clear()`** deletes drivers together with keys. To detach a clip, set `animation_data.action = None`.
- **Unkeyed channels keep the last value.** A clip that does not key a bone shows whatever the previous clip left there, in
  Blender and in the exported file. Key every channel a character uses, in every clip, even if only at rest.
- **Hidden is not the same as disabled.** Objects disabled in the viewport are not evaluated: their constraints and drivers stand still.
- **`matrix_world` of an armature is rarely identity.** Imported files often sit under a 0.01 scale and a 90 degree turn. Divide
  them out when comparing rest poses; forgetting it is the usual reason for a factor of 100.
- **Edit bones are not bones.** `data.edit_bones` exists only in Edit Mode, and a reference to one is dead after leaving it.
  Reading it later can crash. Keep names, not references.
- **Adding and removing F-curve keys one by one** is quadratic. Use `keyframe_points.add(n)` and `foreach_set("co", ...)`.
- **Sampling by stepping the frame forward** accumulates error and shifts phase by a frame. Always go to absolute times.
- **Quaternion keys with opposite signs** are the same rotation, but interpolation between them spins the long way. Make each
  key's sign agree with the one before.
- **Driver expressions** run without script permission only while they stay simple: arithmetic, comparisons, `min max sin cos
  asin radians` and the like. One function call beyond that and the driver freezes on machines with auto-run off.
- **`Swing + Twist` driver variables** (rotation mode `SWING_TWIST_Y`, local space) return the pure roll of a bone in `ROT_Y`.
  Plain Euler Y does not: it picks up false roll as soon as the joint also bends.
