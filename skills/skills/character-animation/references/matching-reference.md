# Working from a reference

A reference is an argument that is already settled. Use it for what words are bad at: where the weight is, how long things take, who leads.

## From one picture

1. **Read it aloud** before touching the rig: which foot carries, where the hips point and where the chest, the line from heel to head, what is stretched and what is folded, where the hands are *relative to the body*. Write that down as directions: this is almost the pose table already.
2. Build the pose with `animate.py`.
3. Compare:

```
beside.py shot.blend beside.png --ref pose.jpg --frame 8 --view 34 --box 0.2,0.05,0.6,0.9
```

Reference, render, and the reference with the rig's outline over it, at the same body height. `--box` is where the figure stands in the picture (left, top, width, height as shares).

4. **Measure.** Mark joints on the reference (`marks.json`, shares from the top left, about 10 are enough) and add `--marks marks.json`. For each limb you get how many degrees it has to turn in the picture. Repair the largest first, from the pelvis outwards: a turned hip moves
everything that hangs on it. Under 5 degrees stop; your marks are not better than that.
5. If all limbs are wrong by a similar amount, the *camera* is wrong: `--find-view` tells from where the picture was probably seen.

What a picture cannot tell: depth. A limb that points at you looks short. Decide by overlap and size, look at your pose from above, and say that you guessed. Drawings cheat: proportions and joints are where the artist needed them. Match the line of the pose, not the joints.

## From a video

```
beside.py clip.mp4 chart.png --chart --every 2
```

shows the pictures in rows with times and how much changes from one to the next. Peaks are actions, valleys are poses. Then:

1. Note the times of the *poses* and *contacts*, not of the motion: down, contact, passing, up; wind-up, strike, end.
2. Block these with their exact times. 5 to 10 of them for 2 seconds.
3. Compare each by `beside.py --ref frame.png --frame N`.
4. Only then what is between: which body part is earlier than which.
5. **Then leave the reference.** Copied exactly, it looks like weak motion capture. Make the poses 10 to 20 % clearer, hold them a little longer, take out everything accidental.

Phones record 30 or 60 fps, sometimes unevenly; count in seconds, not in pictures. Film yourself: it takes three minutes and answers what no library does.

## Rights and faces

Use references that the person may use, and take the movement, not the identity. Do not rebuild the likeness of a real person without their consent.
