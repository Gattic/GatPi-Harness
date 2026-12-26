# Eyes and blinks

The numbers are averages of people. `face_life.py` uses them; bend them for a character.

## Jumps

- A jump of the eyes (saccade) lasts about 20 ms plus 2.2 ms per degree: 5 degrees take 32 ms, 30 degrees 90 ms. That is **one to two frames at 24 fps**, two to six at 60. No ease that one could see.
- Between jumps the eyes rest: 0.3 s while searching, 0.5 to 2 s looking at a face, longer when listening or lost in thought.
- During a rest they are not frozen. Every second or so a tiny jump of half a degree to two: from one eye of the other person to the other, to the mouth, back.
- They glide only when they follow a moving thing, or when the head turns while the eyes stay on something.
- In close-up a jump needs a reason. In a wide shot nobody sees one: turn the head.

## Head and eyes

- Up to 10 to 15 degrees the eyes go alone. Beyond that the head joins, 1 to 2 frames later, takes 8 to 15 frames, and does about three quarters of the way.
- While the head arrives the eyes roll back, so that the gaze stays on the target. The script computes this exactly; by hand: constrain the eyes to a target, animate the target in steps, turn the head separately.
- The other way round, head first and eyes later, means unwillingness: "what is it *now*".
- A turn over 60 degrees takes the shoulders along, over 90 the feet.
- Nobody holds the eyes more than about 30 degrees to the side for more than a glance. Exception: the villain.

## Lids

- The upper lid follows the eye up and down. Without this every look down is a stare. ARKit's `eyeLookDown` contains it; for other faces the script adds part of a blink.
- At rest it covers the upper edge of the iris; the lower lid just touches the lower edge. White above the iris is fear or surprise; white below is illness, sadness or menace.
- A squint comes from the lower lid.

## Blinks

| | Frames at 24 fps |
|---|---|
| Down | 2 |
| Shut | 1 (always one whole frame) |
| Up | 4 to 5, slower at the end |
| All | 7 to 8, about 0.3 s |

- Rate: 15 to 20 a minute calm, 25 when talking, 3 to 8 when reading, aiming or fascinated, 30 and more when nervous or lying badly.
- Where: with a jump of the eyes over about 15 degrees or a turn of the head (hides the smear), at the end of a phrase, on a change of thought, after something startling. **Not** on the important word, and not when the character is deciding.
- Uneven: 1.5 s, 5 s, 0.4 s (a double), 7 s. An even beat is a machine.
- Both eyes together. Half blinks exist. A slow blink (12 frames and more) is love, contempt or sleep.
- The eyeball turns a degree or two down and in while it is shut; the brow gives a little.

## Conversation

- The listener looks at the speaker about three quarters of the time, the speaker at the listener less than half.
- The speaker looks away when he begins (to think) and comes back at the end of the sentence: "your turn".
- Directions of looking away: down for feeling and shame, sideways for memory and search, up for effort. These are stage habits, not psychology: use one that the audience reads.
- A look *held* too long is love or war.
- When somebody new enters: eyes, then head, then the listener's body. In a group the looks go to who speaks *next*.

## Pupils and wet eyes

Pupils widen with interest, fear and dark, over 0.5 to 1 s, at most by a third. In close-up a slow change of 5 to 10 % keeps an eye alive. Without a highlight every eye is dead: there must be a light or a bright thing to reflect; it stays where it is when the eye turns.
