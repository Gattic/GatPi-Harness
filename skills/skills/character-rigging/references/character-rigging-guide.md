# Character rigging field guide

Provenance: body of `character-rigging/SKILL.md` from the animation and rigging pack (`animation-rigging-skills.zip`, SHA-256 `f7e72dee1653…`), written by this pack's owner and included under the pack's MIT license; the sources it studied are credited in `../SOURCES.md`. Its frontmatter and title were replaced by this title. Skill names are unchanged, and `scripts/`, `references/` and `assets/` paths are relative to this skill's directory. The author ran the scripts on Blender 5.3 and 4.5; what this pack measured on 5.1.2 is in `procedural-3d-blender/references/version-compatibility.md`.

A rig is an instrument. It is good when an animator can get any pose in few moves, never fights the solver, and never finds
out that something moved by itself. All of that can be measured, and nearly everything that goes wrong was decided in the
skeleton, before the first controller existed.

So the order is fixed: **skeleton, then controls, then proof, then beauty.** Skipping the first step is the usual reason a
rig needs a hundred small repairs later.

## The route

```
audit  ->  fix joints  ->  build controls  ->  test  ->  look at it moving  ->  hand over
```

All commands run as `blender -b --python scripts/X.py -- ARGS` or, with the `bpy` package, `python scripts/X.py ARGS`.
No Blender yet, or a version question: `references/blender-notes.md`.

**1. Audit.** Nothing is changed.

```
rig_audit.py character.glb
```

| Level | Means |
|---|---|
| STOP | Fix before anything else. Building on it wastes the work: mirrored scale, joints outside the mesh, limbs bent backwards |
| FIX | Will become a visible defect or an export problem |
| NOTE | True, and often intended. Decide, do not obey |

If the skeleton is not recognised, run `bonemap.py character.glb --out map.json`, correct the JSON by hand and pass it with
`--map` everywhere. Recognition goes by hierarchy as well as names, because names lie: "Shoulder" is a clavicle in one rig
and an upper arm in the next, "Leg" a shin or a thigh.

**2. Put the joints where they fold.** This is the step people skip.

```
fix_joints.py character.glb fixed.blend
```

IK solvers, poles and auto-roll all read the fold direction from a centimetre or two: how far the knee stands off the line from
hip to ankle. Automatic fitting centres joints in the flesh, which easily puts that offset sideways. Of seven open-licence
characters fitted by a tool, three had knees that folded 14, 16 and 40 degrees away from the toes. No pole setting repairs
that. The script removes the sideways part and gives dead-straight limbs a small bend.

Do it before animating or retargeting: motion made for the old joints will be slightly off afterwards. For everything about
where joints belong, read `references/joints-and-axes.md` before placing or moving any by hand.

**3. Build the controls.**

```
build_control_rig.py fixed.blend rig.blend
```

It adds controls on top of the skeleton in the same armature. Deform bones keep name, rest pose, parent and weights; each one
follows a target by position and rotation, never by scale. The original skeleton therefore still exports, and the rig can be
thrown away and rebuilt when the character changes. Read the warnings it prints.

**4. Prove it.**

```
test_control_rig.py rig.blend
```

Some 45 checks, judged against the character's height: rest pose untouched, IK reaching its target, joints never flipping over random
targets, foot pivots sitting on the actual shoe, planted feet staying planted, both snap directions, no movement between the
frames of an FK/IK switch, no scale on anything that deforms. One failure means not finished. Fix the cause, not the tolerance.

**5. Look at it.** Numbers do not see a shoulder that collapses. Pose it (see `character-animation`) or key a few extremes, then:

```
review_sheet.py rig.blend sheet.png --frames 1-8 --views 34,side --bones
```

Look at the picture, at fists, elbows past 120 degrees, a deep squat, an arm overhead, foot roll. What looks wrong there is
usually skinning: hand over to `skin-deformation`.

## What the built rig gives

| Control | Does |
|---|---|
| `CTL-root` | Moves everything. Travel through the world and root motion live here |
| `CTL-torso`, `CTL-hips` | Body mass, pivoting at the waist. `hips` turns the pelvis alone |
| `CTL-chest`, `CTL-spine.N` | Chest bends the whole spine evenly; the single joints refine it |
| `CTL-*.fk.*` | FK arms and legs. `+X` always folds the joint the natural way, on every joint of the body |
| `CTL-hand.ik`, `CTL-foot.ik`, `*.pole` | IK ends. Poles follow the limb by themselves and are an override, not a chore |
| `CTL-foot.roll` | One control: heel up, ball, tip, toes up, bank, spin, around pivots measured on the sole |
| `CTL-fist`, `CTL-index`, `CTL-index.0`... | Whole hand, one finger, one joint |
| `CTL-settings` | `ik_arm.L`, `ik_leg.L`, `space_hand.L`, `head_free`, `arm_free.L`... |

