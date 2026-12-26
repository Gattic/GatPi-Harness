# Loops that bend

Skinning moves vertices and nothing else. A cylinder with one ring at the elbow can only break; with three it folds, with five it bends. `topology_audit.py` measures this; here is what to do about it.

## How many rings

The angle at a joint is shared by the rings inside the fold. Aim at 30 degrees or less per ring at the largest angle the character will really reach.

| Joint | Works up to | Rings in the fold | Where |
|---|---|---|---|
| Elbow, knee | 135 | 5 (3 for small or distant figures) | one exactly on the fold, two on each side; closer together on the inside |
| Finger joints | 95 | 3 | one on the joint, one on each side |
| Shoulder | 90 to 160 | 4 to 6 | round the deltoid and down into the armpit, not round the arm's end |
| Hip | 100 | 4 | from the crotch up and out to the hip bone: a V, not a horizontal ring |
| Wrist, ankle | 60 | 2 to 3 | |
| Neck | 60 | 3 to 4 | tilted: lower at the front |
| Spine | 40 per section | 1 every 5 to 8 cm | |
| Jaw, mouth, eyes | | closed loops *round* the opening, 4 to 8 deep | see below |

## Direction

- Rings lie across the limb, at right angles to the bone. Diagonal edges make the fold jagged: the `diagonal` figure should stay under about a third.
- Poles (vertices with three, five or more edges) belong where nothing moves: the middle of the upper arm, the flat of the back, beside the knee, never in the crease.
- Hinge joints like an extra pair of edges on the *outside* (kneecap, elbow tip), so that the point stays when it bends.
- Triangles are fine in game meshes, if they were cut from quads that ran correctly. Turn the diagonal in the crease so that it runs along the fold.
- Face: rings round eyes and mouth, a loop from the nose wing round the mouth (the smile fold), and enough rows on the forehead for the brow. Without these no shape key looks like a muscle (`facial-animation`).

## If the mesh has no loops

| Situation | Do |
|---|---|
| Not yet rigged, own mesh | Add rings: loop cut at the joint, one on each side. Ten minutes |
| Scan, sculpt, generated mesh | Retopology. Automatic remeshers make even quads but do not know elbows: guide them with curves round the joints, or cut the rings in afterwards |
| The mesh is given and must stay | Subdivide *only* the joint regions (it doubles the rings), smooth the new vertices onto the old surface, copy the weights |
| Nothing may change | Smaller angles in the clips, camera further away, sleeves and pads over the joint, correctives (`references/correctives.md`). And say what it will look like |
| Clothing over it | The body under it can be deleted; the sleeve needs its own rings |

## Other findings

- **Loose vertices, open edges, edges with three faces:** automatic weighting fails or bleeds there. Merge by distance (a ten-thousandth of the height), delete inner faces.
- **Faces with more than four corners** on a joint are cut differently by every program. Cut them yourself.
- **No loop in the middle of the body:** left and right cannot be weighted equally, and mirrored weights tear at the breastbone.
- **Two layers** (shirt on skin): the same density and the same weights, or delete the hidden one.
