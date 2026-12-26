# Game-ready characters field guide

Provenance: body of `game-ready-characters/SKILL.md` from the animation and rigging pack (`animation-rigging-skills.zip`, SHA-256 `f7e72dee1653…`), written by this pack's owner and included under the pack's MIT license; the sources it studied are credited in `../SOURCES.md`. Its frontmatter and title were replaced by this title. Skill names are unchanged, and `scripts/`, `references/` and `assets/` paths are relative to this skill's directory. The author ran the scripts on Blender 5.3 and 4.5; what this pack measured on 5.1.2 is in `procedural-3d-blender/references/version-compatibility.md`.

A production rig and a game skeleton are two different things, and most export trouble comes from sending the first one. An engine wants:

- **one** root bone at the floor, and under it only bones that move skin or carry a socket
- a hierarchy that follows the body, not the control system
- **no scale** anywhere, no bendy bones, no constraints, no drivers
- at most 4 (sometimes 8) bones per vertex, adding up to 1
- each clip complete: every bone, every frame or curve, morph targets included
- metres (glTF) or centimetres (Unreal), and the right forward direction

So: **build the game skeleton as a separate, disposable product of the rig.** One command, repeatable whenever the rig or the animation changes. Never
"clean up" the production rig for export.

## The route

```
decide the contract  ->  build + bake + export  ->  read the comparison  ->  check the file  ->  test in the engine
```

Run as `blender -b --python scripts/X.py -- ARGS`, or `python scripts/X.py ARGS` with the `bpy` package (`references/blender-notes.md`).

**1. The contract.** Four answers decide everything, so ask or choose, and say what you chose:

| Question | Default |
|---|---|
| Which engine, which format? | glTF (`.glb`) for web, Godot, tools. FBX for Unreal and Unity |
| Does the skeleton have to match an existing one? | Then its names, hierarchy and rest pose are law: `--keep-names`, and compare lists before anything else |
| Who moves the character, clip or code? | Code: clips in place, speeds written down. Clip: travel on the root bone |
| Targets: joints, influences, frame rate? | 60 to 80 joints with fingers, 4 influences, 30 fps. More in `references/budgets.md` |

**2. Build, bake, export.**

```
make_game_rig.py rig.blend --out game.blend --glb char.glb --loops walk,run
make_game_rig.py rig.blend --out game.blend --fbx char.fbx --unreal
```

It works from *any* rig: Rigify, the one from `character-rigging`, or hand-made. It finds the deform bones, gives each the nearest deform bone above it as parent, turns
spines round that grow from the middle, makes thigh, shin and foot direct children of each other with twist segments as side branches, adds or keeps the root, applies modifiers and
transforms, limits weights, and samples every clip from the evaluated rig together with driven shape keys.

| Option | When |
|---|---|
| `--clips walk,run` | Only these actions. Default: all that belong to the rig |
| `--loops walk,run` | Make the last frame exactly the first |
| `--drop brow,lid,lip` | Leave out bones by part of the name (a face for a crowd). Weight goes to the next bone up |
| `--influences 8` | The engine and platform allow it, and the comparison says 4 costs too much |
| `--root-from CTL-root` | The control that carries root motion has another name |
| `--chain-twists` | The engine or an existing skeleton wants twist bones inside the chain |
| `--unreal` | Centimetres, and no extra root bone (see `references/engines.md`) |

**3. Read the comparison.** The script plays both characters and measures the distance between their skins, then imports the exported file and compares again:

```
SAME? swing: skin differs from the production rig by 1.01% of height at most (body, frame 11), 0.076% on average
READ BACK char.glb: all clips present, joints within 0.000% of height
```

- Under 0.3 % at most: nobody will see it. 1 % on a hand is a visible dent: look at that frame, both versions side by side.
- What costs: bendy bones, stretch, more than 4 influences, Preserve Volume. In a test with a generated Rigify rig, cutting to 4 influences cost 1.01 %, while straightening
  52 bendy bones together with dropped stretch cost only 0.24 %. So try `--influences 8` or better weights *before* complaining about bones.
- `STOP` lines are real: vertices without weight, lost clips, joints renamed by the format.

**4. Check the file**, whoever made it. Needs only Python and numpy:

```
python scripts/check_glb.py char.glb --loops walk,run
```

It reads skins, weights, bind matrices, units, clips, loops and dead joints, as a strict importer would. Use it as well on downloaded or generated characters, before anyone
builds on them.

**5. In the engine.** Not before the above is clean, and in this order: rest pose, scale next to a one-metre cube, facing, one clip, loop, root motion, morphs, second character
instance. Setup per engine and the fault behind each symptom: `references/engines.md`. If you cannot open the engine, say so plainly: the file was verified by re-import,
not in Unreal.

## Lower detail, and shapes for physics

