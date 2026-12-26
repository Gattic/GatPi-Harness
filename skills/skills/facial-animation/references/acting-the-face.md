# Acting the face

## What a feeling is made of

Combinations in ARKit names, at moderate strength. Start with two or three parts, not with all.

| | Eyes and brows | Mouth and cheeks | Head and breath |
|---|---|---|---|
| Joy | `cheekSquint` 0.5, `eyeSquint` 0.4, brows loose | `mouthSmile` 0.6, `jawOpen` 0.1 to 0.3 | Up, light |
| Politeness | Eyes unchanged | `mouthSmile` 0.35, more on one side | Small nod |
| Sadness | `browInnerUp` 0.6, lids heavy (blink 0.15), look down | `mouthFrown` 0.3, `mouthShrugLower` 0.3 | Sinks, uneven breath |
| Anger, held | `browDown` 0.6, `eyeSquint` 0.4, stare | `mouthPress` 0.5, jaw forward | Lowers, breath through the nose |
| Anger, out | `browDown` 0.8, `eyeWide` 0.4 | `mouthUpperUp` 0.5, `mouthStretch` 0.4, `jawOpen` | Forward |
| Fear | `browInnerUp` 0.6 with `browDown` 0.3, `eyeWide` 0.7 | `mouthStretch` 0.5 | Back, breath stops |
| Surprise | `browInnerUp` and `browOuterUp` 0.7, `eyeWide` 0.5 | `jawOpen` 0.3, loose | Up; under a second, then it becomes something else |
| Disgust | `noseSneer` 0.6, `browDown` 0.3 | `mouthUpperUp` 0.4, one side | Turns away |
| Contempt | One lid lower | `mouthSmile` 0.3 on **one** side, `mouthDimple` | Tilts back |
| Thinking | One `browDown`, eyes away | `mouthPucker` or `mouthLeft` 0.2 | Still |
| Pain | `browDown`, `eyeSquint` 0.8 | `mouthStretch`, `mouthUpperUp`, teeth | Into the pain |
| Holding back tears | `browInnerUp` 0.5, quick blinks | `mouthPress` 0.4, chin `mouthShrugLower` trembling | Swallows |

A feeling that is **being hidden** is more interesting than one that is shown: play the feeling in the eyes and brows, the mask in the mouth.

## Timing

- Order: the thing happens, 5 to 8 frames of nothing (it has to arrive), eyes, brow, breath, mouth, head, word, gesture.
- Onset 6 to 10 frames for quick feelings, 15 to 40 for slow ones. Offset is always slower than onset. A smile that vanishes in 4 frames was false, which can be the point.
- Do not go from expression to expression. Between two there is a moment of neither: a blink, a breath, a look away. The change is what the audience watches.
- Hold. A face that changes with every word says nothing. One expression per thought, moving a little inside it.

## Asymmetry

One side leads by 1 to 3 frames and goes 10 to 20 % further. Brows never do quite the same. Which side: whichever is nearer to the camera, so that it is seen.

## Layers in Blender

1. Lips (`lipsync.py`) and eyes (`face_life.py`) in the action `talk`.
2. Expression as keys on brows, cheeks, corners in the same action, or as an NLA strip above it set to *Combine*, with an influence curve. A strip can be moved against the words until the timing is right.
3. When speech and smile meet: corners at 60 % of the smile, vowels lose some of their width, **closures win**: check them again after adding the expression.
4. Last: tiny things, tongue across the lips, a swallow (jaw 0.05, throat), nostrils on a breath in, a twitch. One or two in ten seconds.

## Style

Realistic faces: less of everything, more often. Cartoon: bigger, fewer, clearer, with a snap of 3 to 4 frames and an overshoot. Anime: changes on a cut or in 2 to 3 frames, then *held completely still* except mouth, hair and light in the eyes. A face seen small (strategy game) has two states: brow and mouth, readable at 40 pixels.
