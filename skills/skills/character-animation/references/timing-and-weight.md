# Timing and weight in numbers

At 24 frames per second unless said otherwise (30 fps: x 1.25; 60 fps: x 2.5). *Measured* values were taken with `anim_probe.py` from the
CC0 clip library of Mesh2Motion, on a character with 0.84 m legs. *Typical* values are common ground among animators and gait
studies. Both are places to start.

## How long things take

| Action | Frames | Remarks |
|---|---|---|
| Blink | 4 to 6: 2 closing, 1 to 2 closed, 3 opening | Closing is faster than opening |
| Glance (eyes) | 1 to 3, then hold 6 or more | Eyes jump, they do not glide |
| Head turn | 6 to 12, lowest in the middle | Often with a blink |
| Gesture, casual | 8 to 14 to arrive | |
| Step | 12 to 13 relaxed, 9 to 10 brisk, 16 or more heavy | |
| Running step | 7 to 9 | |
| Jab | 3 to 4 out, 5 to 7 back | |
| Heavy swing | 10 to 20 wind-up, 3 to 5 strike, 10 to 20 recovery | |
| Reaction to being touched | 3 to 5 before anything moves | Thinking takes time. 5 to 8 for understanding |
| Standing up from a chair | 24 to 36 | Old or tired: 50 and more |
| Hold that is *read* | 8 at least | Under 6 nobody sees the pose |

## Spacing of a strike

Hand travel per frame around the hit, in centimetres, *measured*:

| Clip | Building up | Fastest, at contact | After |
|---|---|---|---|
| Jab | 0 | **40** | 13, 1 |
| Cross | 2 | **30, 24** | 8, 2, 1 |
| Hook | 37, 64 | **123** | 84, 11 |
| Sword cut | 10, 61 | **108** | 76, 18 |
| Overhead slam | | **30, 32** | 16, 1 |

A fist stops in the target within a frame. A blade or a hook travels on through it and takes two.

What they share: one to three frames carry the whole hit, the speed is highest at or just before contact, and it collapses within
one or two frames after it. Animations made by even interpolation do the opposite: the hand slows down as it arrives. Use
`accelerate` or `snap` into the contact and a different, softer ease out of it.

Order of peaks in a throw, *measured*: pelvis and chest at frame 11, upper arm 14, forearm 17. From the middle outwards, about 3
frames per link. If yours peak together, the hit has no body behind it.

## Free flight

Height of a rise and time to the top are tied: `h = 4.9 * t * t` metres.

| Time up (frames at 24) | 3 | 4 | 5 | 6 | 7 | 8 | 10 |
|---|---|---|---|---|---|---|---|
| Rise of the centre of mass | 8 cm | 14 cm | 21 cm | 31 cm | 42 cm | 54 cm | 85 cm |

- A standing jump of an average adult: 30 to 45 cm, so 6 to 7 frames up and as many down.
- For stylised jumps change gravity *for the whole shot*, up and down alike. Games often fall faster than they rise; do it on
  purpose and keep it constant.
- Scale: small creatures look small because their jumps are quick. Time goes with the square root of size: a giant four times as
  tall needs twice the frames.

### Push-off and landing

The centre of mass must reach take-off speed over the depth of the crouch. With a constant push:

`push time = rise time * crouch depth / jump height`, and the same for absorbing the landing.

In `assets/jump.json`: crouch 26.5 %, rise 19 % of height, 6 frames up, hence 8 frames of push and 7 of absorption. With the push
squeezed into 4 frames the same poses gave 51 degrees of knee in one frame and looked like an ejector seat.

## Walk and run, measured and typical

| | Cycle | Speed | Step (leg lengths) | On the ground | Both feet down |
|---|---|---|---|---|---|
| Slow walk, *measured* | 40 | 0.79 m/s | 0.79 | 62 % | 24 % |
| Relaxed walk, *measured* | 34 | 0.91 | 0.76 | 62 % | 24 % |
| Lively walk, *measured* | 26 | 1.31 | 0.84 | 58 % | 16 % |
| Injured, *measured* | 39 | 0.61 | 0.59 | 74 % good, 47 % bad leg | 22 % |
| Zombie, *measured* | 32 | 0.98 | 0.77 | 67 % and 53 % | 22 % |
| Crouched, *measured* | 60 | 0.57 | 0.85 | 83 % and 66 % | 49 % |
| Run, *measured* | 20 to 21 | 2.9 to 3.0 | 1.5 | 20 to 40 % | 0 |
| Walk, *typical* | 24 to 27 | 1.2 to 1.5 | 0.8 to 0.9 | 60 % | 20 % |
| Run, *typical* | 16 to 18 | 3 to 5 | 1.2 to 1.6 | 30 to 40 % | 0 |

Limp in one number: the bad leg stays on the ground clearly shorter than the good one. That, not a wobble, is what reads as pain.

## Weight

- Down after contact: the lowest point of the body comes 2 to 4 frames **after** the foot lands. Earlier and it looks like ducking.
- Overshoot of a stop: 3 to 8 % of the move for a body, more for loose things. One overshoot, rarely two.
- Two objects, one light, one heavy, same path: the light one changes speed in 2 frames, the heavy one in 8 to 12. The difference
  is all in the first and last quarter.
- Lifting: time between grip and movement tells the mass. 2 frames a cup, 10 a suitcase, 20 and a changed posture a crate.
- Large size: slow turns at the ends, long preparations, small rotations. Small size: quick, large angles, many stops.
