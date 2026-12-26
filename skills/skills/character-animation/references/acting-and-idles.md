# Acting and idles

## Thought comes first

`something happens > it is noticed > it is understood > decision > action`

Cut any of the first four and the character becomes a puppet with good timing. They are cheap: a stop, a glance, a blink.

- **Notice** (3 to 6 frames): what the body was doing *stops*. That stop is the strongest sign of a mind there is.
- **Eyes** jump to the thing in 1 to 3 frames, head follows 2 to 4 frames later, chest after that, if it matters enough.
- **Understand**: hold, 6 to 20 frames. Long for hard or bad news.
- **Decide**: often a blink, a breath, a shift of weight.
- **Act.** Everything before made this readable.

## Eyes

- Always *look at* something. An unfocused gaze is a choice too (memory, tiredness), and then the eyes point slightly apart.
- Between gestures, small darts (2 to 5 degrees, every 10 to 40 frames).
- Blink on head turns, on changes of thought, at the end of a sentence. Not on a timer. 12 to 20 per minute when calm, more under stress,
  almost none when aiming or lying in wait.
- The upper lid goes with the eye: down with it, up with it.

## Breath

Calm: 3 to 4 seconds a cycle, in shorter than out, then a tiny rest. Rib cage opens and lifts, shoulders rise by a few millimetres,
head stays still. After running: 1 to 1.5 seconds, whole torso, mouth open. Breath stops on fright and effort, and leaves with the
blow. It is the cheapest life there is.

## Gestures

- Start before the word they belong to, by 2 to 6 frames. A gesture after the word looks dubbed.
- One gesture per thought. Hold its shape as long as the thought lasts, then relax: not back to zero, but on to the next.
- From the shoulder, in arcs, with the wrist last. Hands show the palm to offer, the back to refuse, a finger to insist.
- Contrast: still body with small hands, or still hands with a big body move.
- Listening is acting: small nods *after* the point was made, head tilt, eyes on the speaker's mouth and eyes.

## Posture as subtext

| State | Body |
|---|---|
| Sure of himself | Takes room, open chest, still, slow head |
| Afraid | Weight back, elbows in, head low, quick eyes, body slower |
| Bored | Weight on one hip, head supported, sighs |
| Angry | Forward, jaw and fists closed, *held in* before it breaks out |
| Sad | Heavy arms, slow starts, eyes down |
| Lying | The body stops moving while the words go on |

Stand asymmetrically: weight on one leg lifts that hip and drops the shoulder above it. A character with equal feet, equal arms and level
hips has just come out of the box.

## Idles for games

`assets/idle.json` is a 4 second loop: breath twice, unequal, weight on one leg, arms late by 5 to 14 frames.

- **Quiet.** It will be seen a thousand times. If you notice it on the third round, it is too much.
- Base loop of 3 to 6 seconds without a recognisable event. Special events (scratching, looking around) are separate clips, played now and
  then, starting and ending in the base pose.
- Feet planted for the whole loop. Head stabilised (`head_free: 1`), so that the gaze does not swim with the breath.
- Offset everything: breath, sway and arms with slightly different lengths *within* the loop, all closing at the end.
- Combat idles: weight on the balls of the feet, tiny bounce, weapon alive. They must be left in 1 to 2 frames, so stay near the
  attack's first pose.

## Blending with other clips

- Starts and ends in shared poses (`ready`, `stand`): keep one JSON pose per set and use `like`.
- Walk, jog and run that will be blended need the same phase: left contact at time 0, right contact at half.
- Upper-body layers: hips and legs of the layer are ignored, so do not hide the story there.
- Turns, starts and stops: match the phase of the foot, not only the pose.
