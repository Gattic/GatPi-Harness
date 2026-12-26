# Character animation field guide

Provenance: body of `character-animation/SKILL.md` from the animation and rigging pack (`animation-rigging-skills.zip`, SHA-256 `f7e72dee1653…`), written by this pack's owner and included under the pack's MIT license; the sources it studied are credited in `../SOURCES.md`. Its frontmatter and title were replaced by this title. Skill names are unchanged, and `scripts/`, `references/` and `assets/` paths are relative to this skill's directory. The author ran the scripts on Blender 5.3 and 4.5; what this pack measured on 5.1.2 is in `procedural-3d-blender/references/version-compatibility.md`.

People believe a character when its **weight** makes sense and its **mind** shows. Neither comes from more keys, more
noise or more bones moving. They come from a few clear poses, placed at the right times, with the body taking part in order.

Three habits spoil animation made by script, and this skill is built against them:

1. **Guessing Euler angles** against an unknown rest pose. Here you say where things *point*.
2. **Judging from numbers or from every tenth frame.** Everything that hurts happens between neighbouring frames. Look at those.
3. **Moving everything at once.** Equal starts, equal stops, equal ease: a block of wood. Bodies unfold from the ground up.

## The route

```
intent  ->  key poses  ->  LOOK  ->  timing  ->  who leads, who follows  ->  measure + LOOK  ->  polish what the shot needs
```

**0. Say the intent in one sentence** before any key: who, doing what, how heavy, how sure of it, what for. "Tired guard
shifts his weight for the hundredth time tonight" already decides timing, posture and what must *not* move. If the person did
not say, choose, and tell them what you chose.

**1. Have a rig.** `animate.py` and `gait.py` drive rigs from `build_control_rig.py` (included; full guidance in
`character-rigging`):

```
fix_joints.py  char.glb fixed.blend
build_control_rig.py fixed.blend rig.blend
```

On any other rig the craft below holds, and `anim_probe.py` and `review_sheet.py` work unchanged; you key its controls yourself.

**2. Block with a pose table.**

```
animate.py rig.blend shot.blend shot.json
```

3 to 6 poses tell almost any action. `python animate.py --help` documents the whole vocabulary. The part used most:

| Write | Means |
|---|---|
| `"upper_arm.fk.R": {"aim": [out, forward, up], "fold": [...]}` | Where the upper arm points, and which way the elbow closes |
| `"forearm.fk.R": {"bend": 95}` | Hinge angle, 0 is straight |
| `"hand.fk.R": {"aim": [...], "palm": [...]}` | Fingers point there, palm faces there |
| `"torso": {"loc": [left, forward, up], "turn": 20, "lean": 8, "tilt": 3}` | The mass. `loc` in percent of the ankle-to-head height |
| `"foot.ik.L": {"loc": [out, forward, up], "turn": 15}`, `"foot.roll.L": {"heel": 30}` | Where the foot stands, and heel up |
| `"fist.R": 80` | Curl |
| `"like": "guard"`, `"mirror": "contact_left"` | Start from another pose, or from its mirror image |
| `"ease"`: smooth, accelerate, snap, decelerate, linear, hold, rise, fall | How the move *leaves* this pose |
| `"at": {"hand.fk.R": 2, "torso": -1}` | Shift single controls against the pose: who leads, who follows |

Working examples to copy from, all measured and looked at: `assets/cross_punch.json`, `assets/jump.json`, `assets/idle.json`.

For locomotion do not start from nothing:

```
gait.py rig.blend walk.blend walk --set '{"step": 0.7, "lean": 3, "bob": 0.05}' --table walk.json
```

Styles: `walk run sneak tired heavy proud`. It writes a pose table that you then make into a *character*. Feet cannot slide by
construction. The defaults are neutral, which means dull.

**3. Look, at once, with consecutive frames.**

```
review_sheet.py shot.blend sheet.png --frames 1-24 --views side,34
review_sheet.py shot.blend arcs.png  --frames 1-24 --views side --arcs hand.R,head --onion
review_sheet.py shot.blend arm.png   --frames 5-12 --crop arm.R --size 400
```

For the motion itself, make a film: `preview.py shot.blend look.mp4 --view 34 --loops 3` (seconds, frame numbers burnt in), or `look.png` for a quick sheet of any scene.

First question: *would I know what is happening from the silhouettes alone?* If not, fix the poses. No timing saves an unclear
pose. Second: where is the weight, over which foot? Only then timing.

**4. Time it.** Distances between keys are the performance. Numbers to start from: `references/timing-and-weight.md`.

**5. Let the body take turns.** Move hips earlier and hands later, with `at` and `lag`. See the table below.

**6. Measure.**

```
anim_probe.py shot.blend [--loop]
```

It reports contacts and slide, pops, locked or stretching limbs, who starts and stops when, gravity in flight, twinned limbs,
the loop seam, and keys per control. **It measures; you judge.** Twins are right in a cheer, a slide is right on ice, a
one-frame arrival is right for a punch. Say which findings you kept, and why.

**7. Polish only what the shot needs**, using `references/review-checklist.md`. Then look once more.

