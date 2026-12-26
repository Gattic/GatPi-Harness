# Mechanical rigging field guide

Provenance: body of `mechanical-rigging/SKILL.md` from the animation and rigging pack (`animation-rigging-skills.zip`, SHA-256 `f7e72dee1653…`), written by this pack's owner and included under the pack's MIT license; the sources it studied are credited in `../SOURCES.md`. Its frontmatter and title were replaced by this title. Skill names are unchanged, and `scripts/`, `references/` and `assets/` paths are relative to this skill's directory. The author ran the scripts on Blender 5.3 and 4.5; what this pack measured on 5.1.2 is in `procedural-3d-blender/references/version-compatibility.md`.

A creature forgives. A machine does not: everyone has opened a door and driven a car, and sees at once when a hinge turns about the wrong line, a wheel slides on the road
or two gears run through each other. Good mechanical rigging is therefore mostly **finding out where and how the thing really moves**, and only then a rig.

Four rules carry everything below:

- **One part, one bone, weight 1.** Metal does not bend. Rigid weights also mean that the rig bakes to any engine without loss.
- **One joint, one axis.** The bone's own Y axis *is* the joint's axis; every other channel is locked. An animator cannot break the machine by accident.
- **The pivot comes from the geometry, not from the object's origin.** Delivered models have their origins anywhere.
- **What is linked in reality is driven in the rig.** Nobody keys a second gear by hand, or a hydraulic rod.

## The route

```
look and name the parts  ->  find pivots  ->  write the spec  ->  build  ->  test  ->  animate / drive  ->  export
```

Run as `blender -b --python scripts/X.py -- ARGS`, or `python scripts/X.py ARGS` with the `bpy` package. In an open Blender (MCP) go through `scripts/live.py`; see `references/blender-notes.md`.

**1. Understand the machine.** Before any tool, say in one sentence per part what it does: "the stick hinges on the boom, pushed by a cylinder that sits on the boom". If you
cannot say it, look at the real thing (search for a cutaway, a service manual, a video). Most wrong rigs are wrong here. Note what is linked, what has limits, and what the shot or game needs:
a background truck needs four wheels that turn, not a gearbox.

**2. Find the pivots.**

```
find_pivots.py machine.blend [--json pivots.json]
find_pivots.py machine.blend --split Body --out parts.blend        one mesh that contains many parts
```

It reads the shapes: round parts with axis, centre, radius and number of teeth; edges where two parts touch (likely hinges); round parts inside others (pistons, shafts). These
are proposals. Check each against sentence 1. A door that touches its frame on four sides has four candidates, and only the handle tells you which one is the hinge.

**3. Write the spec**: a small JSON with parts, parents, joints, limits and links. Start from the nearest example in `assets/` (door, gears, digger, engine, truck, track; `demo_machines.py` builds the parts for them, to try things out). The format is in the head of
`build_mechanism.py`; how to choose joints, limits and links is in `references/joints-and-links.md`.

**4. Build** `build_mechanism.py machine.blend spec.json rig.blend`, and read the list of controls it prints. If a control is missing, the part is driven by a link, which is right for
a second gear and wrong for a door.

**5. Test** `test_mechanism.py rig.blend`. It sweeps every control through its range and measures: parts at rest where they were modelled, nothing scaled, limits held, rim speeds of
gears equal, rods on the axis of their cylinders, wheels steering about one common point, track links evenly spaced, and where parts run into each other. A clash note names both parts and the angle: usually the limit is
too generous or the pivot a little off. Some are real and accepted (a tyre in a closed wheel arch); then `--ignore "Tyre|Arch"` and say so.

**6. Look** `preview.py rig.blend look.png --frames 1-48:6 --view 34`. Numbers do not notice that a door opens to the wrong side.

## Vehicles

```
drive_vehicle.py rig.blend out.blend --points "0,0; 0,-14; 11,-24; 25,-24" --speed "0:0, 2:9, 3.5:9, 4.5:4" --ground Road
```

