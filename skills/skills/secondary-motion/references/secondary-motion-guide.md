# Secondary motion field guide

Provenance: body of `secondary-motion/SKILL.md` from the animation and rigging pack (`animation-rigging-skills.zip`, SHA-256 `f7e72dee1653…`), written by this pack's owner and included under the pack's MIT license; the sources it studied are credited in `../SOURCES.md`. Its frontmatter and title were replaced by this title. Skill names are unchanged, and `scripts/`, `references/` and `assets/` paths are relative to this skill's directory. The author ran the scripts on Blender 5.3 and 4.5; what this pack measured on 5.1.2 is in `procedural-3d-blender/references/version-compatibility.md`.

Secondary motion is what the body did a moment ago. It tells the audience how heavy, how soft and how fast things are, and it is nearly free: it can be computed from the clip. Three rules:

- **It follows, it never leads.** Finish the body first. Every change of the body afterwards means computing this again, so keep the command.
- **It ends as bones.** Games and most tools play bones, not simulations. Everything here comes out as keys on a skeleton.
- **It must not be noticed.** The best cape is one that nobody mentions. Too much swing makes a character light and rubbery.

## Which way

| What | Way | Script |
|---|---|---|
| Hair, tails, ears, chains, straps, antennas, belly | Bone chains on springs | `spring_bones.py` |
| Skirts, coats, short capes | Rings of chains that keep their distance (`--web`) | `spring_bones.py` |
| Long capes, flags, curtains, dresses with folds | Real cloth simulation, then few bones that reproduce it | `cloth_to_bones.py` |
| Any mesh that already deforms (Alembic, soft body, shape keys) | The same, without simulating | `cloth_to_bones.py` |
| Walls, crates, glass, statues | Break into pieces, let them fall, one bone per piece | `break_apart.py` |
| In a game, reacting to the player | The engine's own spring or cloth system, set up with the numbers from here | `references/springs.md` |

Run as `blender -b --python scripts/X.py -- ARGS`, or `python scripts/X.py ARGS` with the `bpy` package. In an open Blender (MCP) go through `scripts/live.py`; see `references/blender-notes.md`.

## Springs

```
spring_bones.py char.blend out.blend --chains "Hair*_01,Tail_01" --kind hair --loop
spring_bones.py char.blend out.blend --chains "Skirt*_0" --kind skirt --web --closed --margin 0.012 --loop --collide "Hips,Thigh.L,Thigh.R,Shin.L,Shin.R"
```

`--chains` names the *first* bone of each chain. The kinds are starting values; the numbers have a meaning, so tune with your head, not by trying:

| | Means | When you see | Change |
|---|---|---|---|
| `--swing` | how many times a second the root would swing back to its pose | Stiff as a helmet / wet noodle | lower / higher |
| `--damp` | 1 = stops without overshoot, 0.1 = keeps swinging | Trembles on and on / dead stop | higher / lower |
| `--weight` | share of gravity. The rest pose is taken as already hanging: only a tilt is felt | Hangs when the body leans too much / too little | lower / higher |
| `--air` | how much still air holds it back | Whips / drags behind like in water | higher / lower |
| `--limit` | how far a joint may leave its pose | Folds back on itself | lower |
| `--margin` | thickness kept from the body, share of the figure | Skin shows through the skirt | higher |

The body is measured from its own skin (one capsule per bone); hair that lies on the head in the rest pose may stay that deep, legs through a skirt may not. Loops run five laps and end where they began; the report says how well.
Read all of the report: how far it swings and which bone the most, how deep it goes into the body, how the loop closes. As a check on the physics, a single hanging bone swings here with the period of a textbook pendulum (2.006 s for one metre).

**Before you simulate, look at the chains.** Three to five bones for hair to the shoulder, four or five for a skirt, one every hand's width for a tail. Equal lengths. The first bone is weighted fully at the root. A chain bound with bad weights cannot be saved by physics.

