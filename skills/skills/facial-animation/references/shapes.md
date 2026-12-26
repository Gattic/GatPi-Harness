# Shapes

## Which to make, in this order

A character can act after the first line and speak after the second.

1. `eyeBlink` L/R, `browInnerUp`, `browDown` L/R, `browOuterUp` L/R, `mouthSmile` L/R, `mouthFrown` L/R, `jawOpen`
2. `mouthFunnel`, `mouthPucker`, `mouthClose`, `mouthStretch` L/R, `mouthPress` L/R, `mouthRollLower`, `mouthUpperUp` L/R, `mouthLowerDown` L/R
3. `eyeSquint`, `cheekSquint`, `eyeWide`, `noseSneer` L/R, `eyeLook...` (only the lids and the skin round them, if the eyes are objects or bones)
4. The rest of ARKit: jaw left, right, forward; mouth left, right; dimple, shrug, roll upper, cheek puff, tongue out

One shape is **one muscle doing one thing**. "Happy" is not a shape. Whole-emotion shapes (VRoid has them) are fast to use and cannot be mixed: use them alone, for stylised faces.

## How the skin moves

| Shape | What moves | Common mistake |
|---|---|---|
| eyeBlink | Upper lid travels nine tenths, *over a ball*; lower lid a little up and inwards; the seam lies low | Straight through the eyeball; lids meet in the middle |
| eyeSquint | Lower lid up, bag bulges | Copy of the blink at half strength |
| eyeWide | Upper lid up only | Brow goes with it |
| browInnerUp | Inner third up, forehead folds above it | Whole brow up |
| browDown | Down *and* together, skin bunches at the root of the nose | Only down |
| cheekSquint | Cheek up into the lower lid | Forgotten; then every smile looks false |
| mouthSmile | Corners back and up *round the teeth*, lips thinner, fold from nose to mouth deepens | Corners drawn on a flat plane, so they sink into the teeth |
| mouthFrown | Corners down, chin tightens | |
| jawOpen | Chin turns round a point in front of the ear: down and *back* | Straight down, face gets longer |
| mouthClose | Lips together **over an open jaw**. Exists only for that | Sculpted from the neutral: then it does nothing or folds |
| mouthFunnel | Lips forward and open, teeth seen: SH, O | Same as pucker |
| mouthPucker | Lips forward and small: OO, kiss | |
| mouthRollLower | Lower lip in over the teeth: F, V, B | |

## Traps

- **A shape goes in a straight line.** What travels round something (lid, corner of a wide smile, jaw) needs an in-between: a second shape that is strongest half-way. `split_shapes.py --roll` computes it for lids, `--between "Shape@0.5=Sculpt"` stores one you sculpted.
- **Two shapes add up.** Check the pairs of `face_audit.py`. The usual suspects: jaw open with smile, smile with pucker, blink with squint. Remedies: a corrective driven by the product, or a rule in animation (sum under 1).
- **Neutral is neutral.** Eyes relaxed open with the iris a little covered above, lips touching without pressure, jaw closed. Everything is measured from here.
- **Left and right:** sculpt the two-sided shape, then split with a soft middle. The two halves must add up to the whole, or a straight smile gets a dent under the nose.
- **Teeth, tongue, brows, lashes, beard** as separate meshes need the *same names*: the scripts here move every mesh that has the name. Lashes copy the lid (Surface Deform, then bake), teeth do not follow lips.
- **Asymmetric heads** (scans): mirroring by position fails. `--mirror` looks for the nearest point on the other side and says how far off it was.
- Normals: recalculate or export them with the shapes, or folds stay unlit.

## Tongue and teeth

Lower teeth and tongue hang on the jaw; upper teeth never move. The tongue is seen for L, N, TH, T, D and in open vowels: three positions are enough (down, tip up behind the teeth, tip between the teeth). `tongueOut` at 0.3 does the TH.
Leave a gap of about a finger between the teeth for "ah", a millimetre or two for S. Darken the mouth behind the teeth, or an open mouth looks like a hole in a mask.
