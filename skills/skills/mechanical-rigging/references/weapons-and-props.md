# Weapons, turrets, props that fold

This is about how things move on screen and in games. Build what the design shows; for real devices take proportions and travel from photographs, not from memory.

## Parts of a hand-held weapon

| Part | Joint | Travel | Notes |
|---|---|---|---|
| Trigger | hinge | 10 to 20 deg | moves 1 to 2 frames before anything else |
| Slide, bolt carrier, charging handle | slider | as long as a cartridge and a bit | back in 1 frame, forward in 1 to 2; stays back on the last shot |
| Magazine | slider, then free | its length | in the game: a bone of its own that can be hidden or handed to the other hand |
| Hammer, selector, safety | hinge | 60 / 90 / 30 deg | |
| Cylinder, break-open barrel | turn / hinge | 60 deg per shot / 45 deg | |
| Bow, crossbow string | two ends fixed, middle a slider | | limbs as two short bone chains that bend as the string moves |

- One root bone in the grip, where the hand holds it, pointing the way the hand's socket points. A second point for the other hand, a third at the muzzle, a fourth where cases fly out: `fixed` parts without geometry (empties are enough) that come out as bones.
- The recoil belongs to the *character*: weapon first, then wrists, shoulders, head, one frame apart, back in 6 to 10 frames. The weapon's own clip has only its moving parts.
- Reload: animate weapon and character in one scene at the same length, exported as two clips that start on the same frame. Magazine: give it a bone in the weapon *and* let the left hand hold it. A constraint with keyed influence, baked, avoids the jump.

## Turrets and gun mounts

Yaw on the hull (turn, no limit or ±170), pitch on the yaw part (hinge, -8 to 20 for tanks, -5 to 85 for anti-air), barrel as a slider for the recoil (back in 1 to 2 frames, forward over 15 to 25).
Turrets have a top speed (tank about 40 deg a second): aim with the pitch and yaw together, arrive, correct by a degree, stop.

## Folding, unfolding, transforming

1. Model or pose the **two end states** first. If a part does not fit in one of them, no animation will save it.
2. Go through the way between as an engineer: who has to move before whom? Write the order down. Locks open first, then the largest masses, then details.
3. One joint per part, as always. Parts that seem to need a free path are usually a slider and a hinge in a row.
4. Test with `test_mechanism.py --action NAME`: clashes along the clip. A few intersections inside are fine if nobody sees them.
5. Hide the impossible: turn the camera, let a big plate pass in front, scale a part to nothing *inside* another one. (Scale does not export well: hide with visibility, or move it inside.)
6. Rhythm: groups of three to five parts at a time, overlaps of 3 to 6 frames, one accent per second, a hard stop at the end with everything arriving within two frames and a shake.

## Hands on objects

- Decide who leads. The object leads when it is heavier than the hand or fixed (door, wheel, ladder). The hand leads when it is light (cup, phone).
- Object leads: IK target of the hand parented to the object, keyed influence 0 to 1 over 3 to 5 frames before the touch.
- Hand leads: object parented to a socket on the hand from the frame of the touch. The object must not jump: match its place on that frame first.
- Changing hands: one frame on which both hold it, exactly.
- Fingers close *after* the palm arrives, open before it leaves.
- Weight: the object is late by a frame at the start; the body leans before the lift. `character-animation` has the timing.
