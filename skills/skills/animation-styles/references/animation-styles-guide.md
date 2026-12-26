# Animation styles field guide

Provenance: body of `animation-styles/SKILL.md` from the animation and rigging pack (`animation-rigging-skills.zip`, SHA-256 `f7e72dee1653…`), written by this pack's owner and included under the pack's MIT license; the sources it studied are credited in `../SOURCES.md`. Its frontmatter and title were replaced by this title. Skill names are unchanged, and `scripts/`, `references/` and `assets/` paths are relative to this skill's directory. The author ran the scripts on Blender 5.3 and 4.5; what this pack measured on 5.1.2 is in `procedural-3d-blender/references/version-compatibility.md`.

Realism is the default that nobody chose: every frame computed, every curve smooth. A style **leaves out** most of that and keeps what counts. So the question is never "how do I add a style" but "**what does this style decide**":

| Decision | Realistic | Feature cartoon | Anime, limited | Stop motion | Pixel sprite |
|---|---|---|---|---|---|
| New pictures a second | 24 to 60 | 24, stepped 12 to 24 | 8 to 12, bursts of 24 | 12 | 6 to 12 |
| Time on poses / between | even | much / little | almost all / 1 to 3 frames | even, imprecise | poses only |
| Size of poses | as in life | 1.2 to 1.5 | Extreme key, still hold | a little more | silhouettes at 40 pixels |
| Before and after | small | anticipation, overshoot, settle | anticipation long, no settle | none | one frame each |
| What keeps moving in a hold | everything | breath, hair | hair, cloth, mouth, camera | a slight tremble | nothing, or a 2-frame bob |
| Motion blur | yes | drawn: smears | drawn: lines, smears | no | no |

Pick a column, or mix with intent, and say which. Then apply it to *all* clips of a project with the same numbers; a style that changes from clip to clip is a mistake.

## The route

```
good motion first  ->  timing and size (stylise)  ->  steps (stepped)  ->  picture (sprite_sheet, or your renderer)  ->  look at real size and speed
```

Always in this order: stepping hides nothing. A walk with sliding feet on twos is a walk with sliding feet that also stutters.
Run as `blender -b --python scripts/X.py -- ARGS`, or `python scripts/X.py ARGS` with the `bpy` package. In an open Blender (MCP) go through `scripts/live.py`; see `references/blender-notes.md`.

**1. Timing and size.**

```
stylise.py clip.blend out.blend --preset cartoon [--loop]
stylise.py clip.blend out.blend --snap 0.6 --push 1.2 --overshoot 0.4 --anticipate 0.3
```

- `--snap` leaves the length alone and moves time from the way to the poses. This is the strongest single control: 0.3 clearer, 0.7 cartoon, 1.1 anime.
- `--push` turns every joint of the upper body further from the clip's average pose. 1.15 is clearer, 1.3 broad, 1.5 a caricature.
- `--overshoot` and `--anticipate` put arms, neck and head on springs with zero delay on average.

Feet keep the place they had (the legs are solved again), loops stay closed, and the report says how much larger and faster it became. It needs a baked skeleton (retargeted or exported clips); from a control rig bake first with `make_game_rig.py` (`game-ready-characters`), and bring the
result back with `to_controls.py` (`motion-retargeting`) if somebody has to edit it.

**2. Steps.**

```
stepped.py out.blend twos.blend --hold auto [--poses 14] --smooth "Hair*,Eye*" [--loop]
stepped.py out.blend twos.blend --hold 2 --loop
```

Plain `--hold 2` shows every second frame, and throws away whatever falls between: in a test with a sword attack two of its three extremes. `--hold auto` **chooses** the pictures: new ones where it is fast, long holds where it is slow, and extremes and contacts always among them. In the same
test it needed 21 pictures instead of 23 and came half as far from the smooth motion. Use plain twos when a project wants an even beat (loops, crowds, stop motion), auto for performances.

Rules of thumb: the camera and anything that travels across the frame stay on ones; the root steps with the body, or feet slide; hair and cloth on ones over a body on twos look modern, all on twos look traditional. No motion blur.

**3. Pictures.** For sprites:

```
sprite_sheet.py char.blend hero.png --actions idle,walk,attack --loop idle,walk --dirs 8 --view iso --cell 64 --height 46 --frames 8 --palette 16 --outline 1a1a2e --colour
```

One scale, one foot point on a whole pixel in all cells, hard edges, light in flat steps, a palette chosen over the entire sheet, and a JSON with frames, pivots, directions and speeds. Which size, how many frames, what to exaggerate at 48 pixels: `references/sprites.md`.
For other looks the picture is made by materials and compositor, which is outside this skill; the timing side of each is in `references/looks.md`.

**4. Look** at the size, distance and speed it will have. `preview.py twos.blend look.mp4 --loops 3`. A sprite is judged at 100 % and at the game's zoom, not at 800 %.

## Symptom, cause, repair

| You see | Because | Do |
|---|---|---|
| Stutters instead of steps | Camera or root on twos, or uneven holds in a steady walk | Camera on ones; `--hold 2` for steady things |
| Feet slide in steps | Body on twos, travel on ones | Root in the steps (default); in a game: advance the character on the same frames |
| Impact is lost | The frame of the hit was dropped | `--hold auto`, or `--on-ones 11-14` around the hit |
| Steps look like lag | Nothing says it is meant | Fewer pictures, stronger poses; one or two per action is better than twelve |
| Push breaks elbows | Joints already near the limit | `--push` lower; the script eases off near 130 degrees |
| Cartoon but dead | Push without snap | `--snap` first |
| Rubbery | Overshoot on everything | Overshoot 0.2 on heavy things, none on robots and stone |
| Sprite swims or trembles | Feet not on the same pixel, scale per frame, too many colours | `sprite_sheet.py`; fewer `--bands`, smaller palette |
| Sprite unreadable | Proportions of an adult at 40 pixels | Larger head, hands, feet and weapon (scale the bones), wider poses |

## Before you say it is done

- [ ] The style is written down as numbers, the same for all clips
- [ ] Contacts, hits and extremes are among the shown pictures
- [ ] Loops close, also with their holds
- [ ] Seen at final size and speed
- [ ] The person knows how to play it: frame rate, no interpolation between stepped keys (engines interpolate by default!)

## References

- `references/looks.md`: recipes for cartoon, anime, mixed-frame-rate films, stop motion, PS1, puppet, silhouettes; smears
- `references/sprites.md`: sizes, frames, directions, angles, palettes, mirroring, engine setup, HD-2D
- `references/blender-notes.md`: installing, versions, working in an open Blender
