# Joints and links

## Which joint

| Real thing | Joint | Limits to start from |
|---|---|---|
| Room door | hinge | 0 to 95, 170 without a wall behind |
| Car door | hinge, axis leaning 2 to 4 deg inwards | 0 to 65, rests at about 30 and 65 |
| Cupboard, laptop, box lid | hinge | 0 to 110 / 0 to 135 / 0 to 100 |
| Handle, lever, trigger | hinge | 0 to 40 / 25 / 15 |
| Drawer, slide, bolt, piston rod | slider | the depth less a third (a drawer keeps a third inside) |
| Knob, shaft, wheel, pulley, rotor | turn | none |
| Road wheel | wheel | travel -0.08 to 0.10 m on a car |
| Ball joint, turret on a gimbal, antenna | ball | cone and turn separately |
| Everything bolted on | fixed | |

Give a part the parent that *carries* it, not the one that moves it. A bucket hangs on the stick although a cylinder on the stick moves it.

The direction of `axis` decides which way is positive: point the right thumb along it, the fingers curl towards plus. Choose it so that plus means "open", "up" or "extend"; an animator reads the channel
without thinking then. `at` is any point on the axis; for a hinge take the middle of the pin.

## Gears

- Turns are in the ratio of **teeth**, not of outer radii: 12 to 30 means the small one turns 2.5 times. The script counts teeth from the geometry and prints what it found; correct it with `"teeth"` when
  worn or stylised teeth fool it.
- Distance of the axes = module × (teeth A + teeth B) / 2. If the model does not keep to it, the teeth either overlap or do not touch, and no rig repairs that: move a gear.
- Neighbours turn against each other; a gear inside a ring turns the same way (`"inside": true`).
- Three gears in a closed triangle cannot turn. If a design shows this, tell the person: it is a famous mistake on logos and steampunk props.
- Worm on a wheel: one turn of the worm moves the wheel by one tooth, and the wheel cannot drive the worm. Write it as `gears` with teeth [1, n].
- Bevel gears: the same, with crossing axes.

## Belts and chains

`belt` drives by radii (or by teeth of sprockets) and both pulleys turn the same way; for a crossed belt, which turns them against each other, write `gears` with the two radii as `"teeth"`. The belt itself: a closed band with a scrolling texture is enough for most shots. A chain whose links are seen is a `track`.

## Crank and piston

`crank` needs two points at rest: the pin (crank to rod) and the wrist (rod to piston). The piston is then computed exactly, and the crank can turn as often as it likes. Things people get wrong:

- The piston does not move like a sine: it is faster in the upper half. The shorter the rod, the stronger.
- Four strokes need two turns of the crank; the camshaft turns at half speed (gears 1 to 2).
- Firing order of a four-cylinder: 1-3-4-2, pistons 1 and 4 go up together.

## Hydraulics and gas springs

`piston` needs the two eyes, where cylinder and rod are pinned. Each part then points at the other's eye for ever, and the length follows from the machine. So the *hinge* is animated, and the cylinder follows,
although in reality it is the other way round. Nobody sees the difference, and it cannot jam.

Check in the test output: at full extension a third of the rod should still be inside; at the shortest, the rod must not come out at the back. If it fails, the eyes are not where you think, or the limits of the hinge are too wide.
Real machines have the same problem and solve it with limits too.

## IK over hinges

`arm` puts one target on a chain of hinges. The solver honours the axis lock and the limits of every joint, so it can fail to reach: that is correct. `ik_NAME` on the control goes from 0 (turn the joints) to 1 (move the tip).

- An industrial robot has six axes: three to place the wrist, three to turn the tool. Use `arm` for the first three, turn the last three by hand.
- Programs move robots in two ways: all joints together to a pose (the tip runs in an arc), or the tip in a straight line at constant speed (welding, gluing). Pick one per move and stay with it.
- Straight chains at rest confuse any solver: model or pose the arm slightly bent.

## Linkages that are not on the list

Scissor lifts, four-bar linkages, landing gear, umbrella ribs: find the *one* number that everything depends on (an angle, a length), make it the control, and compute the others from it.

- A closed loop of hinges: rig it as two chains from the two fixed points and let one chain's tip follow the other (IK, two bones). A four-bar linkage is exactly that.
- A scissor lift: every arm turns by the same angle, alternately plus and minus; height = stages × length × sin(angle).
- If a formula needs more than arithmetic, `min max sin cos asin atan sqrt` and the like, bake it: other driver expressions do not run on machines with scripts switched off.