## Cloth into bones

```
cloth_to_bones.py char.blend out.blend --mesh Cape --cloth cotton --pin top:0.05 --on Body --try 8,16,24 --parent Chest --loop 10
cloth_to_bones.py scene.blend out.blend --mesh Flag --range 1,81 --bones 12
```

The first simulates: it sets up the fabric, pins the top edge (or a vertex group), moves the figure from the rest pose into the first frame so that nothing starts inside the body, and plays. The second takes the mesh as it moves already. Both then
find parts that move alike, give each a bone, and improve bones and weights in turn until the skinned mesh follows the simulated one, with at most four bones a vertex. The error is printed for each number of bones; `--try` stops at the first good one.

- Up to 1 % of the mesh's size at the 99th percentile: nobody will see it. In tests a walking cape needed 6 to 12 bones, silk in a jump 24.
- What gets lost first are small folds. Keep them in a normal map, or take more bones.
- Read the first lines before the last: cloth that is pulled apart or lies in the body stays wrong with any number of bones. Setting up cloth well: `references/cloth.md`.

## Things that break

```
break_apart.py scene.blend out.blend --object Wall --pieces 30 --at 0.4,-0.15,1.0 --push 6 --on Floor --frames 60 [--settle]
```

`--at` is the point of impact: pieces are smaller there and fly from it. The result is one mesh, one skeleton, one clip. `--objects "Chunk*"` only packs pieces that were broken and simulated elsewhere. Materials, order of events, glass and wood: `references/breaking.md`.

## By hand

For three bones in one shot, keys are faster than a simulation, and for a performance (a tail that speaks) they are better. The recipe: copy the parent's motion down the chain, each bone 1 to 3 frames later and a little larger, then turn
the tip further on every change of direction. Never the same delay everywhere: it looks like a worm. Mix both: animate the root of the tail, simulate the rest.

## Symptom, cause, repair

| You see | Because | Do |
|---|---|---|
| Goes through the body | No collision there, or too few bones for the form | Name the bodies in `--collide`, raise `--margin`; for skirts `--web` |
| Trembles | Colliding on two sides, or damping too low | Fewer bodies, higher `--damp`; two bodies must not squeeze a chain |
| First frames wild | Started at rest while the clip is moving | Loops: `--loop`. Shots: let the clip start earlier and cut |
| Loop pops | Swing slower than the loop | Higher `--swing` or `--damp`, or loop two laps of the clip |
| All strands move as one | Same length, same stiffness | Vary `--swing` by 10 to 20 % between groups: run the script once per group |
| Hair stands still, then jumps | The clip has steps or pops | Repair the clip first (`anim_probe.py` in `character-animation`) |
| Cape glued to the back | Wind and inertia missing, animation runs on the spot | `--wind 0,3,0` against the direction of running (in place there is no travel to pull it) |
| Swings in the game, not in Blender, or twice | Baked keys *and* the engine's physics | One of the two |
| Weight looks wrong | Size: a big thing swings slowly | Slower by the root of its size: twice as long, 1.4 times slower |

## Before you say it is done

- [ ] Report read: depth into the body, limit, loop
- [ ] Watched in motion (`preview.py out.blend look.mp4 --view 34back`), and from below for skirts
- [ ] Differs between strands; heavier things swing slower
- [ ] Does not steal the look from the action
- [ ] The person knows which clips have it baked, and the command to repeat it
- [ ] Exported through `make_game_rig.py` (`game-ready-characters`): new bones are on the skeleton of *every* clip

## References

- `references/springs.md`: numbers for materials and body parts, laying out chains, engine systems (VRM, Unity, Unreal, Godot)
- `references/cloth.md`: fabric, pins, collision, layers, loops, how many bones
- `references/breaking.md`: how materials break, staging a collapse, budget
- `references/blender-notes.md`: installing, versions, working in an open Blender