computes what an animator cannot key by hand: the rear axle follows the path, its bend gives the steering, each wheel turns by the distance *its own* contact point travels, wheels stay on the ground,
and the body hangs on springs and dips, squats and leans. The rig's controls stay, so the result can be edited. It prints slip, lost ground contact, springs at their stops and sideways g. Over 0.9 g no road tyre holds:
slow down in the bend, or animate the drift on purpose. More in `references/vehicles.md`.

## Animating hard things

- **Start and stop tell the mass.** A heavy door needs 8 to 12 frames to get going and a visible settle; a drone snaps. Constant speed in the middle, because motors run at one speed.
- **Machines move one joint after another, or all at a constant ratio.** Not with overlap like an arm. An industrial robot starts and ends all axes together; an excavator driver moves two levers at once and corrects.
- **Play and vibration sell size:** a frame or two of give before a big part moves, a small shake at the stop. Not on precise machines.
- **A stop is an event.** Something that hits its limit bounces once, by a degree or two, and shakes what it is mounted on.
- Fast wheels: at 24 fps a wheel with 8 spokes seems to stand still at 3 turns a second. Real cameras show this too; motion blur or a blurred wheel texture takes over there.

## Symptom, cause, repair

| You see | Because | Do |
|---|---|---|
| The part wanders while it turns | Pivot not on the axis | `find_pivots.py`, put its centre in `"at"` |
| It turns, and also tilts | Turning about two axes, or a bone that was laid by eye | One joint, one axis. `"axis"` from `find_pivots.py` |
| Wheels slide on the ground | Rotation keyed separately from the travel | `drive_vehicle.py`; or angle = distance / radius |
| Front tyres scrub in bends | Both turned by the same angle | A `steer` link: the inner wheel turns further |
| Rod leaves its cylinder | Travel longer than the cylinder, or eyes at the wrong place | Read the hydraulics line of the test; limits on the hinge |
| Gears cut through each other | Ratio from radii that include the teeth, or half a tooth out of step | Ratio from the number of teeth; the build turns them into mesh |
| Skin of metal bends | Weights blended by automatic weighting | Weight 1 to one bone; the build does it |
| IK arm flips to the other side | Chain straight at rest, or no limits | Limits in the spec; rest with a slight bend |
| Everything explodes in the engine | Drivers and constraints were exported | Bake through `make_game_rig.py` (`game-ready-characters`) |
| 100 links, slow scene | Track links with a constraint each | Fine for one tank. For many: bake, or a scrolling texture on a plain band |

## Machine and creature together

A robot with a body plan like a person is a character: build its controls with `character-rigging`, and use the spec here only for hatches, pistons and tools. A person who uses a machine
(opens a door, turns a wheel, reloads) needs both to agree on the frame: animate the machine first, then place the hand on it with IK in the machine's space.
Weapons, turrets, transformers and props in hands: `references/weapons-and-props.md`.

## For a game

Parts that the game moves by code (wheels, turrets, doors) need clean pivots and *no* clip: export the skeleton, tell the programmer the axis (Y of the bone, or what the exporter makes of it) and the limits.
Parts with a performance (a reload, a transformation) go as clips. Either way:

```
make_game_rig.py rig.blend --out game.blend --glb machine.glb       (skill game-ready-characters)
```

The practice machines came out of it identical to the rig within 0.00 % of their size.

## Before you say it is done

- [ ] Every part moves about the line it would move about in reality, and you know why
- [ ] `test_mechanism.py`: all checks pass, clashes repaired or named
- [ ] Limits are built in, driven parts have no control
- [ ] Seen from two sides in motion
- [ ] For vehicles: slip and lost contact near zero, sideways g under 0.9 or meant
- [ ] The person knows which controls exist and what each does

## References

- `references/joints-and-links.md`: choosing joints, limits, gears, belts, cranks, hydraulics, IK over hinges
- `references/vehicles.md`: cars, trucks, tracks, trailers, aircraft; numbers for speed, suspension, steering
- `references/weapons-and-props.md`: slides, bolts, magazines, turrets, folding and transforming things, hands on objects
- `references/blender-notes.md`: installing, versions, working in an open Blender
