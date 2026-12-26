# Springs

## Numbers

Swing is the root's own frequency; a chain hanging freely has at least its pendulum's: about 0.5 / √length in metres, so 1 Hz for 25 cm, 0.7 for 50 cm, 0.5 for a metre. Values below that make no sense for hanging things.

| | swing Hz | damp | weight | bones |
|---|---|---|---|---|
| Short hair, fringe | 3 to 4 | 0.4 | 0.4 | 2 |
| Hair to the shoulder | 2 | 0.35 | 0.7 | 3 to 4 |
| Long hair, open | 1.5 | 0.35 | 0.8 | 5 to 6 |
| Ponytail | 1.3 | 0.22 | 1 | 4 to 6 |
| Braid, rope | 1.1 | 0.2 | 1 | 5 to 7 |
| Rabbit ears / dog ears | 3 / 2.2 | 0.25 | 0.4 / 0.9 | 3 / 2 |
| Cat's tail (held by muscle) | 1.8 | 0.5 | 0.2 | 7 to 9 |
| Lizard's, dinosaur's tail | 0.8 | 0.6 | 0.2 | 6 to 10 |
| Skirt, short / long | 2.2 / 1.4 | 0.5 | 0.8 | 3 / 5 |
| Coat tails | 1.4 | 0.5 | 1 | 4 |
| Sword in its sheath, bag | 2.5 | 0.35 | 1 | 1 |
| Chain | 0.4 | 0.12 | 1 | one per link, or every second |
| Antenna | 4 to 6 | 0.08 | 0.1 | 3 |
| Belly, cheeks, other soft parts | 3 to 4 | 0.2 to 0.4 | 0.5 | 1; under clothing the lag stays below 2 cm |

## Laying out chains

- **Hair:** one chain per visible lock, eight to twelve for a head. The first joint sits *inside* the scalp where the lock leaves it. Hair cards: put the joints on the middle line of the cards; all cards of a lock share the chain.
- **Locks that stick out or stand up** are made stiff enough by the script to carry themselves. Better still: do not give them a chain.
- **Skirts:** 8 to 12 chains round the hips, evenly spaced, roots on the pelvis; the front and back ones exactly in the middle. Weights blend between neighbours, never between ring and leg. `--web --closed`.
- **Coats:** the same with a gap in front: `--web` without `--closed`. Collar and shoulders stay on the spine.
- **Tails:** the first two bones belong to the animator (`--chains` with the *third*). A tail has intention at the root.
- **Jiggle:** a single bone pointing out of the body, weights fading to nothing at its edge. Its tip is what swings: length 5 to 10 cm. Never on bones that carry something else.

## Order

1. Large before small: coat, then hair (which lies on the coat). Run the script once per group; it works on top of what is there.
2. After every run look at the depth into the body.
3. Vary the seedless way: groups with swing 1.4, 1.6, 1.75.

## In an engine instead

If the character is moved by the player, a baked clip swings only as the clip did: turning or stopping shows nothing. Then use the engine and give it the bones without keys:

| Engine | System | Same quantities there |
|---|---|---|
| VRM viewers | Spring bones | stiffness ≈ swing, drag ≈ damp, gravity power ≈ weight, hit radius ≈ margin, sphere and capsule colliders |
| Unity | Dynamic or magica-style bone components, cloth component | elasticity, damping, inert |
| Unreal | AnimDynamics, Kawaii-type nodes, Chaos Cloth, RigidBody node | spring constant, damping, limits per axis |
| Godot | SpringBoneSimulator3D, Skeleton modifiers | stiffness, drag, gravity |
| three.js | Own code, or the VRM library | |

A good mix: bake a *little* into idle and cut-scenes, simulate in play. Deliver the collision shapes too (`make_colliders.py` in `game-ready-characters`).
Names and features of these systems change; check the current documentation before writing settings down for someone.
