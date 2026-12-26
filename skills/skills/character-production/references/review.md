# Review

## How to look

1. Once at full speed, without stopping. Write down the first thing that disturbed you: that is what everyone sees.
2. Three times more: only feet and pelvis; only the arcs of head and hands; only the timing (count).
3. Then frame by frame where something was wrong. Not everywhere.
4. From the camera it will have. Faults behind the back are no faults.
5. Then the numbers: `ship_check.py`. They find what the eye forgives and an engine does not.

## The answer

Sort by what it costs the audience, not by body part.

```
VERDICT   SHIP | FIX FIRST | BLOCKED

BROKEN    (will not load, or everybody sees it)
  1  walk: the left foot slides 3 cm between frames 8 and 14            -> plant it, 10 minutes
WEAK      (works, but does not say what it should)
  2  swing: no wind-up in the hips, so it has no weight                 -> pelvis 3 frames earlier, 30 minutes
TASTE     (say no, and it stays)
  3  idle: I would let him look over his shoulder once
GOOD      (keep it that way)
  the stop after the run: the settle tells the weight

CHECKED   mesh, skin, rig, 9 clips, GLB      NOT CHECKED  in Unity
```

- Every point: where (clip, frame), what is seen, why it disturbs, what to do. No "feels off" without a frame.
- At most three points under BROKEN and WEAK each per round. More are not read.
- Say what is good, and exactly: it is information too.
- Do not repair silently. Reviewing and changing are two jobs; ask, or do both and show before and after.

## When numbers and eye disagree

The eye wins for the picture, the number for the machine. A foot that slides 1 % and nobody sees: leave it. Weights that add up to 0.98 and nobody sees: repair, another engine will show it. A number marked by `<<` is a question, not a verdict: a slide on ice is correct.

## Hand-over

| Clip | File | Frames, fps | Loop | Speed or travel | Events | State |
|---|---|---|---|---|---|---|
| loco_walk_fwd | orla.glb | 32, 30 | yes | 1.10 m/s | step.L 0, step.R 16 | final |

And: units and facing, who moves the character, which joints are for sockets, licences of everything that is not your own, the commands that made the files, what was left out on purpose.
