# Sets of clips

## Poses that join

- **One home pose** per state (idle, combat, crouch, armed). Every clip of that state starts and ends exactly there, or is made to be blended. Save it as a pose and paste it; do not match by eye.
- Locomotion starts on the same foot contact and has the same number of steps, so that speeds blend. Walk and run: left foot strikes at 0.
- Attacks can be left early. Mark the frame from which the player may move again; the rest is for the eye.
- In-betweens (start, stop, turn) are the last to be made and the first to be missed. A run that starts by a 0.1 s blend is good enough for many games; test it before animating six starts.

## Which clips can be made from others

| From | Make | With |
|---|---|---|
| Walk | Injured, tired, sneaking, proud | `gait.py` presets (character-animation), or `stylise.py` (animation-styles) |
| Walk forward | Strafes, backwards | Not by turning the root: new contacts. `gait.py` (character-animation) |
| Right-handed attack | Left-handed | Mirror; the weapon's hand changes, check |
| Swing 1 | Swing 2 | Start where 1 ends, mirrored torso |
| Idle | Breath for all others | Additive layer in the engine |
| Any clip of another character | Yours | `retarget.py` (motion-retargeting), then 10 % of own touch |
| One reaction | Four directions | Turn the *spine and head*, keep the feet; front and back must be own clips |

## Counting time

Players feel frames. At 30 fps:

- Press to first visible change: 1 frame. To the effect: jump 0 to 2, light attack 4 to 8, heavy 12 to 20, dodge 1 to 2.
- What an enemy warns with: 10 to 25 frames, the stronger the attack, the longer.
- Hit reaction of an enemy 10 to 20, of the player *shorter* than one thinks.
- A 60 fps game counts in 60ths: multiply by two, and look at every second frame again.

## Names

`who_state_action_variant_direction`: `orla_combat_swing_01`, `orla_loco_walk_fwd`. Lower case, no spaces, no dots, numbers with two digits. Loops are not marked in the name but in the table; the tools ask for `--loops`.

## Two bodies in one clip

Throws, finishers, handshakes, riding: animate both in one scene with one common zero point between or under them, same length, same first frame. Export as two clips. In the engine both roots are placed at that point, blended in over 3 to 6 frames. Different sizes: the smaller one adapts by IK on the hands; do not scale.

## Crowds

Three idles of different length (4, 5.5 and 7 s), random start time, playback speed 0.9 to 1.1, two walks. This looks like twenty people. One idle on twenty people looks like twenty copies.

## Events

List them beside the clip, as shares of its length or as frames, always for both feet: `step.L`, `step.R`, `hit_from`, `hit_to`, `release`, `free` (may be interrupted). Sound and effects hang on these; a wrong step event is heard at once.
