# Creatures

`animate.py` and `gait.py` need the humanoid rig. For creatures this file tells what to key on a rig made after `creatures.md` in
`character-rigging`; `review_sheet.py` shows them too, with their own bone names for `--arcs`.

## Four legs: who moves when

Phase of each foot in the cycle (when it lands). LH left hind, LF left fore, RH, RF.

| Gait | LH | LF | RH | RF | Sound | Remarks |
|---|---|---|---|---|---|---|
| Walk | 0 | 0.25 | 0.5 | 0.75 | 4 beats, even | Two or three feet down at all times. Head nods down with each front foot |
| Amble, pace | 0 | 0 to 0.1 | 0.5 | 0.5 to 0.6 | 2 to 4 | Same side together: camel, giraffe, bear, elephant (4 beats) |
| Trot | 0 | 0.5 | 0.5 | 0 | 2 beats | Diagonal pairs, back stays level. The easiest to get right |
| Canter | 0 | 0.33 | 0.33 | 0.67 | 3 beats, rest | One hind, diagonal pair, leading fore. Rocking |
| Gallop, horse | 0 | 0.45 | 0.1 | 0.6 | 4 quick beats, rest | Flight with legs **gathered** under the body |
| Gallop, cat and dog | 0 | 0.5 | 0.08 | 0.6 | | Second flight with legs **stretched**. Spine opens and closes like a spring |
| Bound | 0 | 0.5 | 0 | 0.5 | | Hinds together, then fores: rabbit, squirrel |

- The hind foot lands in or before the print of the front foot on the same side.
- Front legs *carry and brake* (about 60 % of the weight), hind legs *push*. Shoulders sink between the blades on landing.
- Shoulder blades slide visibly. If they do not, the legs look nailed on.
- Fast gaits: spine first, legs second. Block the two extremes of the spine and hang the legs on them.
- The head of a predator is held still in space; that of a horse nods.
- Turning: head and neck, shoulders, hips, tail, one after the other, like a train in a curve.

## Wings

- Downstroke: wing wide and slightly forward, strong, 40 to 45 % of the time. Upstroke: folded at elbow and wrist, wrist leads, tips
  trail.
- The body answers: up on the downstroke, down on the upstroke. Head stays level.
- Tips lag 2 to 4 frames and bend against the movement: up on the way down.
- Beats per second fall with size: sparrow 15 to 20 (a blur or 2 poses), pigeon 5 to 8, crow 3 to 4, eagle 2 to 3, dragon 0.5 to 1, with glides
  between.
- Taking off costs three to five deep strokes and a jump. Landing: body upright, wings braking, feet forward.

## Tails and tentacles

- Key the root, delay the rest: 2 to 3 frames per joint, growing amplitude towards the tip, last joint most relaxed.
- In motion a tail is a counterweight: it goes against the turn of the hips.
- As a mood: high and stiff, tucked, tip flicking.
- Tentacles reach by *unrolling* from the base outwards, not by stretching. Suction points stay put.

## Snakes, fish, whales

- Snake: the track on the ground stands still and the body flows through it. Animate a path, not a wave of joints.
- Fish: a wave travels from head to tail, amplitude 5 % at the head, up to 20 % of body length at the tail. Turning begins with the head
  bending to the inside, then a single strong stroke.
- Whales: the same, up and down, slowly.

## Spiders, insects

- Six legs: two tripods in turn. Eight: two groups of four (L1 R2 L3 R4 / R1 L2 R3 L4), neighbours never together.
- Bursts and stops. Bodies hardly bob. Feet move fast (2 to 4 frames), stand long.
- A slight delay within each group (1 to 2 frames) makes it alive; perfect groups look mechanical.
- Fear comes from *stillness and then speed*, not from more leg movement.

## Size

Time grows with the square root of the length. A step cycle of 24 frames for a man becomes 48 for a creature four times as tall and 12 for one a
quarter as tall. Add for the large ones: secondary motion of flesh 2 to 4 frames after contact, dust, a camera low.
