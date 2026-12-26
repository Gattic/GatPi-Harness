# Sources and credits

Scripts and guides are original. **No code and no text was copied.** This skill was planned after studying:

- **blender-skills** by arjun988 and contributors (MIT): its lists for facial topology, blendshapes, eyes and stylised faces set topics to cover. It has no scripts.
- **blender-procedural-animation-skill** by Remi Carbonne / Kailli (MIT): lip sync and looks as data that is baked to keys, and faces that play during holds.
- **mesh2motion-app** and **conceptual-smooth-rigging**: measuring the finished mesh instead of trusting the settings.

Ideas from research, implemented anew: dominance functions for coarticulation (Cohen and Massaro, 1993); the relation between size and duration of saccades (Bahill and others, 1975); segmental Viterbi alignment, as in every speech aligner.
Shape names: Apple ARKit's blend shape locations, Oculus viseme names, VRM expressions. Product names belong to their owners. The sounds follow ARPAbet as used by the CMU Pronouncing Dictionary, which is not included.

Tested with a face-capture head (52 shapes, from the examples of three.js) and a VRoid character (sample file of pixiv's three-vrm). Neither is included. `assets/example_line.json` was made with the free synthesiser eSpeak NG.