`rig_ui.py` is embedded in the file: panel, snapping, and space switching without a jump. From Python:
`rig_ui.snap(arm, "arm.L", "IK", key=True)`, `rig_ui.switch_space(arm, "CTL-hand.ik.L", "space_hand.L", 2, key=True)`.

Defaults that carry an opinion: legs start in IK because feet stand on things, arms in FK because hands swing in arcs. Change
them per shot, not per rig.

## Decisions worth a thought

| Question | Answer |
|---|---|
| Rigify, or this builder? | Rigify when the person already works with it, wants its face, or animates only in Blender. This builder when the skeleton is given (Mixamo, engine, library) and must stay what it is |
| How many spine joints? | 3 to 5 for people. More look smoother only with enough mesh loops, and each is one more curve to polish |
| Twist joints? | At least one in the forearm if hands will be seen turning. Added by `twist_bones.py` in `skin-deformation` |
| Stretch? | Only for cartoons, and only as translation if the character goes to an engine |
| T-pose or A-pose? | A-pose, arms 30 to 45 degrees down: the shoulder then deforms from the middle of its range. T-pose when a retargeter or Unity's humanoid demands it |
| Something is asymmetric on purpose | Keep it, and pass `--map`. Do not let mirroring tools "repair" it |

## Symptom, cause, repair

| You see | Because | Do |
|---|---|---|
| Knee or elbow flips at some poses | Pole crosses the limb's axis, or the limb is dead straight at rest | `fix_joints.py`; keep the pole in the bend plane, half a limb length or more away |
| Knee points out while the foot points ahead | The rest joint stands to the side | `fix_joints.py`, rebuild |
| The limb snaps straight just before full reach | IK at over about 98 % extension: a millimetre of foot becomes degrees of knee | Lower the body or raise the heel. Stretch hides it, posing solves it |
| Pose changes when switching FK to IK | Switched without snapping, or the two chains have different rest axes | `rig_ui.snap(..., key=True)`. If it still moves, the test in step 4 says by how much |
| A limb drifts between two keys of a switch | The switch is interpolated over frames where the two chains disagree | Hold the old mode to the frame before, key both chains on the switch frame |
| Everything is a frame late, or jitters | Dependency cycle | The test prints it. Usually a deform bone used as a constraint target for its own parent |
| The rig is dead on another computer | A driver needs script permission | Keep drivers to simple expressions; the audit lists the others |
| Mesh swells or shears | A bone carries scale | Constrain position and rotation only. Never `Copy Transforms` onto deform bones |
| Mirrored poses come out wrong | Bone axes are not mirrored left to right | Animate on controls with mirrored axes; repair rolls only if no motion exists yet |
| Hand controller rotates around strange axes | The control took the wrist bone's own roll | Give the control anatomical axes and put the bone's orientation in a hidden child |

## Beyond the humanoid

- `references/controls.md`: how to build each mechanism by hand (IK/FK blend, poles, reverse foot, spaces, spine, hands,
  props) and why it is built that way. Read it to extend or repair a rig.
- `references/creatures.md`: quadrupeds, birds, wings, tails, tentacles, spiders, fish.
- `references/faces.md`: jaw, lids, eyes, lips; shapes or bones; expression sets. Lip sync, blinks and repairing shape keys: skill `facial-animation`.
- Hinges, wheels, hydraulics, gears, turrets: skill `mechanical-rigging`. Hair, skirts and tails that swing by themselves: `secondary-motion`.
- `references/joints-and-axes.md`: landmarks for every joint, axes and roll, rotation orders, naming.
- `references/blender-notes.md`: installing, version differences, traps.

In an open Blender (MCP) run the scripts through `live.py`, see `references/blender-notes.md`: they open files, and that would replace the person's scene.

## Before you say it is done

- [ ] The audit has no STOP, and every FIX is repaired or explained
- [ ] The test passes completely on the file you hand over, not on an earlier one
- [ ] You looked at a rendered sheet of extreme poses, and said what you saw
- [ ] The controls return to the exact rest pose at zero
- [ ] The person knows which control to grab first, and what the rig cannot do
