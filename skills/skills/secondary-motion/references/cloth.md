# Cloth

## The mesh

- Square faces of even size, 1.5 to 3 cm for clothing, 5 for a flag. Triangles and long faces fold along their edges.
- One layer, no thickness. Add thickness after the simulation, or model the back side and let it share the weights.
- At rest it touches nothing: a gap of about 1 % of the figure to the body. What starts inside is shot out.
- Real size. A 1.7 m person and gravity 9.81 fit each other; at a scale of 100 the cloth moves in slow motion.

## Fabric

Starting values in `cloth_to_bones.py --cloth`. Heavier *and* stiffer against bending is what makes it look thick.

| | Falls | Folds | For |
|---|---|---|---|
| silk | slowly, floats | many, small, soft | veils, scarves, light dresses |
| cotton | normally | medium | shirts, skirts, capes |
| wool | heavy | few, round | coats, blankets |
| denim | heavy | few, sharp | trousers, bags |
| leather | hardly | almost none | armour skirts, straps |
| rubber | bounces | none | costumes, tentacles |

If it looks like crumpled paper: more resistance to bending, or larger faces. If like a plastic sheet: less.

## Pins

What is held must be held *completely* (weight 1), what falls not at all, with a fade of two or three rows between. Pin along the line where it is sewn: shoulders for a cape, waist for a skirt. For armour plates on cloth: pins on the plate's vertices, plate rigid on the bone.

## Collision

- The body only, without fingers, hair and eyes. Where legs and body squeeze the cloth (crotch, armpit) nothing helps but a simpler collision body: a copy of the mesh, a little thinner there, sleeves off.
- Friction holds a cape on the shoulders.
- Self-collision costs a lot and is seldom needed for games; layers that lie on each other are better one mesh.
- Fast motion (more than a hand's width a frame) goes through anything: raise the quality steps, or simulate the clip at half speed and speed it up.

## Several layers

From inside to outside, each finished before the next: shirt on body, coat on both. Each becomes its own set of bones, or the inner ones simply follow the body's weights.

## Loops

A simulation does not repeat by itself. `--loop N` blends the last N frames into the beginning. Better material for that: simulate two laps of the clip and take the second (`--range`), when the cloth has forgotten its start. A cape needs 1 to 2 seconds for that.

## How many bones

| | bones | |
|---|---|---|
| Cape, walking | 6 to 12 | |
| Cape, fighting | 16 to 24 | |
| Skirt | 12 to 20 | compare with `spring_bones.py --web`, which is cheaper to change |
| Flag | 8 to 16 | |
| Long dress | 24 to 40 | |

Every clip of a character needs the *same* cloth bones. So fit them once on the most violent clip, and for the others run the script with the bones of the first as `spring_bones.py` chains, or fit all clips laid one after another on one timeline and cut the result: the second is better.

## When not to simulate

Tight clothing (skin it with the body's weights), things seen for two seconds, anything the director wants to *pose*. A cape that blows heroically in the final image is animated by hand.
