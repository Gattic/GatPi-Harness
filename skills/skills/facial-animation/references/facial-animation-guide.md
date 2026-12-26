# Facial animation field guide

Provenance: body of `facial-animation/SKILL.md` from the animation and rigging pack (`animation-rigging-skills.zip`, SHA-256 `f7e72dee1653…`), written by this pack's owner and included under the pack's MIT license; the sources it studied are credited in `../SOURCES.md`. Its frontmatter and title were replaced by this title. Skill names are unchanged, and `scripts/`, `references/` and `assets/` paths are relative to this skill's directory. The author ran the scripts on Blender 5.3 and 4.5; what this pack measured on 5.1.2 is in `procedural-3d-blender/references/version-compatibility.md`.

People read faces all day, so they notice what they cannot name. In this order they look at: **the eyes** (is somebody at home?), **the timing** (does the thought come before the word?), **the lips on M, B, P, F**
(is this person saying it?), and only then at the beauty of the shapes. Work in that order when time is short.

Three things that separate a living face from a puppet:

- **Speech is a flow, not a row of mouths.** Nobody forms each sound. The lips round for "oo" while the consonant before it is still being spoken. What must be exact are the few moments when lips *close* or *bite*.
- **Eyes jump, rest, and jump.** They never glide, unless they follow something. The lids follow the gaze, and blinks fall on jumps, pauses and changes of thought.
- **The face leads.** Thought, eyes, brow, breath, head, word, gesture: in this order, a few frames apart.

## The route

```
check the face  ->  repair shapes  ->  timings of the line  ->  lips  ->  eyes, brows, head  ->  expression on top  ->  look and listen
```

Run as `blender -b --python scripts/X.py -- ARGS`, or `python scripts/X.py ARGS` with the `bpy` package. In an open Blender (MCP) go through `scripts/live.py`; see `references/blender-notes.md`.

**1. Check the face** before a single key:

```
facemap.py face.glb                 which shapes there are, what they are called, which sounds they can make
face_audit.py face.glb              what will break: lids through the eyeball, lips that do not meet, left and right, pairs that fold
```

`facemap.py` understands ARKit names in several spellings, Oculus and Ready Player Me visemes, VRM and VRoid, and plain English. If it gets something wrong: `--out map.json`, correct the file, pass `--map map.json` to everything else. Faces with a jaw
*bone* or eye bones go in the same file: a target can be `"bone:Jaw:rx"` with degrees as weight.

**2. Repair** what the audit marks FIX with `split_shapes.py` (never on the only copy):

| Finding | Command |
|---|---|
| Lid cuts through the eyeball half-way | `--roll eyeBlink_L,eyeBlink_R --eyes EyeL,EyeR` |
| One Smile for both sides | `--split Smile` gives two that add up to the old one exactly |
| Partner missing or crooked | `--mirror mouthSmile_L` |
| Two good shapes that break together | `--fix "jawOpen*mouthSmile"`, look, sculpt on; or `--combine "jawOpen*mouthSmile=MySculpt"` |
| Dust, dead shapes, other names | `--clean 0.0002 --drop-empty --names arkit` |

What each shape should look like, and which ones to make first when there are none: `references/shapes.md`.

**3. Timings of the line.** From best to worst; use the best you can get:

1. A forced aligner's result (Montreal Forced Aligner: `.TextGrid`), or timings from the speech synthesiser that made the voice.
2. Rhubarb Lip Sync (`-f json`), good for cartoons.
3. The recording **and** the text: `--audio line.wav --text "..."` aligns here, without installing anything (for English; `pip install cmudict` for proper pronunciations). In a test with a clear synthetic voice half of the sounds
   started within 10 ms of the truth and nearly all within 50, but one vowel came a quarter of a second late. Real recordings with noise or music are harder: listen to every line, cut long texts into lines under 15 seconds.
4. The recording alone: the jaw follows the loudness. For crowds, creatures, placeholders. Say that it is one.

**4. Lips.**

```
lipsync.py face.blend talk.blend line.TextGrid --audio line.wav [--start 12] [--open 1.0] [--lips 1.0]
```

