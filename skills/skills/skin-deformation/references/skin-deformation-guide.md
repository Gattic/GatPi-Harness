# Skin deformation field guide

Provenance: body of `skin-deformation/SKILL.md` from the animation and rigging pack (`animation-rigging-skills.zip`, SHA-256 `f7e72dee1653…`), written by this pack's owner and included under the pack's MIT license; the sources it studied are credited in `../SOURCES.md`. Its frontmatter and title were replaced by this title. Skill names are unchanged, and `scripts/`, `references/` and `assets/` paths are relative to this skill's directory. The author ran the scripts on Blender 5.3 and 4.5; what this pack measured on 5.1.2 is in `procedural-3d-blender/references/version-compatibility.md`.

The one idea that saves the most time: **find out which kind of problem it is before touching a weight.** There are four, they
look alike, and painting cures only one of them.

| Kind | Tell-tale | Cure |
|---|---|---|
| **Placement**: the joint is in the wrong spot | Wrong already at 30 degrees. One side stretches, the other crushes, whatever you paint | Move the joint (`character-rigging`), then re-bind |
| **Weights**: the split is wrong | Lumps, islands, vertices left behind, folds away from the crease | Audit and repair |
| **Geometry of skinning**: the method itself loses volume | Clean at 45, thin at 90, collapsed at 135; or a wrist that wrings | Twist joints and correctives. **No amount of painting** |
| **Topology**: not enough or wrong loops | A fold wants to be where there is no edge | Loops at the crease, two on each side |

The third is arithmetic, and knowing it ends hours of futile painting. Where two bones share a vertex equally, linear skinning
places it at the average of two rotations, and keeps `cos(angle / 2)` of its distance from the joint:

| Bend | 45 | 60 | 90 | 120 | 135 | 180 (twist) |
|---|---|---|---|---|---|---|
| Thickness kept at the 50/50 line | 92 % | 87 % | 71 % | 50 % | 38 % | 0 |

So: up to 60 degrees good weights suffice. Beyond 90 something must be added.

## The route

```
mesh check  ->  bind  ->  audit  ->  repair  ->  range-of-motion test  ->  add what is missing  ->  test again  ->  look
```

Run everything as `blender -b --python scripts/X.py -- ARGS`, or `python scripts/X.py ARGS` with the `bpy` package
(`references/blender-notes.md`). Each script writes a new file and never the input.

**0. Can this mesh bend?** Ask before weighting, because weights only move vertices that exist:

```
topology_audit.py character.blend
```

For every joint it counts the edge rings inside the fold and how many degrees each has to turn. Under 30 looks round, over 45 shows corners. If elbows and knees are marked FIX, say so now: loops can be added in minutes before binding, and after 40 clips
they cost days. What to add where, and what to do with a mesh that cannot be changed: `references/topology.md`.

**1. Bind** (skip when the character already has weights)

```
bind_mesh.py body_and_rig.blend bound.blend
```

Blender's automatic weights solve heat flow and need one closed surface around the bones. Scans, generated meshes and kit-bashed
outfits are not that; the message is "failed to find solution for one or more bones", or worse, silence and a few dead patches.
The script tries heat weights, checks that every vertex got some, and otherwise binds a watertight voxel copy and carries the
weights back by nearest surface *facing the same way*, so one thigh cannot borrow from the other. Small stiff parts (buttons,
buckles, eyes) then follow as blocks. `--rigid Helmet:head` pins an object to a bone.

**2. Audit**

```
skin_audit.py bound.blend
```

Vertex numbers, severity and the command that repairs each finding. For every elbow and knee it also prints where the blend
sits and how wide it is, in limb radii. Good: centred within 0.2 of the joint, 10 to 90 % of the change within about 1 to 1.6
radii. Off-centre means the bend happens beside the joint. Much narrower creases like cardboard, much wider is a rubber hose.

**3. Repair**

```
skin_fix.py bound.blend fixed.blend --all            # safe: dust, islands, holes, seams, 4 influences
skin_fix.py fixed.blend fixed2.blend --joints 1.3    # rebuild elbow and knee blends as clean gradients
skin_fix.py fixed2.blend fixed3.blend --sides --mask Body
```

Only `--all` is free of artistic judgment. `--sides` (left bones pulling the right half) is right for bodies and **wrong for
skirts, robes and ponchos**, which should follow both legs. `--joints` replaces what someone may have painted with care: look at the
audit first, and leave rigid armour and mannequin joints alone.

**4. Test the range of motion**

```
rom_test.py fixed3.blend --save rom.blend
```

