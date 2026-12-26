# Joints, axes and rest pose

A joint in the wrong place cannot be weighted right. Before painting anything, ask of each joint: *if I turn here, does the
skin on both sides of the fold travel plausibly?* That is the whole test. Landmarks are how to pass it the first time.

## Where each joint goes

Side view decides depth, front view decides width. Place in both, then mirror.

| Joint | Place it | The usual mistake |
|---|---|---|
| Pelvis | Middle of the pelvis at the height where the body bends sideways, a little above the hip joints | At the crotch: the character then swings from between its legs |
| Hip (thigh head) | Under the front of the hip bone, about a hand's width out, at the height of the greater trochanter, **well above** the crotch line | At the crotch line, or too far out: lifting the knee folds the belly instead of the groin |
| Knee | Front third of the leg, at the middle of the kneecap | Centre of the flesh: the knee thins when it bends |
| Ankle | At the ankle bones, slightly behind the middle of the leg | At the floor, or at the back of the heel |
| Ball | Where the shoe creases, low, near the sole | At the toe tips |
| Spine | Slightly behind the middle of the torso. Lowest joint at the waist, highest between the shoulder blades | Along the front, or evenly through the middle: bending forward then stretches the back too much |
| Neck | Base at the bump at the top of the back, tilted forward and up | Straight up through the middle |
| Head | Where the skull sits on the spine: level with the ear lobe, below and behind the centre of the head | Middle of the head: nodding becomes orbiting |
| Clavicle | Near the pit of the throat, just off centre, running out and slightly back to the shoulder | Starting halfway to the shoulder: no shrug possible |
| Shoulder | Middle of the ball of the shoulder: upper third of the shoulder's thickness, not the armpit | Too low or too far in: a raised arm pulls the chest along |
| Elbow | Back third of the arm, in line with the point of the elbow | Centre of the flesh |
| Wrist | In the crease, not in the forearm | Too high: the hand bends like a flipper |
| Fingers | On the back half of each finger, at the crease; first joint at the **knuckle**, a third of the way back into the hand | First joint at the web between the fingers |
| Thumb | First joint deep at the wrist's thumb side, axes turned some 45 degrees to the other fingers | Treated as a fifth finger |

`rig_audit.py` shoots rays sideways from every hinge to see how centred it is across the limb. For a limb it can only measure
the sideways part: the depth bias in this table is yours to check in side view.

**Proportions as a cross-check** (adult; cartoon proportions differ, but the *order* should not): hip joint at about half the
body height, knee at about a quarter, wrist level with the hip joint when the arm hangs, elbow at the waist.

## The rest bend

A limb that is perfectly straight at rest has no fold direction, and a solver will pick one. Give knees and elbows 2 to 10
degrees, **in the plane they fold in**:

- Knee: over the toes. Look from above: hip, knee, ankle and ball should lie on one line.
- Elbow: with the palm down, the point of the elbow looks backwards; with the palm forward, down. The plane belongs to the
  upper arm, and the hand may turn within it.

Small bends amplify errors. At 5 degrees of rest bend the knee stands off its line by about two percent of the leg, some 2 cm
on an adult, so one centimetre sideways turns the whole fold by 30 degrees. `fix_joints.py` measures and removes exactly this.

## Axes

Blender bones point along **+Y**. The roll decides where X and Z go, and roll is what makes a rig pleasant or miserable.

One convention for the whole body pays for itself every day: **+X folds the joint like a contracting muscle.** Elbows, knees
and fingers curl, the spine bends forward, all on positive X. An animator then poses without looking, a fist is one number
for five fingers, and mirrored sides behave alike. (Godot's humanoid profile asks for the same thing.)

- Do not re-roll a deform skeleton that already has animation or a contract with an engine. Put the good axes on the
  *controls*, and let a hidden child carry the deform bone's own orientation. The builder does this everywhere.
- For chains (spine, tail, fingers) keep the same roll along the whole chain, or a bend turns into a corkscrew.
- To check: turn on axis display, select one bone type at a time, and compare left with right in front view.

### Rotation order

Euler angles lock when the *middle* axis reaches 90 degrees. The order names which axis is applied first, and the middle letter
is the one that must stay small. Choose it per control by asking which axis rarely turns far.

| Control | Order | Because |
|---|---|---|
| Root, torso, foot | `XYZ` in body axes, turning (Z) outermost | A character may spin right round without its lean and tilt axes moving |
| Upper arm, thigh | `YZX` | Roll along the bone stays separate from lifting and swinging |
| Forearm, shin, fingers | hinge: one free axis, others locked | Nothing to lock |
| Head, neck | `YXZ` or `YZX` | Turning the head stays clean while it nods |

Quaternions never lock and are right for baked motion and engines. For hand animation they are a poor choice: four curves
none of which means anything. Convert at the end, not at the start.

## Names

- Side at the end, `.L` / `.R`: Blender mirrors poses and weights by it. `Left`/`_l` also work, prefixes mostly do too.
- Never rely on `.001`: give the bone a real name. Blender adds these numbers by itself and changes them.
- `.` and `:` are turned into other characters by several exporters. Two bones that differ only there collide. The audit checks.
- Prefix by purpose (`CTL-` touch me, `MCH-` do not, `DEF-` deforms), so that "deform only" can always be selected.
- A prop socket is a real bone, named for what it holds: `weapon.R`, `backpack`.

## Rest pose

Pick one and never change it after skinning. Changing it later means re-binding, re-fitting correctives and re-retargeting.

| Pose | Good for | Cost |
|---|---|---|
| A-pose, arms 30-45 degrees down, palms in or down, fingers slightly curled, feet a hip width apart | Deformation, realistic characters | Retargeters must align it to a T |
| T-pose | Unity humanoid, motion capture, simplest maths | Shoulders and armpits are modelled at the edge of their range |
| Action pose | Nothing | Everything |

A slight curl in the fingers and a slight bend in the elbows help every later step: they tell solvers, retargeters and
painters where things fold.
