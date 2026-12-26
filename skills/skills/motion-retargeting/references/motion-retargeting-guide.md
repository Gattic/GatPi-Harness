# Motion retargeting field guide

Provenance: body of `motion-retargeting/SKILL.md` from the animation and rigging pack (`animation-rigging-skills.zip`, SHA-256 `f7e72dee1653…`), written by this pack's owner and included under the pack's MIT license; the sources it studied are credited in `../SOURCES.md`. Its frontmatter and title were replaced by this title. Skill names are unchanged, and `scripts/`, `references/` and `assets/` paths are relative to this skill's directory. The author ran the scripts on Blender 5.3 and 4.5; what this pack measured on 5.1.2 is in `procedural-3d-blender/references/version-compatibility.md`.

Copying rotations from one skeleton to another never works, and it is worth knowing why, because every failure below comes from
one of these five differences:

| Two skeletons differ in | Copying then gives | What solves it |
|---|---|---|
| Names and hierarchy | Nothing moves, or the wrong part does | A bone *map*, found by structure and checked by a person |
| Bone roll (local axes) | Elbows bend sideways, wrists spin | Transfer in **world** space, as the turn away from rest |
| Rest pose (T against A) | Arms hang 45 degrees too low or cross the body | Bring the target into the *source's* rest pose first |
| Proportions | Feet slide, sink, float; hands miss | Scale the pelvis path by leg length, then re-solve the contacts |
| Number of joints | Kinks in the back, dead neck | Match by position along the chain |

`retarget.py` does all five and reports what it measured. Your job is to check the map, read the report, look at the result and
decide about style.

## The route

```
get the clip  ->  check both skeletons  ->  retarget  ->  read the report  ->  LOOK  ->  tidy or restyle  ->  deliver
```

Run as `blender -b --python scripts/X.py -- ARGS`, or `python scripts/X.py ARGS` with the `bpy` package (`references/blender-notes.md`).

**1. The clip.** `.glb .gltf .fbx .bvh .blend`. No clip yet? See "Free clips" below. Look at it first; retargeting cannot make a bad clip good:

```
review_sheet.py clip.glb clip.png --frames 1-40:3 --views side,front        # no mesh needed: draws a stick figure
```

**2. The skeletons.** `bonemap.py file.glb` prints which bone it takes for which role. It knows structure as well as names and has been
checked on Mixamo, Unreal, 3ds Max Biped, DAZ, VRM and Rigify naming. Read the list anyway: ten seconds here save an hour. Wrong or
missing entries: `--out map.json`, edit, and pass it with `--source-map` or `--target-map`.

For the target, run `fix_joints.py target.glb target.blend` **before** the transfer if the character was rigged automatically. Knees
whose rest joint stands to the side fold sideways in every clip.

**3. Transfer.**

```
retarget.py --target target.blend --source walk.glb run.fbx cross.bvh --out result.blend --glb result.glb
```

| Option | When |
|---|---|
| `--loop` | The clips are cycles. Closes the seam in both conventions and treats a stance that crosses it as one |
| `--hands` | Hands touch each other: clapping, praying, two-handed grip |
| `--arms-out 6` | Arms sink into a wider body or a coat. Negative for a thinner one |
| `--reference 0` | The file's rest pose is not a pose (all bones along one axis, or folded up), but this *frame* shows a T-pose |
| `--align delta` | Both rest poses are the same on purpose, and you want to keep the target's own arm angle |
| `--no-feet` | Swimming, flying, lying: no ground |
| `--fps 30` | Sample at the game's rate instead of the scene's |

**4. The report**, line by line:

- `travel scaled 1.18`: ratio of the leg lengths. Speeds change by the same factor, so tell whoever moves the character.
- `worst slide in a stance 4.48 % -> 0.91 %`: of body height. Under 1 % is hard to see. If the first number is large, the *source* slides.
- `pelvis lowered up to 1.9 %`: legs could not reach. Up to 2 or 3 % is fine; more means the character is much shorter-legged for this
  step length: `--scale` with a smaller number.
- `toes lifted out of the floor`: the source pushes its toes through the ground. Repaired.
- `not in source`: these roles stay at rest or follow their parent. Fingers here? Give them a natural curl afterwards.
- `read back from Blender`: re-reads the file against the plan. Anything above 0.5 stops with the name of the bone: constraints or drivers
  on the target are fighting. Retarget onto the *plain* skeleton.

**5. Look.** Source and result side by side, same frames, two views. Then measure like any animation:

