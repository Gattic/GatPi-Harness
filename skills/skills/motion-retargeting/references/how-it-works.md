# How retargeting works

Read this to write one yourself (three.js, Unity, Godot, a pipeline tool), or to find the fault in an existing one.

Notation: `R(b,t)` world rotation of bone *b* at time *t* with scale divided out, `R0(b)` the same at rest. Subscripts *s* source, *t* target.

## 1. A frame both bodies share

Do not compare world axes: one file faces -Y with Z up, the next +Z with Y up. Build a frame from the body itself: *left* from the hip
joints (left minus right, made horizontal), *up*, and *back* as up x left. Call the matrix `C`. Check it against the feet: if the
toes point backwards in it, left and right are swapped.

## 2. The turn away from rest

`D(b,t) = Cs' * R_s(b,t) * R0_s(b)' * Cs`      (`'` = transpose)

That is what the bone *did*, as seen from the body, without any trace of roll, naming or parent. It is the reason to work in world space:
local rotations mean something only relative to that rig's parent and roll.

Take rotations from normalised matrices. Imported skeletons often sit under a 0.01 scale; without dividing it out, "rotation" matrices are
a hundred times too small and the results look random.

## 3. Rest pose alignment

If the source rests in a T and the target in an A, applying `D` directly keeps the A's 45 degrees for ever. So first turn the target's bone
to where the source's rest bone points, by a fixed `A(b)`:

`R_t(b,t) = Ct * D(b,t) * A(b) * Ct' * R0_t(b)`

How to get `A`:

- **Limbs, fingers:** smallest turn from the target's rest direction to the source's (joint to next joint). Go down the chain and carry the
  parent's `A` along, or each bone gets its own twist.
- **When the joint's facing is known on both** (knee over the toes; elbow, if clearly bent), align direction *and* facing with a full frame.
  A smallest turn leaves the twist open, and the elbow then folds over the side of its own skin.
- **Hand:** full frame, from knuckles and palm. Two directions fix it completely.
- **Pelvis, spine, neck, head, clavicle:** `A` = identity. Here a different rest direction is anatomy, not pose. Aligning a spine makes a
  hunched character stand straight.
- **Feet:** identity if both soles rest flat; otherwise only the difference in tilt. High heels stay high.

**Test:** retarget a skeleton onto itself. Everything must be identical: angles under 0.05 degrees, positions under a millimetre. Then the source at rest
onto another skeleton: limb directions must match exactly, unmapped bones must not have moved. If the test at rest shows an error, print
it as axis and angle: 90 degrees about X is an axis convention, 180 about Z a facing, 45 about the front axis a T against an A.

## 4. Chains of different length

Give each joint its position `u` from 0 (pelvis) to 1 (end), and interpolate `D` between the two source joints around it with slerp. The last
joints meet exactly. For the neck use the last spine joint as 0 and the head as 1. Take care of chains with a single bone: dividing by
*count minus one* is how NaN gets in.

## 5. Pelvis

- Scale by **leg length**, not height: stride belongs to legs.
- Measure at the middle of the *hip joints*, not at the pelvis bone. Rigs put that bone anywhere between crotch and navel.
- Vertical: height above the sole. Add the difference in ankle height, or short boots sink and tall soles float.
- Clips seldom stand at the height of their rest pose. Measure the floor from frames where the feet are flat.

## 6. Feet

Steps 2 to 5 give right angles and wrong places. Repair:

1. **Contacts** from the source: near the floor *and* not moving over it. For cycles on the spot the floor moves: find the velocity on which
   most samples at floor level agree, and measure against that.
2. **One spot per stance** on the target's own sole: the ball while it carries, the heel before, the toe tip at the end. The hand-over uses the
   foot's own shape, so nothing jumps.
3. **Let go at the ends.** The first and last two or three frames of a contact belong to arriving and leaving. Lock them and the knee snaps.
4. **Swing:** carry the correction from one stance into the next with an ease. Do not drop it to zero in between.
5. **Reach:** if the leg is too short, lower the pelvis, by the largest need in a window, smoothed. Never stretch.
6. **Solve the knee** with two bones, in the plane the leg already had. Compute that plane *before* moving the foot. For an almost straight leg
   the plane is noise: take it from the thigh bone's own facing. Reading it after the move makes the knee flip by 90 degrees or more.
7. **Toes** flat while the ball carries, never through the floor.

## 7. Time

Sample by absolute time from the original curves, never by advancing a player: that shifts everything by one step and adds up errors. Keep the
quaternion signs continuous. If the clip's rate differs from the target's, sample between frames and do not round.

## 8. Writing

- Key every mapped bone in every clip. Unkeyed ones keep the value of the clip that ran before.
- Location only on pelvis (and root). Bones keep the length of the *target*. Copying translations is how characters get the source's proportions.
- Bones without a source stay at rest locally: they ride along with their parent.
- Twist joints: a share of the hand's roll that grows along the forearm; the upper arm the other way round.

## Mirroring

Reflect in the body frame: `D -> M D M` with `M = diag(-1, 1, 1)`, and swap left and right. Hard-coded sign flips of quaternion components work only for the one
bone roll they were found on.

## Engines

| | Retargets by | Mind |
|---|---|---|
| Unity Humanoid | Muscle space, normalised by avatar | Needs a proper T-pose in the avatar setup. Drops translation except pelvis (optional for some joints), fingers optional. Foot IK is a separate switch |
| Unreal IK Retargeter | Chains, rest pose editor, IK goals | Make *retarget poses* match by hand once; then it does what this file describes |
| Godot 4 | Bone map onto a humanoid profile at import | Wants a T-pose, facing +Z, +Y along the bone. "Overwrite Axis" makes rests equal, "Fix Silhouette" helps with A-poses |
| three.js | `SkeletonUtils.retargetClip` copies orientations with optional offsets | No alignment of rest poses, no feet. Retarget before and load the finished clip |
