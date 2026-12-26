# Speech

## The mouth of each sound

What `lipsync.py` uses (names as in its map file). Strengths are for ARKit shapes, in ordinary talk: a third of what the face can do.

| | Sounds | Mouth | May it be missed? |
|---|---|---|---|
| MBP | m b p | Lips shut, a little pressed | **Never** |
| FV | f v | Lower lip under the upper teeth | **Hardly** |
| U | oo, w | Small and forward | It starts early and spreads over its neighbours |
| O | oh, aw | Round, open | |
| CH | sh, ch, j | Forward, teeth near together | |
| AA | ah, a, eye (start) | Open, jaw down | Loudness decides how far |
| E | eh, ay (start) | Half open, a little wide | |
| I | ee, ih | Nearly shut, wide | Teeth are seen |
| S | s z | Teeth together, lips apart | The jaw must be up |
| TH | th | Tongue between the teeth | In quick talk: yes |
| L | l n t d | Ajar, tongue up | Yes: lips do what the neighbours want |
| R | r, er | A little round | Yes |
| K | k g ng h | Made in the throat | Yes: nothing to see |

Diphthongs are two mouths: "eye" goes from AA to I, "how" from AA to U, "boy" from O to I. The first is longer.

## Why not one pose per sound

"Boo" and "bee" begin with different mouths: in "boo" the lips are round *while* they are shut. Every sound pulls on jaw, rounding, spreading and closure separately, and lets the neighbours have what it does not need. This is what makes `lipsync.py` look like
one movement. If you correct by hand, keep the principle: **choose the accents, let the rest flow**. For a word like "wonderful": W, U(n), D barely, F shut on the teeth, L. Five things, not nine.

## Timing

- The mouth is there before the sound: 1 frame at 24 fps, 2 for big lip rounding. Never behind it.
- A closure lasts at least one whole frame. Two are better for a strong P or B; the script does this at any frame rate.
- Before the first word: breath in, lips part, 6 to 12 frames. After the last: the mouth stays for a moment, then closes. Not a snap to neutral.
- Pauses are open mouths, or a swallow, or a press of the lips: rarely the neutral.
- Loud is not only wider: brows, head and neck join in. Whisper: more lips, no jaw.

## Styles

| | `--open` | `--lips` | Also |
|---|---|---|---|
| Realistic, intimate | 0.7 | 0.8 | Asymmetry; one corner lazier |
| Game dialogue | 1.0 | 1.0 | Read at the distance of the camera |
| Shout | 1.4 | 1.1 | `mouthUpperUp`, brows; jaw moves the neck |
| Cartoon | 1.3 | 1.3 | On twos: `stepped.py` in `animation-styles`, mouth on ones |
| Anime | five vowels, no blending | | Vowel shapes only, held 2 to 3 frames, shut in between |
| Flat 2D mouths | table of 6 to 9 pictures | | Rhubarb's A to H and X, switched, never blended |

## Singing

Vowels are held: they carry the whole length, consonants stay short at the edges. The jaw opens with pitch and loudness, more than in speech. A breath before each phrase is *seen*: chest, neck, lips. The vibrato can be seen in jaw and throat, 5 to 6 times a second, very small.

## Other languages

Timings in IPA work directly (`--phones ipa`, chosen by itself); the Montreal aligner has models for many languages. The built-in text alignment is for English. Differences that show: French and German have rounded front vowels (ü, ö: like U with the tongue of I); Spanish and Italian vowels are pure, no glide at the end;
Japanese opens less and hardly rounds the u; Arabic and Hebrew have throat sounds that do not show. A line that is dubbed over an existing animation: change M, B, P, F, V and the big vowels, leave the rest.
