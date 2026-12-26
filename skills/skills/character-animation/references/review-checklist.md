# Reviewing animation

Use it on your own work, or when someone asks what is wrong with a clip. Go top down and stop at the first level that fails:
polishing arcs of a shot whose poses do not read is wasted.

## 1. Does it read? (`--views` as the audience sees it, every key pose)

- Fill it black in your mind: is the action clear from the outline? Hands in front of the body disappear.
- One line of action through the whole body per pose. Consecutive poses should *change* it.
- Is there a contrast between the poses, big enough to be told apart at thumbnail size?
- Hips and shoulders tilt and turn against each other.

## 2. Is it physical? (`anim_probe.py`, side view)

- Weight over the support, or on its way to the next.
- Lowest point after contact. Gravity plausible and constant. Nothing changes course in the air.
- Preparation fits the effort. The force has a visible source in the ground.

## 3. Is it timed? (`--arcs hand.R,head --onion`)

Dots on an arc are frames: distance is speed.

- Dots bunch where it should be slow, spread where it should be fast. The largest gap of a hit is the last before contact.
- Rhythm varies: long, short, short, *long*. Not everything on beats of 8.
- Holds long enough to be read, alive while held.

## 4. Do parts take turns? (probe: rhythm list)

- Starts spread over 3 to 8 frames, stops too. The source leads.
- Hands, head, cloth late. Nothing late *without a reason*: dragging hands on a precise fighter are wrong.

## 5. Consecutive frames, close up (`--frames a-b --crop arm.R`)

Every frame, no skipping. This is where the real faults are:

- Elbow or knee jumps for one frame, or bends sideways
- Wrist flips by 180 degrees between two frames
- Bone lengths change; the hand passes through the body
- Feet slide, sink, twist on a flat sole
- Shoulders stay behind when the arm goes up
- Fingers frozen in the bind pose

## 6. Arcs

- Joints draw curves. A corner in the path is a decision (impact), otherwise a mistake.
- Smooth in *both* views. A nice arc from the side is often a zigzag from above.

## 7. Loops

- Watch it three times in a row, eyes on one foot, then the head, then nothing.
- Probe `--loop`: gap and jump in speed.

## 8. From another side

Turn it by 90 degrees. Animation made for one camera may cheat there; a game character may not.

## How to give notes

In order of what matters, at most five, each with frame number, what is seen, and what to do: "Frames 12 to 15: the hand slows down
before it hits. Move the contact two frames earlier and keep the arm at full speed until then." Say what works, so that it survives the next pass.

## Is it done?

It is done when the next change makes it different, not better. Smoother is not better: polish removes accidents, not decisions.
