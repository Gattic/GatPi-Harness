# Camera and staging field guide

Provenance: body of `camera-and-staging/SKILL.md` from the animation and rigging pack (`animation-rigging-skills.zip`, SHA-256 `f7e72dee1653…`), written by this pack's owner and included under the pack's MIT license; the sources it studied are credited in `../SOURCES.md`. Its frontmatter and title were replaced by this title. Skill names are unchanged, and `scripts/`, `references/` and `assets/` paths are relative to this skill's directory. The author ran the scripts on Blender 5.3 and 4.5; what this pack measured on 5.1.2 is in `procedural-3d-blender/references/version-compatibility.md`.

A camera answers three questions: **what should be seen, what should be felt, where does the eye go next.** Decide these in words before choosing a lens. The audience never thinks "85 mm"; it thinks "something is wrong with her".

- **One shot, one idea.** If a shot has two, it is two shots, or a move from one to the other.
- **The camera serves the action.** Animation is staged for the lens: a pose that does not read as a silhouette from *this* camera is the wrong pose or the wrong camera.
- **Move for a reason:** because something moves, because we learn something, because somebody feels something. Otherwise stand still.

## The route

```
what is the shot about  ->  shot list  ->  solve the cameras  ->  check  ->  look  ->  change the list, run again
```

Run as `blender -b --python scripts/X.py -- ARGS`, or `python scripts/X.py ARGS` with the `bpy` package. In an open Blender (MCP) go through `scripts/live.py`; see `references/blender-notes.md`.

**1. The shot list** is the thing you work on; cameras are its result. Write one line per shot in words first, then as JSON (examples in `assets/`):

```
{"name": "2_ann", "frames": [49, 96], "subject": "Ann", "over": "Bea", "size": "medium close up", "angle": 30, "fstop": 2.8}
{"name": "4_ann", "frames": [145, 192], "subject": "Ann", "size": "close up", "angle": 30, "move": "push 0.15, handheld 0.3"}
```

| Field | Values |
|---|---|
| `size` | extreme close up, close up, medium close up, medium, cowboy, full, long, extreme long, two (with `"with"`); over shoulder with `"over"` |
| `angle` | degrees round the figure from its face: 0 front, 30 to 45 three-quarter, 90 profile, 180 back. Plus is the figure's own left side |
| `height` | eye, low, high, top, worm, or degrees |
| `lens` | millimetres on full frame; left out, it follows the size |
| `move` | follow, pan, push 0.2, pull 0.2, orbit 30, truck 1.5, crane 1.0, zoom 85, dolly-zoom 24, handheld 0.3, hold 12, linear; several with commas |
| `screen` | auto gives room in the direction of the look; left, right, centre, -1 to 1 |
| `fstop`, `focus` | depth of field; `[["Ann", 1], ["Door", 30]]` pulls focus |

**2. Solve.** `stage_shot.py scene.blend filmed.blend shots.json --aspect 1.85` (2.39 wide film, 1.778 video, 0.5625 phone). One camera and one timeline marker per shot, so playback cuts by itself. The figure is measured, not guessed: crown, eyes,
chest, waist, thigh and sole are found on the skin and the skeleton, and the camera is moved until they land where the shot size wants them. Over-the-shoulder cameras stand so that the other's real outline, hair included, frames the face. Vehicles, props and animals are framed by their outline.

**3. Check.** `shot_check.py filmed.blend` reads the cuts, whoever made them, and reports: out of frame, bad headroom, looking at the near edge, cut off at a joint, something in front of the face or in the lens, jerks, stuttering pans, a tilted horizon, crossed line, jump cut, shots too short to read.
FIX lines are seen by everyone. NOTE lines may be meant; if so, say why.

**4. Look.** `preview.py filmed.blend cuts.png --view cam --frames 1,49,97,145` for a storyboard, `preview.py filmed.blend cuts.mp4 --view cam` for the timing. Judge as an audience: once at full speed without stopping, then ask what you remember.

## Choosing

| To make us feel | Size and angle | Lens | Move |
|---|---|---|---|
| Where we are | long, extreme long; high | 24 to 32 | still, or a slow crane |
| What he does | full, cowboy; three-quarter | 35 to 50 | follow |
| What he says | medium, medium close up | 50 to 65 | still |
| What he feels | close up; near the line of the look | 85 | very slow push, or none |
| He is strong / weak | low / high, 10 to 20 degrees | 28 to 40 | |
| He is alone | long, small in the frame, much space in front | 35 or 100 | pull |
| Something is wrong | profile or behind; too much headroom; a lean | 24 near the face | slow, not quite on him |
| We are in it | medium, close to the action | 28 to 35 | follow, handheld 0.5 |
| Realisation | medium close up | 85 to 24 | dolly-zoom, once per film |

Close with a short lens makes a face round and space deep and involved; far with a long lens makes it flat, calm, watched. **Distance makes the perspective, the lens only crops it.** So decide first how near we are.

## Conversations

1. Draw the line between the two. All cameras stay on one side of it.
2. Two-shot, then over-the-shoulder on each (matching: same size, same lens, mirrored angle), then close-ups when it gets serious.
3. Get nearer as the scene goes on. Keep the closest size for the one moment that needs it.
4. Cut on a look or on a movement, a few frames *after* it has begun. Stay on the listener when his reaction matters more than the words.

More, with timing, action scenes and trailers: `references/cutting.md`. Moves, lenses, focus: `references/moves-and-lenses.md`.

## Showing an animation

For reviews and portfolios, not for stories: `--size full --angle 35 --move follow`, floor and shadow visible, background plain, 4 to 8 seconds or three loops, then the same from the side. Turntable: `--size full --angle 0 --height 8 --move "orbit 360, linear"` over 120 to 240 frames; for a loop leave out the last frame, which is the first again.

## Symptom, cause, repair

| You see | Because | Do |
|---|---|---|
| Boring | Eye height, 50 mm, everything medium | One bold choice: nearer, lower, or much further |
| The figure swims in the frame | Camera parented to a moving bone | `follow`: it keeps the figure and drops the bounce |
| Sick feeling | Camera moves all the time, or shake with one frequency | Rest between moves; `handheld` at 0.2 to 0.4 |
| Looks like a game | Camera flies where no camera could, no start and stop | Weight: ease in and out, height of a person, crane or car |
| Flat | Everything at the same distance | Something in the foreground, light on the background, a lower camera |
| Everything looks like a toy | Too shallow a depth of field, seen from above | f/4 to f/8 in wide shots |
| Head cut off when he stands up | Framed on the first frame only | `follow`, or frame for the highest pose |
| A pan stutters | The picture passes in under 5 s at 24 fps | Slower, follow something, motion blur, or a whip of 4 to 8 frames |
| Cut hurts | Same size, less than 30 degrees | Change size by two steps, or go round |

## Before you say it is done

- [ ] Every shot has its one idea, in words
- [ ] `shot_check.py` without FIX; notes repaired or meant
- [ ] Storyboard looked at, and the cut watched once at speed
- [ ] Acting and hands read as silhouettes from these cameras
- [ ] The person knows the aspect ratio, frame rate and which camera is which

## References

- `references/moves-and-lenses.md`: each move with timing, lenses and distances, depth of field, handheld, cameras of machines
- `references/cutting.md`: line, 30 degrees, rhythm, conversations, action, chases, trailers, game cameras
- `references/blender-notes.md`: installing, versions, working in an open Blender