```
make_lods.py game.blend --out lods.blend --glb-prefix out/char [--ratios 0.5,0.25,0.1]
make_colliders.py game.blend --json hit.json --style hitbox          for traces and damage
make_colliders.py game.blend --json ragdoll.json --style ragdoll --mass 75 --out look.blend
make_colliders.py car.blend --ucx Body --pieces 8 --out ucx.blend    convex pieces for a prop or vehicle
```

- **LODs** made by a blind Decimate lose their elbows first. This one protects folding joints and the head, hands the skin of fingers and twist joints to the bone above from the second level on, poses every level with the character's own clips and prints
  *how small the character has to be on screen* before the difference drops under a pixel. Put those heights in the engine, not round percentages. In a test 13 757 triangles became 6 905, 3 355 and 1 314, to be used below 416, 87 and 47 pixels.
- **Hit boxes and ragdolls** are fitted to the skin that each joint moves, a little inside it, because a shot that misses the picture and hits the box feels unfair. Ragdoll parts do not overlap at rest, have masses in human proportions, and joint limits read from the clips:
  elbows and knees become hinges with their axis. The JSON is in the space of each joint; `references/physics-and-lods.md` says how to bring it into each engine.

## Symptom, cause, repair

| You see | Because | Do |
|---|---|---|
| Dozens of loose root bones | "Deform bones only" on a control rig whose deform bones hang from helpers | `make_game_rig.py` |
| Extra bone above the root in Unreal, scale 100 | Blender's armature *object* is exported as a node, with metre-to-centimetre scale on it | `--unreal`. An extra node with scale 100 also breaks sockets and physics |
| Character lies down or faces sideways | Rotation left on the object, or another forward axis | Apply transforms; turn in the engine's import settings, not by a bone |
| Explodes or collapses to a point | Vertices without weight, joints beyond the limit, or wrong bind matrices | `check_glb.py` |
| Dents that are not there in Blender | Fifth influence cut, or Preserve Volume on in Blender | Limit and look *in Blender*; correctives instead of Preserve Volume |
| Clip is missing | Action without a user, not in the NLA, or without a slot for this object | The script writes one NLA track per clip, which every exporter understands |
| Clips play wrong on some bones or shapes | A channel not keyed in this clip keeps the value of the last one | Key everything in every clip; the script does |
| Correctives do nothing | Drivers do not export | Baked by the script; or rebuild the driving in the engine |
| Loop hitches | Last key is not the first pose. Players that wrap from last to first show a jump | `--loops`; `retarget.py --loop` in `motion-retargeting` |
| Clip starts late | First key is at frame 1, so at 0.04 s | Start at 0; exporters have "slide to zero" |
| Feet slide only in the engine | Movement speed differs from the clip | Take the speed from `root_motion.py` (`motion-retargeting`) |
| Names have changed | `.` and `:` are not allowed everywhere | Use `_` from the start; the read-back lists changed names |
| Hand pose breaks with additive layers | Scale or translation on joints | None in the output of the script; check_glb reports others |
| File is huge | Keys at every frame on resting joints, 4K textures, unused morphs | `references/budgets.md` |

## A set of clips

- One skeleton, one rest pose for all. Keep the character and the clips in separate files if the engine likes it that way: `--no-clips` for the character.
- Names: `category_action_variant_direction`, for example `loco_walk_fwd`, `sword_slash_01`. Lower case, no spaces.
- Every loop is marked, every speed noted, every contact frame of an attack listed. Deliver a table beside the file:

| Clip | Seconds | Loop | Speed or root motion | Events |
|---|---|---|---|---|
| loco_walk_fwd | 1.00 | yes | 1.24 m/s, in place | left foot 0.00, right foot 0.50 |

- Locomotion that will be blended starts on the same foot.
- First and last pose of transitions match the poses they join. Test the joints, not only the clips.

## References

- `references/engines.md`: Unreal, Unity, Godot, three.js and Babylon: import settings, root motion, retargeting, known traps
- `references/budgets.md`: joints, influences, animation size, compression, sockets
- `references/physics-and-lods.md`: LOD switching, hit boxes, ragdolls, convex pieces, per engine
- `references/blender-notes.md`: installing, versions, traps

## Next to this skill

Vehicles and machines go the same way out (`mechanical-rigging`). Cloth and debris come in as bones first (`secondary-motion`). One verdict over mesh, skin, clips and file: `ship_check.py` in `character-production`.
In an open Blender (MCP) run the scripts through `live.py`, see `references/blender-notes.md`.

## Before you say it is done

- [ ] `SAME?` under 0.3 % or looked at and accepted
- [ ] `READ BACK` complete, `check_glb.py` with 0 STOP, FIX items repaired or explained
- [ ] The person knows units, facing, frame rate, who moves the character, and each clip's speed
- [ ] You said whether it was tested in the engine itself or only by re-import
- [ ] The production file is untouched
