# Creatures

`build_control_rig.py` is for two arms, two legs, a head. Everything else is built from the mechanisms in `controls.md`; this
file says which, and where animals differ from what people expect. `rig_audit.py` still runs on creatures and skips the limb
checks.

## Read the animal as a human first

The bones are the same, the proportions are not. Most rigging mistakes on animals are misread joints:

| On a dog or horse, what looks like | Is really | So it bends |
|---|---|---|
| A backwards knee on the hind leg | The ankle (hock) | Like your heel lifted off the floor |
| The knee | High up, at the flank, half hidden | Forward, as yours does |
| The front "knee" | The wrist | Backward only when lifting the paw |
| The shoulder | A blade that slides on the ribs, with **no collarbone** | The whole front leg can shift up, down, forward |
| The foot | Toes (paw) or one toenail (hoof) | |

Cats and dogs stand on their toes, horses on one toenail, bears and people on the whole foot. Decide which, because it decides
how many segments the leg has and where the contact is.

## Four legs

Hind leg: `pelvis > thigh > shin > metatarsal > toes`. Front leg: `chest > scapula > upper arm > forearm > metacarpal > toes`.

- **Three-segment legs need more than two-bone IK.** Solve hip to hock with two bones and give the metatarsal its own
  control at the ankle (`foot > hock lift`). In real animals thigh and metatarsal stay nearly parallel, so drive the hock
  from leg compression as a default and let the animator add to it. A single 3-bone IK chain without that coupling folds at random.
- **The scapula does the work.** Give it rotation and a few percent of slide, and drive a third of it from the front paw's
  position. Without that the front of the animal looks nailed on.
- **Spine:** mass is carried between shoulders and hips. Two main controls, one over each pair of legs, with the spine
  interpolating; one centre control above both. A cat needs the arch in the middle, a horse barely bends there at all.
- **Neck and head:** long neck as FK with a "look here" IK option; head with `head_free`.
- Paws: pivots at the claw tips and the pad; toes splay under load.

Layouts that shipped CC0 creatures use (Mesh2Motion's fox and horse): 4 to 5 spine joints, scapula, four joints per front leg,
four per hind leg plus toes, 4 tail joints. A good budget when there is no other.

## Wings

- Same arm: `shoulder > upper arm > forearm > hand > finger`, folding like a letter Z. All joints fold in one plane when
  closed. Check that the rest pose can actually reach the folded one before skinning.
- Feathers: 3 to 6 fan bones, each rotated between forearm and hand by weight, not one per feather. Primary feathers from the
  hand, secondaries from the forearm.
- Bat and dragon membranes: long fingers carry the skin; the trailing edge needs its own bones or shapes, because linear
  skinning pulls it into straight lines. Rest pose half open.
- The downstroke is driven by the chest: give the wing root the same scapula slide.

## Tails, tentacles, snakes, hair

- Tail: FK chain, plus a "sway" master shared along the chain. Rotation orders with the lateral bend outermost. Follow-through
  is animated or simulated later and baked: do not build it into the rig.
- Tentacle: spline IK along 4 to 6 controls when the tip must hold something; FK when it waves. Twist needs a control at both ends.
- Snake: root at the middle, not the head, and the body on a spline. Slithering is one wave travelling back along the body
  while the ground contact stands still. Rigs that push a wave along FK joints always slide.
- Roll stays constant along all chains.

## Insects, spiders, crabs

- A leg folds in a vertical plane that contains the hip: `coxa` turns it (yaw), the rest are hinges. Three segments with IK,
  pole straight above the knee.
- Number and group the legs by gait from the start: tripod (1L 3L 2R / 1R 3R 2L) for six, alternating fours for eight.
- The body hangs *between* the knees. Rest pose with the knees above the back, or it reads as a table.

## Fish, whales

- Fish bend sideways, whales and dolphins up and down. The front third barely moves; the amplitude grows towards the tail.
- One wave control along the spine with a falloff, fins as short FK chains.

## Props and machines

- Rigid parts: one bone each, weight 1. Never smooth.
- Cloth-like straps: 2 to 3 bones in a chain, last one free to hang.
- Pistons: two bones aiming at each other (`Damped Track` both ways).
- Wheels: rotation from distance travelled needs history; bake it, or drive it along one axis only and say so.
- Doors, lids, triggers: put the pivot where the hinge is, lock everything else, limit the angle.

## Testing a creature

There is no ready-made test. Check by hand what the humanoid test checks: rest pose unchanged at zero, feet planted while the
body control moves, IK over many random targets with no flips, no scale on deform bones, left mirrored from right. Then pose the
animal in three ways it is known for: a cat stretching, a horse grazing, a bird folded. If the rig cannot reach those, the
joints are wrong, not the controls.