```
review_sheet.py result.blend r.png --action walk --frames 1-24:2 --views side,34
anim_probe.py result.blend --action walk --loop
```

Look at: palms and thumbs (roll errors show there first), elbows against the ribs, hands on hips and props, neck, feet from the front.

**6. Tidy or restyle.** `references/cleanup.md` covers noise, foot contacts, popping, loops, trimming and blending. To *edit* the motion as an
animator, bring it onto a control rig with few keys:

```
build_control_rig.py target.blend rig.blend
to_controls.py --rig rig.blend --motion result.blend --out shot.blend --tolerance 1.0
```

Measured on three clips: exact to 0.06 degrees with every frame keyed; with tolerance 1.0, 12 to 33 % of the keys and the deform bones within
about 5 degrees at the worst moment. Legs arrive in IK and stay planted while you change the body.

**7. Root motion.** `retarget.py` puts all travel into the pelvis and leaves the root still. Convert as needed:

```
root_motion.py result.blend                                          # only measure: distance, speed, turn, treadmill speed
root_motion.py result.blend --out rm.blend --to-root --path smooth   # engine moves the character from the clip
root_motion.py result.blend --out ip.blend --in-place                # the game moves it; prints the exact speed
```

`--path line` for steady cycles, `smooth` for starts and turns, `exact` for rolls and dodges.

## Symptom, cause, repair

| You see | Because | Do |
|---|---|---|
| Crossed or hanging arms, everywhere by the same angle | Rest poses differ and were not aligned | Leave `--align direction` on; if the source's rest is no pose, `--reference` |
| Forearms twisted like a wrung cloth | Palm direction differs in the two rests | Check that the fingers are mapped: the palm is read from them. Add twist joints (`skin-deformation`) |
| Left and right swapped | The file calls them so, or the figure is mirrored | The map warns; swap in the JSON |
| Character lies on its back, or is 100 times too large | Axis and unit of the file | Apply rotation and scale; the script stops on lying bodies |
| Feet slide in the *engine* only | Moved at another speed than the clip's | Take the speed from `root_motion.py` |
| Knees snap straight | Longer legs, or step length at the limit | Slightly smaller `--scale` |
| Hands miss the prop or the hip | Proportions | `--hands` for hand to hand. For a prop: IK target on the prop (`character-animation`, `references/action.md`) |
| Hands go through a belly, coat or hat | The source did not have one | `--arms-out`, then fix the few worst frames by hand |
| Back has a kink | Chain mapped wrongly, often a neck bone counted as spine | Correct the lists in the map |
| Fingers are frozen flat | No fingers in the source | Pose them: slightly curled, little finger most |
| Tiny jump at every loop | Clip is cut one frame short | `--loop` |
| Fine in one clip, wrong hand pose in the next | A channel without keys keeps the last clip's value | Every clip must key every bone; the script does |
| It moves right but reads wrong | A heavy man's walk on a child | Not a bug. Change timing and size (`character-animation`) |

## Free clips

- **Mesh2Motion** (mesh2motion.org): several hundred clips for humans, plus fox, horse, bird, dragon, spider, snake and others. The
  animation library is offered as CC0. Some of its *character* models are CC-BY or CC-BY-SA, so check the one you take.
- **CMU motion capture database**: thousands of takes, free to use, raw. Expect to clean.
- **Mixamo**: free with an account, usable in projects, not to be redistributed as clips.

Say in the project where each clip came from and under which licence. Licences change, so look at the page on the day.

## Where it goes next

Hair and cloth are computed on the finished clip: `secondary-motion`. A clip that should look less like a recording: `animation-styles`. Keys that a person can edit: `to_controls.py`. An engine: `game-ready-characters`. Whole sets, and what is still missing: `character-production`.
In an open Blender (MCP) run the scripts through `live.py`, see `references/blender-notes.md`.

## References

- `references/how-it-works.md`: the mathematics, for writing a retargeter in three.js, Unity or elsewhere, and for judging someone else's
- `references/cleanup.md`: motion capture clean-up, contacts, loops, trimming, layering
- `references/blender-notes.md`: installing, versions, traps

## Before you say it is done

- [ ] You read the bone map of both skeletons
- [ ] Source and result were seen side by side, same frames, from two sides
- [ ] Slide under 1 % of height, or explained; no STOP
- [ ] Speed or root motion is stated in numbers for whoever uses the clip
- [ ] Origin and licence of the clip are written down
