# Sources and credits

Written after studying five open repositories. **No code and no text was copied from them**: scripts and guides are original.
What this skill owes to each, and the licence it is under:

- **mesh2motion-app** (code MIT, animation library CC0): transfer in world space with rest-pose alignment, scaling travel by hip height, a retarget at rest
  that must change nothing, and several faults worth avoiding (one frame of phase shift when sampling, scale left in rest matrices, mirroring by fixed quaternion
  signs). Its CC0 clips were the test material; none are included.
- **conceptual-smooth-rigging** by gokayfem (no licence file, all rights reserved; studied for its ideas only): contact frames, drift of baked contacts between keys, lowering
  the hips to calm the knees.
- **blender-procedural-animation-skill** by Remi Carbonne / Kailli (MIT): locking the ball and not the ankle, knees that pop near full extension, testing on several
  proportions.
- **GameRig** by Arminando (GPL-2.0): clean root and deform hierarchy as the thing motion is written to.
- **blender-skills** by arjun988 and contributors (MIT): the rule to protect a person's open Blender scene, which led to `live.py`. Its code and text were not used.

Product names belong to their owners and are used only to say what files the scripts were made for.
