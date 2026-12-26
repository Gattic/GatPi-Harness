# Sources and credits

Scripts and guides are original. **No code and no text was copied.** This skill was planned after studying:

- **blender-skills** by arjun988 and contributors (MIT): its lists on cloth (pins, presets, baking targets), hair cards, rigid bodies and destruction set the topics. It has no scripts.
- **blender-procedural-animation-skill** by Remi Carbonne / Kailli (MIT): baking procedural motion to plain keys, and simulating in absolute time.

Methods from the literature, implemented anew: position-based dynamics (Müller and others, 2007) with an exact solve for the lengths of a chain; smooth skinning decomposition with rigid bones (Le and Deng, 2012); Voronoi fracture.
Blender's own cloth and rigid-body solvers do the simulations in `cloth_to_bones.py` and `break_apart.py`.

Tested with a VRoid character (sample file of pixiv's three-vrm, not included) and motion clips of mesh2motion (CC0, not included).
