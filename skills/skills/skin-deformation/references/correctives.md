# Correctives

## How one works

A corrective is a shape key in the **rest pose** that is switched on by the joint's angle. Skinning runs afterwards, so what
you want to see in the posed limb has to be carried back through the skinning first. Per vertex, with the blended bone matrix
`M = sum(w_i * B_i)`:

`offset_in_rest = M^-1 * (wanted_posed - linear_posed)`

Skip the inverse and the correction points in the wrong direction as soon as the limb bends: the classic failure of shapes that
were sculpted on a pose and pasted into rest. Where `M` is nearly singular (at the middle of a 180 degree twist) there is no
answer: that is what twist joints are for.

`bake_corrective.py` does this at several angles and cross-fades between them, because the loss follows a cosine and one
shape scaled linearly is right at one angle only.

## Reading the angle

- Turn about the **hinge**, not a raw Euler channel: the bone's own axes seldom lie on the hinge.
- The script reads the swing with a `Swing + Twist` variable. That variable returns twice the arcsine of each quaternion
  component. For a turn about a slanted axis the two channels may not simply be added; the sines are combined first.
- Drive from the *deform* bone in local space including constraints, so that IK triggers it as well as FK.

## Targets

| Target | Gives | Costs |
|---|---|---|
| `dual` | The volume of dual-quaternion skinning in any engine | A slight balloon on the outside; hence 0.85 strength |
| `smooth` | Soft, even folds | Takes a little more volume |
| `object:NAME` | Exactly what you sculpted | Your time. Worth it for elbows, shoulders, knees seen close |

### Sculpting one

1. `rom_test.py char.blend --save rom.blend`, go to the frame of the pose.
2. Duplicate the mesh as posed (apply the armature modifier on the copy; the vertex order must stay). Sculpt with broad brushes.
   Restore the bone's point, flatten where flesh meets flesh, keep the crease.
3. Move vertices only. Adding or merging a single one makes the shape worthless.
4. `bake_corrective.py char.blend out.blend --joints elbow.L --angles 120 --target object:MySculpt`
5. Look at 60 and 90 degrees too. If they look overdone, sculpt a second shape at 70.

## Two joints at once

Shoulder and hip move in two directions. Shapes for "down" and "forward" added together at the diagonal overshoot.

- First try: shapes for the main directions, each falling off as the arm leaves its direction (`cos` of the angle between them).
- Better: pose-space interpolation with 5 to 9 sample poses per shoulder, each with a weight that is 1 at its own pose and 0 at
  the others. Unreal has a pose driver node for it; in Blender it means a driver per shape.
- Clavicle and arm both matter. Test the shape with the clavicle moved, or it will double up.

## Alternatives, and when they win

| Instead of a shape | Wins when |
|---|---|
| Helper joint (half-rotation bone at the elbow, pushed out by the bend) | Many characters share one skeleton; memory is short; the fix is a simple push |
| Preserve Volume in Blender | The character never leaves Blender. Still has the balloon |
| Corrective Smooth modifier | Renders only |
| Muscle or tissue simulation | Close-ups, films, and there is time |
| Wrinkle maps driven by the angle | The volume is fine, only the crease lacks detail |

A half-rotation joint takes half of the elbow's bend and holds the middle ring of the crease: thickness goes from
`cos(a/2)` to about `cos(a/4)`, 71 % to 92 % at 90 degrees. One joint, no shapes, works everywhere.

## Export

- glTF and FBX carry the shapes as morph targets. They do **not** carry the drivers: either bake the values per frame
  (`game-ready-characters` does it) or recreate the logic in the engine (Unreal pose driver or anim curves, Unity script).
- A shape costs a position and a normal delta per moved vertex. Clean out deltas that are effectively zero.
- Modifiers that change the vertex count make shapes unexportable. Apply them before making shapes.
- Real-time viewers often limit how many morph targets are active at once. The cross-fade uses at most two per joint.
