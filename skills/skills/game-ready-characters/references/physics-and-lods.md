# Levels of detail, hit boxes, ragdolls

## When to switch levels

`make_lods.py` prints for every level: *use when smaller than N pixels* (height of the character on a 1080 line screen, `--screen` for others). At that size the difference to the full mesh is under one pixel. Engines want a share of the screen height: N / 1080. So 416 pixels are 0.39, 87 are 0.08.

- Switch *one step earlier* for crowds, one later for the hero. Fade over a few frames, or keep a gap of 10 % between switching down and up, so that it does not flicker.
- Two levels closer than a factor of 1.7 in triangles are not worth the memory.
- Below about 40 pixels: a picture of the character (impostor) or 300 triangles without fingers.
- Every level uses the *same skeleton*; the engine can stop computing fingers and face bones for the lower ones (Unreal: LOD settings of the skeleton; Unity: optimised bones per level; others by hand).
- Shape keys only on the first level or two.
- Look at the silhouette of the lower levels in motion: elbows, knees, the line of the neck.

glTF has no standard for levels that every viewer reads: the script writes one file per level. Unreal takes them one after another in the skeletal mesh editor; Unity wants the names `Body_LOD0`, `Body_LOD1` in one file, with a LOD Group.

## The JSON of make_colliders.py

One entry per shape: the joint it hangs on, type, place and turn in the *rest space of that joint*, sizes, and for ragdolls mass, joint type and limits in degrees. Long axis of capsules: local Y. `half` is half the length of the straight part, without the round ends.

| Engine | What to do with it |
|---|---|
| Unreal | A Physics Asset per skeleton: sphyls and boxes per bone. Import by a small editor script, or type the numbers in: 15 shapes. Metres × 100; capsule length there is the straight part |
| Unity | Child objects or components on the bones: CapsuleCollider (axis Y, height *with* the round ends = 2 × (half + r)), CharacterJoint or ConfigurableJoint with twist and swing limits |
| Godot | PhysicalBone3D per joint with a shape; 6DOF or cone-twist joints; capsule height with the round ends |
| three.js with Rapier, cannon, Jolt | Bodies made from JSON at the joints' world matrices; spherical or revolute joints; capsules by half height and radius |

Axis conventions change on the way into the engine together with the skeleton. Test with one shape on the left forearm: if it lies along the arm there, all are right.

## Hit boxes

- Fewer than one thinks: head, chest, belly, pelvis, upper and lower limbs: 12 to 14. Hands and feet only if they count.
- A little *inside* the skin for shots at the player's own character, a little outside for shots at enemies: this feels fair in both directions.
- Hats, hair and backpacks are not hit.
- Test on the most twisted clip, not at rest.

## Ragdolls

- 12 to 16 bodies. No fingers, no toes, clavicles and neck merged into the neighbours.
- **Neighbours do not overlap at rest.** Overlap is why ragdolls tremble or explode. The script trims them only on the side where they touch.
- Neighbouring masses not more than 1 to 10 apart; hands may be made heavier than they are.
- Limits come from the clips in the file. With only an idle in it they are far too narrow: put the largest movements in, or set them by hand. Elbows and knees: hinges, and 0 is straight.
- Damping: a little on turns (0.1 to 0.5), or it dances. Friction in the joints makes a body look dead instead of drunk.
- Start from the *last animated pose and speed*, push the part that was hit, and let the animation fade over 0.1 to 0.2 s.
- Falls look best half animated: play a clip for the first 0.3 s.

## Convex pieces for props

`--ucx MESH --pieces N` cuts along flat planes until each piece is nearly convex, and names them `UCX_MESH_01` for Unreal's import. 1 piece for a crate, 4 to 8 for a car, a table needs 5. Collision that is walked on should be simple boxes even if they do not fit.
