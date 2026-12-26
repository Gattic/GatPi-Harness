# Engines

Checked against vendor documentation in late 2026 where marked (doc); the rest is common practice. Import dialogs change with versions: if a name does not
match, search the current documentation.

## Units and axes

| | Unit | Up | Characters face | Blender: metres, Z up, facing -Y |
|---|---|---|---|---|
| glTF | metre | +Y | +Z | The exporter converts |
| Unreal | centimetre | +Z | See below | Convert, once |
| Unity | metre | +Y | +Z | FBX importer converts; "Bake Axis Conversion" removes the 90 degree turn on the object |
| Godot | metre | +Y | +Z for rigs (doc), -Z for cameras | glTF |
| three.js | metre by habit | +Y | +Z by habit | glTF |

## Unreal

**The extra root and the factor of 100.** Blender's FBX exporter writes the armature *object* as a node. In a metre scene that node carries scale 100. Unreal turns it into a bone
above your root. Two things together avoid it: the file is in centimetres (scene unit scale 0.01 *and* geometry scaled up by 100), and the armature object is called exactly `Armature`,
which the exporter leaves out. `--unreal` does both. What it does was confirmed by reading the FBX: without it a node `..._game` with scaling 100, with it `root` at the top and every joint
at scale 1. Reports by users on 5.8 agree. Naming alone is not enough: the unit is then still wrong inside the clips.

- **Influences:** 4 or 8 by platform. "Unlimited" is a project setting, with a practical maximum of 12 (doc). Set a limit per mesh rather than importing 12 by accident.
- **Joints per section:** 8-bit indices up to 256; beyond that 16-bit support has to be switched on (doc). Mobile targets lower.
- **glTF import** (Interchange) was reported to cut to 4 influences in 2026. If 8 matter, use FBX and look at the result.
- **Root motion** is read from the *root bone*. Bone at the origin in frame 0, no rotation offset, travel only. Switch on "Enable Root Motion" per clip.
- **Skeleton sharing:** same names and hierarchy, not necessarily the same proportions. Set translation retargeting to "Skeleton" for everything except root, pelvis and IK bones.
- **IK Retargeter:** make retarget poses equal first. `motion-retargeting` explains what it needs.
- **IK bones** (`ik_foot_root`, `ik_hand_gun`...) in Epic's skeletons are helpers, animated to follow feet and hands. Add them only if the project uses Epic's animation blueprints.
- **Forward:** compare with the engine's own mannequin in the same view. Turn the mesh component by 90 degrees in the character blueprint if needed; everybody does.
- **Morphs:** "Import Morph Targets" on. Correctives: baked curves come along, or use a Pose Driver on the joint.
- Import at the clip's own rate; a wrong rate shifts keys and is seen as a stutter at contacts.

## Unity

- **Humanoid** needs at least 15 bones mapped and a T-pose in the avatar. It stores motion as muscles, so exact angles are not kept: feet and hands may be off by a centimetre. Use *Foot IK* for
  locomotion. Joint translation is dropped unless "Translation DoF" is on, and then only for chest, neck, shoulders and thighs (doc).
- **Generic** keeps clips exactly. Right for creatures, and for humans that share nothing. Choose the root node by hand.
- **Skin weights:** default 4 bones per vertex, up to 32 with Custom (doc), *and* the quality settings may lower it.
- **Loops:** "Loop Time" plus the "loop match" lights. "Bake Into Pose" on Y and rotation for in-place locomotion.
- **Scale:** the file's scale factor should give 1. Scale 100 on the armature object means exported with unapplied units: "FBX All" in Blender's scale options, or use `make_game_rig.py`, which has nothing left to
  scale.
- "Optimize Game Objects" removes joint transforms. List the sockets you need as exposed.
- Animation compression "Optimal" is fine; lower the rotation error to 0.1 for hands on props.

## Godot 4

- glTF is the first choice. Animation names that begin or end with `loop` or `cycle` are imported looping (doc).
- For shared animations: BoneMap on `SkeletonProfileHumanoid` in the import dialog. The profile wants a T-pose facing +Z, +Y towards the child, and +X bending like a muscle (doc). "Overwrite Axis" makes rests equal between
  characters; "Fix Silhouette" helps with A-poses but cannot repair roll (doc).
- "Unimportant positions" removed (default): stretch and sliding joints are lost (doc). Keep it off for creatures.
- Root motion: `AnimationTree` with the root motion track set to the root bone.

## three.js and Babylon

- `GLTFLoader`, then one `AnimationMixer` per character, `mixer.clipAction(clip)`. The loop jumps from last key to first: the last pose must equal the first.
- Several characters from one file: `SkeletonUtils.clone`, not `.clone()`, or they share one skeleton.
- Vanishing at the edge of the picture: bounds come from the rest pose. `frustumCulled = false`, or larger bounds.
- 4 influences. Morph targets: many in the file, few active.
- Update the mixer with real elapsed time, clamped (0.1 s at most), or it jumps after changing browser tabs.
- Cross-fades: `play` the new one, then `crossFadeFrom(old, 0.2)`, and for gaits set the same phase first.
- Compress with `gltf-transform`: resample, prune, dedup, then meshopt or Draco. Viewers need the decoder. Check the file *before* compression.

## Rules for all

- Import with nothing else in the scene, next to a cube of one metre.
- One clip at first. A problem in one clip is easier than in thirty.
- Read the import log. "Bones not in bind pose", "no smoothing group", "more than N influences" are all real.
