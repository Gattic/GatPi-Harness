# Locomotion

## The four poses of a walk

| Pose | At (share of a step) | Body | What to get right |
|---|---|---|---|
| **Contact** | 0 | middling height | Heel lands with toes up, back foot on its ball, arms at their widest, hips turned *with* the front leg, chest against them |
| **Down** | 0.15 to 0.25 | lowest | Front foot flat, knee gives. This is where weight is seen |
| **Passing** | 0.5 | rising | Standing leg nearly straight, other knee forward, foot just clears the floor, pelvis drops slightly on the *free* side and shifts over the standing foot |
| **Up** | 0.75 to 0.85 | highest | Pushing off the ball |

Total rise and fall: about 4 to 6 cm in a normal adult walk, more in a happy one, almost none in a sneak. `gait.py` lowers the
hips just enough that no planted leg over-reaches; if it reports more than about 0.08 leg lengths, the step is too long for the style.

Things that betray an amateur walk, in order of frequency:

1. Feet slide, or stick and then snap.
2. The body goes up and down with a plain sine, in step with the feet instead of after them.
3. Hips and shoulders turn together. They turn against each other.
4. Arms swing from the elbows like pendulums. The shoulder leads, the elbow follows by 2 to 3 frames, the hand by 4.
5. Feet run on two rails a shoulder apart. In a walk they land near the middle line, in a run almost on it.
6. Knees point forward like headlights. Let them follow the foot, and turn the foot out 5 to 10 degrees.
7. The head bobs with the body. It is stabilised: counter most of the turn and part of the drop.

## Runs

- Run is defined by flight, not by speed: contact, **down** (lowest at mid-stance), push, flight.
- Lean comes from the ankles. A run leaning from the waist is falling over.
- Elbows at 80 to 100 degrees; hands travel from hip to chest height and do not cross the middle.
- Heel comes up behind (knee 90 to 125 degrees) before the leg swings through. A straight swinging leg is a goose step.
- Bounce is limited by step time: a step of 8 frames with 2.5 in the air allows only about 1.5 cm of free rise; the rest is
  the give of the standing leg. The probe reports the gravity you imply.
- Sprint: more lean, higher knees, contact on the ball, hardly any bounce.

## Character in a gait

Change one or two of these far, not all a little:

| To say | Change |
|---|---|
| Proud | Chest up and forward, slower cycle, longer hold at passing, straight knees, toes out |
| Tired | Head and chest down, arms hang and drag 3 to 5 frames behind, short steps, feet barely clear, longer time with both feet down |
| Heavy | Wide stance, big sideways shift, long down, slow start of each step, little arm swing |
| Sneaking | Bent knees, no bounce, feet placed toe first with a pause before weight goes on, head still and scanning |
| Happy | Up on the toes, more bounce, quicker cycle, head tilting |
| Drunk | Path wanders, steps cross, body leads and feet catch up late, uneven rhythm |
| Old | Small steps, feet flat, head forward, no hip turn, arms bent |
| Injured | Uneven ground time, body tips over the good leg, bad foot never pushes off |
| Child | Quick steps, large head with its own bob, arms out for balance |

With `gait.py`: `--set '{"step":..., "lean":..., "sway":..., "bob":..., "chest_turn":...}' --table walk.json`, then edit the table: offset one arm,
change one hand, tilt the head. Asymmetry is most of what makes it somebody.

## In place or travelling?

- **In place**, with the speed written down: cycles for games and for `--travel`. The character must be moved at exactly
  that speed. `gait.py` prints it, `root_motion.py` (motion-retargeting) measures it from any clip.
- **Travelling** on the root: anything that starts, stops, turns or attacks.

## Starts, stops, turns

- **Start:** body falls forward first, weight shifts to one foot, then the other leg swings. 1 to 2 shorter steps before full stride.
- **Stop:** last step longer and in front of the body, the mass runs up over it, then settles back. Arms and head arrive late.
- **Turn on the spot:** eyes, head, then chest. The feet follow with a step or a pivot on the ball, never by spinning on a flat sole.
- **Turn while moving:** lean into the curve (about 5 degrees at a walk, 15 to 25 at a run), outer steps longer. Look where you go.
- **180 degrees:** plant, drop low, push off the outer foot. The lowest point is in the middle of the turn.

## Stairs, slopes, ladders

- Up stairs: lean forward, whole foot down, the *upper* leg lifts the body; the lower one hardly pushes. Down: body upright, toe first, knee
  gives.
- Uphill shorter steps and lean, downhill bent knees and braking.
- Ladder: opposite hand and foot together or one limb at a time, body close, hips swaying to the side of the supporting foot.
- On uneven ground: cycles on a flat floor plus foot IK in the engine. Leave the pelvis free to sink.

## Making a cycle loop

- The last frame repeats the first, and the game plays one frame less, or the player wraps from last to first. Both conventions
  exist. A clip cut one frame short plays with a tiny hitch in players that jump from the last key to the first (three.js and
  other glTF viewers do). The probe says which kind you have.
- Not only poses but speeds must match across the seam. Offset keys from both sides (`lag`) must wrap around, which `animate.py`
  does with `"loop": true`.
- Longer is better: a loop of 2 to 4 steps with small differences hides the machine.