29 poses at angles people use. How to read it:

- `keeps`: thickness left. Compare with the table above. Near it: the weights are as good as the method allows, stop painting.
  Clearly below it: the weights or the joint are at fault.
- `dual q`: the same with Preserve Volume. The gap between the two columns is what correctives can win back.
- `strained`: share of the skin stretched or crushed to extremes. High in one place: too narrow a blend, or too few loops.
- `crossings`: surfaces passing through each other. Fingers in a fist always score; elbows and knees should stay near zero.

**5. Add what weights cannot do**

| Problem | Tool |
|---|---|
| Wrist, upper arm or thigh wrings when it rolls | `twist_bones.py in.blend out.blend --limbs forearm,upper_arm --count 2` |
| Elbow or knee thins out past 60 degrees | `bake_corrective.py in.blend out.blend --joints elbow,knee` |
| Shoulder and hip | Weights and joint first (`references/regions.md`), then `--joints shoulder_down,shoulder_forward,hip` |
| It has to look *designed*, not just not-broken | Sculpt over the posed limb, then `--target object:MySculpt --angles 120` |

Measured on a clean CC0 mannequin: forearm roll of 90 degrees kept 76 % before, 97 % with three twist joints. Elbow at 135
degrees 64 % before, 95 % with correctives; angles that were not used for fitting stayed at 96 to 99 %. The rest shape did
not move.

**6. Test again, and look.** `rom_test.py` on the new file, then the picture, close up:

```
review_sheet.py rom.blend rom.png --frames 1-12 --views 34 --cols 6 --size 360
review_sheet.py rom.blend elbow.png --frames 2 --crop arm.L --size 500
```

Judge the silhouette first, then the crease, then the volume. An elbow should show a point outside and a fold inside, not a bent pipe.
Then play a real clip. A range-of-motion pose is a stress test; what counts is the motion the character will do.

## Hand painting, when it comes to that

- Never paint without a pose. Set the joint to 90 degrees, paint, return, paint the mirrored fault.
- Paint one bone against its neighbour with **Auto Normalize** on, and lock every group you do not mean to change.
- Paint the *stiff* regions first at 1.0 (skull, ribs, pelvis, mid-limbs) and then blend between them. Blurring everything
  first is how characters turn to jelly.
- Gradients, not blobs. Along a limb the weights should fall in rings; circular dabs give a lumpy silhouette.
- Mirror by topology, then check the midline: a vertex in the middle must have the same left and right share.
- Do the body, then transfer to clothes from the body, then correct the clothes. Never paint both.

Which loops a mesh needs: `references/topology.md`. By region, with typical splits and the usual fault: `references/regions.md`. How correctives work, combinations of two joints,
sculpting them, and what survives export: `references/correctives.md`.

## Symptom, cause, repair

| You see | Because | Do |
|---|---|---|
| Vertices stay at the origin | No weight | `--fill` |
| A patch of the arm moves with the hip | Stray island from proximity | `--islands` |
| Cracks along UV seams | Split vertices with different weights | `--seams` |
| Looks fine in Blender, tears in the engine | More than 4 influences, cut without asking | `--limit 4`, look again *here* |
| Everything is right except when Preserve Volume is off | The engine has no Preserve Volume | Work with it off from the start |
| Preserve Volume puffs up the outside of the elbow | Known side effect of dual quaternions | Correctives at 85 % instead |
| Armpit caves in when the arm goes down | T-pose binding and one shoulder joint | Bind in A-pose, let the clavicle move, `shoulder_down` corrective |
| Belly folds instead of the groin | Hip joint too low | Move the joint |
| Shirt under the jacket pokes out | Two layers with different weights | Same weights on both (transfer), and delete what is never seen |
| Buttons stretch | Weighted like cloth | Rigid parts: one set of weights for the whole island |
| The fix made it worse | It was not a weight problem | Back to the first table |

## Next to this skill

Skirts, capes, hair and everything else that should *swing* gets its own bones, not cleverer weights: `secondary-motion`. Metal and wood: weight 1 to one bone, `mechanical-rigging`. Faces: `facial-animation`.
In an open Blender (MCP) run the scripts through `live.py`, see `references/blender-notes.md`.

## Before you say it is done

- [ ] Audit: no STOP, FIX items repaired or explained (a skirt is a good explanation)
- [ ] Range-of-motion numbers before and after, side by side
- [ ] You looked at elbows, knees, shoulders, wrist and hip as pictures, in motion
- [ ] It holds with linear skinning and 4 influences if it goes to an engine
- [ ] Rest shape unchanged
