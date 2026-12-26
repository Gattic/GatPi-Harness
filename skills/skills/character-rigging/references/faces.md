# Faces

## Bones or shapes?

| | Shapes (morph targets) | Bones |
|---|---|---|
| Best for | Lips, cheeks, brows, wrinkles: anything that slides and bulges | Jaw, eyes, lids of simple characters, tongue, ears |
| Weakness | Memory per vertex, travel in straight lines | Hard to make flesh look fleshy |
| Crowd or mobile | A few | 10 to 30 joints |
| Performance capture | Expected by nearly every face tracker | Needs a mapping layer |

A good default: **jaw and eyes are bones, everything else is shapes.** Things that rotate in life rotate in the rig. A jaw
opened by a shape moves the chin on a straight line and shrinks at half open.

## Jaw

- Pivot just in front of the ear, at ear-lobe height, not in the corner of the mouth.
- Opening is a turn **plus** a small forward slide after about 15 degrees. Drive it from the turn.
- Lower teeth and tongue follow the jaw. Upper teeth follow the skull. Never weight teeth to anything soft.
- Lip seal: with the jaw open, lips should be able to stay closed. One slider that pulls both lip lines to their middle, from
  the corners inwards.

## Eyes and lids

- Pivot at the centre of the eyeball, found from its geometry and not from the lids. Check: turning must not make the eye
  poke through the lid.
- A look-at target for both eyes, with a space switch (head or world), converging. Keep each eye's own offset.
- **Lids follow the look.** Looking down closes the upper lid by about half the angle; looking up lifts it a little. Without
  this the stare looks startled. It is the cheapest gain in the whole face.
- Lids travel over a ball: two shapes (half, closed) or a bone at the eye's centre. A single linear shape cuts through the eye.
- Eyes never glide. They jump in 1 to 3 frames and hold. The rig should not smooth them.

## Expression sets

The set most trackers and engines agree on is ARKit's 52 coefficients (`jawOpen`, `mouthSmileLeft`, `browInnerUp`, ...).
Build them when the character will be driven by capture or by an engine's face tools, with the exact names and in **neutral pose**.
They descend from the FACS action units: one muscle movement per shape, not one emotion per shape. "Happy" is not a shape, it is
cheek raiser plus lip corner puller, and mixing single movements gives a thousand expressions for free.

Speech without capture: 9 to 12 mouth shapes (rest/MBP, AI, E, O, U, FV, L, WQ, TH, consonants) go a long way, if the jaw is
animated separately and leads the sound by 1 to 2 frames.

### Rules for shapes

- Sculpt on one topology, symmetric, then split left and right with a soft mask that overlaps in the middle (sum exactly 1).
- Each shape must work alone at 0.5 as well as at 1. Straight-line travel is why lids and lip rolls need in-betweens.
- Two shapes that move the same region add up to a monster. Make a correction for the pair (`smile` with `jawOpen`), driven by
  the product of both.
- Nothing outside the shape's region may move. Delete deltas under a thousandth of the head's size.
- Freeze topology first. After the first shape every edit to the mesh costs all of them.

## Controls

Put handles on the face where the thing moves (lip corner, brow), with a panel for the rest. Limit them to 0..1 with soft
overshoot allowed. Save a neutral, a blink and three extreme expressions as poses and look at them from the side, not only from
the front: that is where faces fail.

## Exporting

Shapes become morph targets. Budget: each costs position and normal per moved vertex, so split the head from the body.
Drivers do not export: bake (`game-ready-characters` does).
