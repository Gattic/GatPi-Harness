# Looks, as numbers

Names of films and games below are how people ask for a look. Take the decisions behind it, not the characters.

## Feature cartoon

`--snap 0.6 --push 1.3 --overshoot 0.5 --anticipate 0.5`, on ones, fast parts perhaps on auto.
Clear pose, 6 to 12 frames of anticipation, 2 to 4 frames of action, overshoot, settle with an ease of 8 to 12 frames, a *moving* hold (breath, 1 to 2 % of drift). One accent per second. Squash and stretch on the volume: keep length × width constant, 10 to 30 %, only on the
frames of highest speed and of contact. Scale does not export to every engine: use correctives or a spine that bends and shortens.

## Graphic films with mixed frame rates ("on twos", Spider-Verse, Arcane, Puss in Boots 2)

Body `--hold auto` with 10 to 14 pictures a second, camera on ones, background on ones, effects on twos or drawn. Heroes in panic on ones, when they are sure of themselves on twos, or the reverse; decide what it *means*.
No motion blur. Fast frames: smear or doubled limbs instead. Offset two characters by one frame, so that they do not change at the same moment.

## Anime, limited

`--snap 1.1 --push 1.15 --anticipate 0.3`, then `--hold auto --poses` about 8 a second `--max 6`, hair and cloth free (`--smooth`).
Long anticipation (12 to 20 frames), action in 1 to 3 pictures, impact frame (white or inverted, 1 to 2 frames), a freeze of 3 to 6 frames, long hold of the end pose, hair and coat still falling. Mouth: vowel shapes only. The camera does much of the moving: pushes and shakes over a still figure.
Attacks in games: do not step the *root*, or movement feels broken; step the pose layer.

## Stop motion, clay, puppets

`--hold 2 --rough 0.4` (0.8 for a clumsy one). 12 pictures a second exactly, the camera too. No ease that is too perfect, no motion blur, no springs on hair: it is replaced per picture. Shadows and light flicker very slightly (1 to 2 %, once per picture). Surfaces change a little per picture ("boil"): noise in the shader with the frame number divided by 2 as seed.
Faces: exchange of whole mouths and brows, no blending: keys with constant interpolation.

## PS1 and early 3D

15 pictures a second, `--hold 2` at 30 fps. Poses rounded: joints jump by whole degrees. Vertices snap to a coarse grid on screen (shader), textures bend, no filtering, 300 to 800 triangles, one bone per vertex (rigid parts, visible seams at joints are right).
Clips are short: idle 8 to 16 pictures, walk 8, attack 6 to 10. `make_game_rig.py --influences 1` (`game-ready-characters`) gives the weights of the time.

## Puppet, paper, marionette

`--preset puppet`: hardly any bend in the body, large turns from few joints, everything hangs from a point. For paper: turn only about the axis towards the camera; front and side are two drawings that are exchanged.

## Silhouette, shadow play

All acting in profile, hands away from the body, one figure per plane, holds of 12 frames and more. `shot_check.py` (camera-and-staging) and a black material in `preview.py` show at once what does not read.

## Small and far (strategy, mobile)

`--push 1.4 --snap 0.5`, hands and heads bigger, idle that moves the whole outline (sway, not breath). Test at the final number of pixels.

## Smears and doubles

When a limb moves more than its own width per frame, the eye loses it. Ways to help it over, cheapest first:

1. Put the fast stretch on ones.
2. A trail: a flat strip between the last two positions of the blade, visible for 2 to 3 frames. In an engine a ribbon.
3. A smear: for **one** frame stretch the limb or weapon along its path (scale the bone 1.3 to 2 along, 0.7 across), back on the next.
4. A double: a copy of the limb at the last position, one frame, half transparent or drawn.

A smear that one notices is too long.