## Order of the body

Who leads depends on where the force comes from. Offsets in frames at 24 fps, to be scaled with how large and loose the character is.

| Action | Sequence |
|---|---|
| Anything thrown, struck, swung | feet, hips (-2 to -4), chest (-1), shoulder, elbow, **contact (0)**, wrist |
| Looking at something | eyes (0), head (+2 to +4), chest (+4 to +8), feet if it matters |
| Reaching for something | eyes, then hand and chest together, hips last |
| Being hit | the part hit (0), neighbours (+1 to +2), far limbs (+3 to +5), head whips last |
| Standing up | head goes forward, chest, hips leave the seat, then knees |
| Stopping | feet, hips, chest, arms (+3), hands (+5), hair and cloth (+6 and later) |
| Pushing something heavy | body leans first, for a long time, then the thing moves |

Settling is part of the move: parts that arrive later also come to rest later. A hold is not a freeze: keep breath and a slight
drift, or the character dies on screen.

## Weight, in five rules

1. **Something must push.** Before the body goes up it goes down, before right it goes left. The size of the preparation tells
   the size of the effort.
2. **Centre of mass over the support, or falling.** Standing on one foot, the pelvis shifts over it. In a walk the body *is* falling, and
   the next foot catches it.
3. **In the air nothing accelerates sideways, and down is always the same.** A jump that hangs is a parabola that is too long
   for its height. `rise` and `fall` eases on torso and feet give the exact curve.
4. **Push and flight must match.** Pushing off takes as long, relative to the rise, as the crouch is deep relative to the jump:
   `push time / rise time = crouch depth / jump height`. The same holds for landing. Shorter, and the character is shot out
   of a gun; longer, and it is lifted by a wire.
5. **Heavy starts late and stops late.** Mass shows in the start and the stop, not in the speed between.

## When something looks wrong

| It looks | Usually | Try |
|---|---|---|
| Floaty | Evenly spaced, or flight too long | Bunch frames at the ends, check gravity in the probe, shorten the flight |
| Robotic | All starts and stops coincide | `at` and `lag`; read the rhythm list of the probe |
| Weightless | Hips do not go down after contact, or go down too late | Lowest point 2 to 4 frames after the foot lands |
| Weak hit | Slow last interval, or no follow-through | The largest step of the whole move belongs in the last frame before contact |
| Mushy | Everything eases in and out | Let fast things stop hard, and slow only what is meant to be slow |
| Stiff | Straight spine, straight legs, square hips against square shoulders | Hips against chest in turn and tilt: contrast in the pose itself |
| Busy | Too many ideas | One idea per second or so. Remove, do not add |
| Feet slide | Baked or interpolated foot against a moving body | IK feet, linear or held keys in stance |
| Knee pops | Leg at more than about 98 % reach | Lower the body, raise the heel, shorten the step |
| Same on both sides | Mirrored limbs | Offset one by 1 to 3 frames, change its pose a little |
| Loop hitches | Last key is not the first, or speeds differ there | `"loop": true`; for a given clip, `retarget.py --loop` in `motion-retargeting` |
| "Mocap mush" | Clean but nobody is thinking | Fewer, clearer poses: hold them longer, move between them faster |

## Working with the person

- Show blocking early, as a sheet. Changing five poses is cheap and repainting polish is not.
- When they say "more weight" or "snappier", translate into frames and distances, do it, and name what you changed.
- When they give reference, take from it: total length, key times, who leads. Not the noise. `beside.py` puts a photo, drawing or video frame next to the same frame of the rig and tells in degrees how each limb differs; for a video it draws the chart of
  when things happen. How to work with it: `references/matching-reference.md`.
- Keep the pose table with the file. It is the version they can edit in words.

## References

- `references/timing-and-weight.md`: frames per action, spacing of hits, jumps, holds, with measured values
- `references/locomotion.md`: walks, runs, starts, stops, turns, stairs, and how to give a gait a character
- `references/action.md`: strikes, throws, being hit, lifting, pushing, getting up, contacts and props
- `references/acting-and-idles.md`: thought, eyes, breath, gestures, idles, loops for games
- `references/creatures.md`: four legs, wings, tails, spiders, snakes
- `references/matching-reference.md`: working from photos, drawings and video, joint by joint
- `references/review-checklist.md`: the last pass, with what to look for on which kind of sheet
- `references/blender-notes.md`: installing, versions, traps

## Next to this skill

Lip sync, eyes, blinks: `facial-animation`. Hair, cloth, tails that follow: `secondary-motion`, after the body is finished. On twos, cartoon, sprites: `animation-styles`. Cameras: `camera-and-staging`. Which clips a game needs: `character-production`.
In an open Blender (MCP) run the scripts through `live.py`, see `references/blender-notes.md`.

## Before you say it is done

- [ ] The intent of step 0 is readable without explanation
- [ ] You looked at consecutive frames, close up on the busiest limb, from two sides
- [ ] Every finding of the probe is repaired or named as intended
- [ ] Keys are few enough that a person can retime it: poses, not baked frames
- [ ] Loops: the last frame equals the first, and it was seen three times in a row
