# Cleaning motion

Order matters: later steps rely on the earlier ones. **Structure, noise, contacts, body, hands, loop, style.** Clean on the source skeleton if several
characters will use the clip, otherwise after retargeting.

## 1. Structure

- Cut to the action plus 10 frames on each side. Note the real start and end.
- Turn it so that it starts at the origin facing forward (heading only; never remove lean).
- Capture at 60 to 120 per second: keep the original and work at 30. Fast hits lose their peak at 24.

## 2. Noise

- **Look at the speed curve**, not at the position. Spikes of one frame are swaps or dropouts: delete the frames and interpolate. Filtering smears them instead.
- Low-pass gently, by body part: pelvis and spine 6 Hz, limbs 8 to 10, hands and feet 12 or more. One filter for all kills the contacts.
- Filter rotations as quaternions with continuous signs, or on the logarithm of neighbouring differences, never as raw Euler angles.
- Do not filter through a contact or a hit. Filter in pieces, or restore the peak after.
- Zero-phase filters only (forwards and backwards). A normal running filter delays everything.

## 3. Contacts

`anim_probe.py` lists them. Then per contact:

- One place for the whole stance, at the ball. Heel touches earlier, leaves earlier.
- Height: sole at zero. Lift the foot, do not lower the body.
- `retarget.py --target same_skeleton --source clip` runs the foot repair on a clip *without* changing the character: a cheap foot lock.
- Hands on surfaces: the same thinking, with the palm as contact and the surface as frame.

## 4. Body

- Pelvis after foot repair: check the curve for steps.
- Knees near full reach pop. Lower the pelvis by 1 to 2 % over the whole passage rather than on single frames.
- Neck and head: capture often leans them forward through the marker cap. A constant offset repairs it.

## 5. Hands and fingers

Rarely captured well. Give every section one hand pose (relaxed, gripping, pointing) with changes over 4 to 6 frames, starting *before* contact. That is better than noisy
finger data.

## 6. Loops

1. Find the cut: two moments with the *same phase and similar speed*. For gaits: the same foot's contact, one or more cycles apart.
2. Take the frame *before* the second contact as last picture, or add the first pose again as closing key. Know which your player wants.
3. Remaining difference: spread it over the last fifth of the clip, rotations by slerp, never over one frame. Large difference: cross-fade 4 to 8 frames between end
   and the run-up to the start, with the *feet* kept on their contacts.
4. Travel: take out (`root_motion.py --in-place`) or make the per-cycle travel exact.
5. Probe with `--loop`, and look at three rounds.

## 7. Trimming keys

`to_controls.py --tolerance` does it with error control. If you do it otherwise: keep keys at contacts, extremes and hits first, *then* fill until the error is small enough. Plain decimation
removes exactly the frames that matter.

## 8. Changing the performance

- **Layers:** additive rotation on spine, head and arms for posture (constant offset) or accent. Leave feet and pelvis alone.
- **Time warp:** stretch holds and shorten transitions. Warp everything together so that contacts stay in time.
- **Exaggerate:** scale the difference from the average pose by 1.1 to 1.3 on spine and arms.
- **Mix clips:** legs of one, arms of another only if their phase agrees, and then hand the hips to the legs.

## When to stop cleaning

When three hours of repair give less than one hour of animating on a control rig with the capture as reference. Capture is excellent at weight and timing and poor at
clear poses, hands and hits.
