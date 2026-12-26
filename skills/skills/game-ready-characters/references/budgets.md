# Budgets

Orders of magnitude, not rules. Measure on the slowest device that counts. In most projects *draw calls and overdraw* come before joints.

## Joints

| Use | Joints | Composed of |
|---|---|---|
| Crowd, distant, mobile web | 20 to 30 | Hands as one joint, 2 spine joints |
| Standard with fingers | 55 to 75 | 22 body, 30 fingers, 4 to 8 twist |
| Hero | 100 to 200 | plus face, cloth, helpers |
| Hero with a joint-based face | 250 and up | |

- Every *exported* joint costs, moving or not. Leaf ends, unused sockets and IK helpers add up.
- Level of detail: drop fingertips and twist first, then fingers, then face, then half the spine. That only works if the leaves *are* leaves, which is why twist segments branch off instead of standing inside the chain.
- WebGL without joint textures has uniform limits around 60 joints on old mobiles; three.js uses textures and has no such limit.

## Influences

4 is enough for bodies. 8 helps in shoulders, hips and faces seen close. Do it in this order: good weights at 4, look, then 8 for the parts that need it (separate mesh section).
Cutting is lossy: `make_game_rig.py` measures how much.

## Vertices

The count that matters is the engine's: a vertex splits at every UV seam, hard edge and material border. A character of 20 000 in Blender easily has 30 000. Fewer materials (1 to 3) help more than fewer triangles.

## Animation size

`joints x channels x keys x bytes`. A 65-joint character at 30 fps, rotation only, 16 bytes: about 31 kB per second raw, and with positions and scales more than twice that.

- Only rotations, plus translation on root and pelvis. No scale tracks.
- Remove constant tracks *in the build*, never by leaving channels unkeyed in Blender.
- Key reduction with an error bound in the *hand's position*, not per joint: 0.1 degree at the shoulder is 1 mm at the fingers, 0.1 degree at the finger is nothing.
- 30 fps is enough for bodies. Hits keep their peak better at 60, or with keys placed exactly on the contact.
- glTF: quantise rotations to 16 bit, then meshopt.

## Morph targets

Each costs 12 bytes for position and 12 for normals per *affected* vertex if stored sparsely, per vertex if not. 52 face shapes on a 10 000-vertex head are 12 MB raw. Separate the head from the body, and use sparse accessors or compression.

## Sockets

- A real bone per socket, no weight: `socket_hand_r`, `socket_back`. Under the bone it moves with, axes in the prop's direction.
- Props have their pivot at the grip and the same axes as the socket. Then attaching is identity, for all props.
- `check_glb.py` lists end joints that move nothing. Sockets are among them: intended.

## Physics

- 12 to 16 bodies for a ragdoll: pelvis, 2 spine, head, upper and lower limbs, hands and feet optional. Capsules that do not touch at rest.
- Limits from the range the rig really has. An elbow bends in one direction.
- Joint scale other than 1 breaks nearly every physics setup.
- Cloth and hair chains: 3 to 5 joints, first one fixed.

## Textures

One set per material (base colour, normal, packed occlusion/roughness/metal). 2K for a main character on desktop, 1K on mobile, and half for everything seen from afar. KTX2 for the web.

## Delivery folder

```
character/
  char.glb | char.fbx        mesh + skeleton + (optional) clips
  clips/*.fbx                if the engine wants them separate
  textures/
  clips.md                   table: name, seconds, loop, speed, events
  README.md                  units, facing, frame rate, joints, licence of everything that came from elsewhere
source/
  rig.blend                  the production file, with the command that built the export
```
