# Sources and credits

Written after studying five open repositories. **No code and no text was copied from them**: scripts and guides are original.
What this skill owes to each, and the licence it is under:

- **mesh2motion-app** (code MIT, base characters and animations CC0, some character variations CC-BY or CC-BY-SA): solving weights in
  the browser by nearest bone with smoothing per body region, and what goes wrong when bones are classified by parts of words.
  Its characters were the test bodies for the figures in this skill.
- **conceptual-smooth-rigging** by gokayfem (no licence file, all rights reserved; studied for its ideas only): telling rest-mesh faults
  from weight faults from pose strain, holding back poses that were not used for fitting, comparing foreshortening with real thinning.
- **GameRig** by Arminando (GPL-2.0): why bendy bones and scaled deform bones do not survive export.
- **blender-procedural-animation-skill** by Remi Carbonne / Kailli (MIT): judging deformation on consecutive, cropped frames.
- **blender-skills** by arjun988 and contributors (MIT): that topology for deformation deserves its own check, with a list of regions (elbow, knee, shoulder, mouth, eyes). `topology_audit.py` and the guide on loops were written for this skill.

Methods with a name: heat weighting after Baran and Popovic (2007), dual-quaternion skinning after Kavan and others (2007),
pose-space deformation after Lewis and others (2000).
