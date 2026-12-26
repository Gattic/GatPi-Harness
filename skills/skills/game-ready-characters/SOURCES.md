# Sources and credits

Written after studying five open repositories. **No code and no text was copied from them**: scripts and guides are original.
What this skill owes to each, and the licence it is under:

- **GameRig** by Arminando (GPL-2.0, a game-oriented fork of Rigify): why generated rigs do not export well (split hierarchy, scaled deform bones, bendy bones),
  the idea of hanging each deform bone from the nearest deform bone above it, and limb segments as leaves. The implementation here is independent and works
  on the finished rig instead of changing the generator.
- **mesh2motion-app** (code MIT, base characters and animations CC0, some character variations CC-BY or CC-BY-SA): what a glTF needs to be accepted everywhere (joints under
  one root, rising key times, no tracks for missing joints).
- **conceptual-smooth-rigging** by gokayfem (no licence file, all rights reserved; studied for its ideas only): comparing the exported result with the source instead of trusting
  the export.
- **blender-procedural-animation-skill** by Remi Carbonne / Kailli (MIT): sampling the evaluated rig, keeping drivers alive while exchanging actions.
- **blender-skills** by arjun988 and contributors (MIT): its lists on levels of detail and collision shapes showed that both were missing here. `make_lods.py` and `make_colliders.py` were written for this skill; the rule to protect a person's open scene led to `live.py`.

Facts about formats and engines: Khronos glTF 2.0 specification, documentation of Unreal Engine, Unity and Godot, and user reports on the Unreal forums (2026).
Product names belong to their owners.
