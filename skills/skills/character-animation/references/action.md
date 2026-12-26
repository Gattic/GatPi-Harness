# Action, contact and props

## Anatomy of a strike

| Phase | Frames at 24 | Job |
|---|---|---|
| Ready | hold | Weight between the feet, knees bent, eyes on the target |
| Load | 4 to 12 | Weight goes to the back foot, hips turn *away*, hand hardly moves back in a trained fighter |
| Drive | 1 to 3 | Back heel lifts, hips turn, **then** chest, shoulder, elbow |
| Contact | 0 | Arm not quite straight (5 to 15 degrees), wrist in line, whole body behind the hand |
| Through | 1 to 3 | The aim is behind the surface. Body goes on, hand is stopped or passes |
| Recovery | 6 to 14 | Hand comes back faster than the body, guard first |

- `assets/cross_punch.json` is this table as keys: hips arrive at frame 6, chest at 7, arm at 8.
- Hold the contact pose 2 to 3 frames, or add a tiny stop of *both* bodies (hit stop, 2 to 5 frames). It reads as mass.
- Weapons: the tip lags behind the hand and overtakes it at contact. The plane of the cut goes through the target. Hands
  travel little, the wrist gives the speed.
- Kicks: support heel turns towards the target, body leans away, knee arrives before the foot.
- Games: the active frames must match the picture. The player's input needs a visible answer within 2 to 4 frames, so shorten
  the load and lengthen the recovery, not the other way round.

## Throwing

Step, hips, chest, shoulder, elbow, wrist, fingers, with peaks about 3 frames apart. The object leaves the hand when the hand is
fastest and moves in the *flight direction*: usually in front of the face, before the arm is straight. After that the object
flies its own parabola with the speed the hand had. Compute it, never key it by eye.

## Being hit

1. The part that is hit moves **first**, in the direction of the force, 1 to 2 frames, almost without ease.
2. The rest follows outwards: chest hit, then head and arms stay behind for 2 to 3 frames and whip forward.
3. Feet react last: a step to catch the balance, or they lose it.
4. Then the *person* reacts: hand to the spot, look at the other one. Without 4 it is a ragdoll.

Strength is told by how far the pelvis travels, not by how wild the arms are.

## Falling and getting up

- Falling: balance leaves the feet, *knees give first*, hands try to catch. From standing height to floor 10 to 14 frames. Bounce
  once, small, hips before head.
- Getting up: roll to the side, elbow, hand, knee, foot, push. Nobody rises straight from the back in one move. Hands push off the
  thigh when tired.

## Lifting, pushing, pulling

- **Lift:** get close, go down with the knees, grip, take the slack out (2 to 20 frames of visible strain where nothing moves), then hips
  drive. While carrying, the body leans away from the load until both together are above the feet.
- **Push:** arms and spine in one line with the back leg. The direction of the force goes through the contact: if the character stood
  on ice, which way would it slide? That shows whether the pose works.
- **Pull:** weight behind the heels, arms long.

## Contacts that hold

The hand on a table, the grip on a ladder, a foot on a skateboard. Contact is a small sequence, not an on/off switch:

`approach > touch > carry > release > leave`

- **The anchor lives in the thing that is touched.** Hand on a door: store the hand's place relative to the door, not to the
  world or the body. When the door moves, the hand follows by definition. In a rig: space switch to the door's bone on the touch frame.
- Shape the hand *before* touching: open wider than the object 3 to 5 frames before, close around it on touch.
- While carried, the body adapts to the hand, not the hand to the body: IK for the arm, elbow placed by the pole.
- Release: fingers first, then the hand leaves along the surface normal.
- Lock the ball of the foot or the *palm*, not the ankle or the wrist. With the wrist locked the palm slides when it turns.
- Check between frames too. Curves that agree on every key can drift by centimetres between them; sample at halves.
- Baking to a different skeleton or rate always breaks contacts slightly. Re-solve them after.

## Props and weapons

- One owner at a time. The prop follows the hand, or the hand follows the prop. See `controls.md` in `character-rigging` for the rig.
- A two-handed weapon is led by one hand; the other is IK on the grip.
- The prop has weight of its own: it starts late and pulls the hand at the end.
- Catching: the hand moves *with* the object for 2 to 4 frames, slowing it down. A hand that waits still for a ball looks
  like a wall.

## Ropes, belts, chains, hair, cloth

Leave to simulation if there is one. By hand: links keep their distance (measure it), the wave runs from the driven end to the
free one, each link 1 to 2 frames later, the free end is fastest, and everything settles from the top down. Never let it pass
through the body for the sake of the curve.