It blends sounds with their own force and reach, scales vowels by loudness, runs the mouth 40 ms ahead of the sound, and then solves every M, B and P on your geometry until the lips really touch on a whole frame. The report says how many closures are shut
(must be all) and how often the mouth clearly opens per second (2 to 4 for normal talk, over 5 flaps). Style: `--open 0.7` for mumbling and realism, 1.3 for cartoon and shouting. Then listen and look; if one word is wrong, correct its rows in the timing file and run
again instead of moving keys.

**5. Eyes, brows, head.**

```
face_life.py talk.blend alive.blend --timing line.TextGrid --audio line.wav --look "0:0,0; 2.1:25,-5; 4:Ball" --head Neck,Head --eye-bones EyeL,EyeR
```

`--look` is the acting: *when* the character looks *where*. Take the times from the thought, not from the words: people look away to think and back when they have the answer. Degrees are to the character's own left and up; an object's name makes the eyes follow it.
Without a plan, let the eyes rest on the listener and leave him two or three times per line. Details and numbers: `references/eyes-and-blinks.md`.

**6. Expression on top.** Lips and eyes are the base; the feeling lies over them, slower: one change per thought, not per word. See `references/acting-the-face.md`. Add it on other shapes, or in an NLA layer set to Combine, and lower mouth shapes to 60 % where they overlap with speech.

**7. Look and listen.** `preview.py alive.blend look.png --view front --frames 1-96:6 --only Face` for poses, `preview.py alive.blend look.mp4` for motion (silent: the person has to judge the sync with sound; say so).

## Symptom, cause, repair

| You see | Because | Do |
|---|---|---|
| Looks dubbed | Closures fall between frames, or the mouth is late | All closures shut? `--lead 0.04` to `0.08` |
| Mouth chatters | A pose per sound, all equally strong | `lipsync.py` instead of key per phoneme; `--open 0.8` |
| Mumbles | Vowels too small, spread too weak | `--open 1.2 --lips 1.2` |
| Dead stare | Eyes locked on a point, no jumps, no blinks | `face_life.py`; energy 1 |
| Shifty, nervous | Eyes move all the time | Fewer entries in `--look`, `--energy 0.5` |
| Eyes drift like a doll's | Gaze eased over many frames | Jumps of 1 to 2 frames; only the head eases |
| Eyes look through the listener | Both eyes parallel at close range | `--look "0:TargetObject"`: they converge |
| Sleepy or drunk | Blinks too slow, lids too low, or left and right not together | 2 to 3 frames down, 1 shut, 4 to 5 up at 24 fps |
| Startled look | White above the iris | Lower the upper lid until it covers a little of the iris at rest |
| Smile looks false | Only the mouth smiles | `cheekSquint` and `eyeSquint` with it, brows a little down; start 2 frames after the eyes |
| Mask-like | Everything symmetrical, everything at once | One side 10 to 20 % less, starts staggered by 1 to 3 frames |
| Shapes fight | Two shapes push the same skin | `face_audit.py` names the pairs; keep their sum under 1, or add a corrective |
| Capture comes out mirrored | Left means the viewer's left | One wink tells you; swap the names |

## Budget and engines

glTF, Unreal, Unity and Godot all play shape keys as morph targets. Drivers do not export: `make_game_rig.py` (`game-ready-characters`) bakes the driven ones, checked here with 10 moving shapes.
Phones: 15 to 25 shapes, no more than 4 to 8 moving at once. PC and console: the 52 of ARKit, more for heroes. Live capture needs exactly the ARKit names: `--names arkit`. VRM needs its own five vowels and blinks.
Crowds: jaw bone, blink, and that is all.

## Before you say it is done

- [ ] `face_audit.py` without FIX, or the rest named
- [ ] All closures shut; F and V show the teeth on the lip
- [ ] The eyes are somewhere for a reason at every moment, and blinks do not come at even intervals
- [ ] The brow and the head move before the word they belong to
- [ ] The person has heard it with sound, or knows that nobody has yet

## References

- `references/shapes.md`: which shapes, how they should move, order of work, traps in sculpting, tongue and teeth
- `references/speech.md`: the mouth of each sound, what may be dropped, singing, shouting, other languages, cartoon mouths
- `references/eyes-and-blinks.md`: jumps, rests, blinks, lids, pupils, who looks where in a conversation
- `references/acting-the-face.md`: the feelings and their parts, timing, layers, asymmetry
- `references/blender-notes.md`: installing, versions, working in an open Blender
