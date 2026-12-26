# Building the mechanisms

How each part of a control rig works, so that you can extend, repair or build one by hand. Contents: layers, IK/FK, poles, the
foot, spine, head, hands, spaces, props, drivers, order of evaluation, shapes.

## Three layers, never mixed

1. **Deform**: one clean hierarchy, no constraints between its own bones except "follow my target". This is what exports.
2. **Mechanism**: hidden bones that solve. IK chains, blends, pivots.
3. **Controls**: the only thing keyed.

A deform bone follows its target through `Copy Location` plus `Copy Rotation` in world space. Not `Copy Transforms`: that
copies scale, and the first squash on a control shears every child in a game engine. Not parenting either, or the hierarchy
that exports is the hierarchy of your controls.

Give every deform bone a **target bone**: a hidden child of the control with exactly the deform bone's rest matrix. The control
can then have sensible axes and position while the deform bone keeps its own roll. Rest offsets are gone by construction,
with nothing to calibrate.

## IK and FK

Three chains: FK controls, IK solver chain, and a blend chain that copies the IK chain with an influence of `ik` over FK. The
deform bones follow the blend chain. All three must share the same rest axes; otherwise the switch turns each bone the long
way round halfway through, and snapping can never be exact.

- The solver sits on the lower bone, chain length 2, `use_stretch` off, tail reaching the wrist or ankle.
- Lock the solver's hinge: `lock_ik_y`, `lock_ik_z` on the lower bone. A knee has one axis; if the solver uses another, that
  becomes the snapping error.
- **Switching while animating**: keep the old mode to frame *f-1*, snap on *f*, key both chains on *f*. Test between frames
  too: motion blur samples there.
- Snapping: write matrices top down with an update after each level. For IK: end control first, then pole, then settings.

## Poles

The pole decides which way the joint points, and the solver needs an angle offset that depends on the bone's roll. Computing
it: build the solved chain once with angle 0, measure the signed angle about the root-to-end axis between where the joint is
and where it should be, use that. Check with the rest pose, which must not move at all.

- Place the pole in the bend plane, half a limb length or more from the joint. Nearer makes it twitchy.
- **Make it follow.** A fixed pole must be keyed constantly. Parent its space to a helper that sits at the limb's root and aims
  at the end control with a damped track (no up vector, so it cannot flip). The pole then swings along with the limb and you
  touch it only to correct, for instance to let the knee follow a foot that turns out.
- A joint aimed exactly at the pole, or a pole crossing the limb axis, is where flips live. Test 200 random targets, not three.

## The foot

A foot does not rotate about the ankle. It rolls: heel strike on the heel, stance flat, heel off about the ball, toe off about
the tip. So a chain of pivots, outside in:

`foot control > heel > tip > left edge > right edge > spin on the ball > ball > ankle target`

- One roll control drives them with clamped expressions: back is heel, forward is ball up to a break angle (about 40
  degrees), then the tip takes over while the ball straightens.
- Measure the pivots on the sole's vertices. Guessed ones slide or dive. This is the single most visible quality difference
  between amateur and good foot rigs, and the test judges it against the mesh.
- Toe wiggle is a separate control: the toes must stay flat while the heel peels.
- Banking: two edge pivots with `max(0, bank)` and `max(0, -bank)`.

## Spine

Ribbon and spline setups look elegant and are hard to pose exactly. For most characters: one torso control at the waist (the
mass), a pelvis control pivoting at the same place, FK joints up the spine, and a chest control whose rotation is *shared*
over the joints. The animator turns the chest and the spine follows; single joints correct.

- Pelvis and torso should pivot at the **waist** (navel height), not at the hip joints. Rotating the pelvis then swings the
  hips and leaves the head alone, as in life.
- Three joints shared evenly look like a tube. Two thirds of a real forward bend happens at the hips and lower back: give the
  lower joint more, or bend from the torso control.

## Head and neck

Give the head a choice: follow the chest, or keep its orientation in the world. In most shots people hold their gaze level while
the body moves, so `head_free` on saves counter-animation. The same for FK arms (`arm_free`) when the torso twists beneath them.

## Hands

- A curl control per finger that rotates every joint, more towards the tip, plus one for the whole hand. Single joints on top.
- Fingers fan out as they open and converge when they close: spread belongs to the first joint only.
- Thumb folds across the palm. Its own axis, its own curl.
- Do not bake a perfect fist. Offset the fingers slightly, little finger most closed, and it stops looking like a mitten.

## Spaces

"What does this control move with?" Hand IK: world, root, torso, chest, hip, head, prop. Each space is a hidden bone with the
control's rest matrix parented to that part; an `Armature` or a stack of `Copy Transforms` constraints picks one; an integer
property switches.

- Switching must not move the control: store its world matrix, change the property, write the matrix back, key all of it
  on the same frame with the old value held on the frame before.
- Blend between spaces only while the control is not in contact with anything.
- Offer few. Five well-chosen spaces are used, fifteen are not.

## Props and two hands

- The prop has its own control. Whichever drives, exactly one thing drives: either the hand holds the prop, or the prop holds the
  hand. Switching owner happens on the frame of contact, by space switch, never by parenting.
- Two-handed weapon: the prop follows the dominant hand, the other hand's IK takes the prop as its space. Reload: swap.
- Keep `grip` and `support` locators on the prop, so that hands snap to the same place in every shot.

## Drivers

Keep to simple expressions and they work everywhere, with no script permission. Read joint roll with `Swing + Twist`, never with
Euler Y. If a driver reads a bone that it also moves, that is a cycle: put a mechanism bone in between.

## Order of evaluation

Blender solves top down through the hierarchy and constraints from top to bottom in the stack. When something is late or
jitters, there is a cycle, and Blender only says so on the console. Force it: rebuild the relations (link and unlink an empty)
and read the output. `test_control_rig.py` does.

## Shapes and colours

Shapes show what a control does: circles round what turns, arrows for what moves, a cube for "holds a thing". Left blue, right
red, centre yellow. Size them to stand just outside the mesh in rest pose. A control hidden in the body is a control nobody
finds.
