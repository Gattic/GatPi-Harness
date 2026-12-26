# Breaking things

## How materials break

| | Pieces | Flight | Sound of the motion |
|---|---|---|---|
| Glass, pane | 40 to 120, long thin triangles round the hit, large at the edge | Falls straight, hardly any push | All at once within 2 frames; edge pieces hang 5 to 10 frames |
| Concrete, stone | 20 to 60 blocks, dust between | Heavy, low, rolls little | Cracks 3 to 6 frames, then falls |
| Brick wall | Along the joints: model the bricks | Upper rows lean and go together | From the hit upwards, 10 to 20 frames |
| Wood | 6 to 15 long splinters along the grain | Light, tumbles | Bends first, then snaps |
| Pottery | 8 to 20 curved shells (give the pot a wall!) | Bounces once | |
| Ice | Like glass, thicker | Slides far | |
| Metal | Does not break: bends, bursts at seams | | |

`break_apart.py` makes compact pieces (every piece is what lies nearest to its own seed). For wood add `--grain z:4`: splinters about four times as long as they are thick along that axis. For bricks and panels break by hand into objects and use `--objects`.

## Staging

1. **Before:** a frame or two of nothing at the hit. Then the break, on one frame.
2. The first 6 frames decide. Pieces fly from the hit, fastest at the centre; `--push` 2 to 4 m/s for a kick, 6 to 10 for a hammer or car, 15 and more for an explosion.
3. **Not everything breaks.** What stays standing gives the scale. Break only the part that is hit; the rest is a second, whole object.
4. Large pieces last. Small ones first and furthest.
5. Rest: after 2 to 3 seconds nothing moves. `--settle` eases the last quarter to a stop; then the game can swap the mesh for a still one.
6. Dust, splinters and sparks are particles or cards in the engine; they hide the frame of the swap from whole to broken. Tell the person which frame it is (frame 1 to 2).

## For a game

- Whole object and broken object are two files. Swap on the frame of the hit, same transform.
- 20 to 60 pieces, 10 to 40 triangles each. Each is a bone: 250 is the end for one draw call in many engines.
- The faces inside have their own material slot (`Name_inside`): plain, darker, tiled by world position, because they have no texture coordinates of their own.
- If the player should be able to push the pieces, use the engine's fracture system and take only the pieces from here.
- Pieces that never move share one bone: cheap ruins.

## Traps

- The object must be closed. A wall that is a single plane: give it thickness first.
- Pieces that overlap at frame 1 explode. The script cuts exactly; pieces from other tools often overlap: shrink them by a thousandth.
- Mass follows volume. Splinters under a hundredth of the largest piece tremble: fewer pieces.
- A floor needs thickness as well (a box, not a plane), or fast pieces fall through.
