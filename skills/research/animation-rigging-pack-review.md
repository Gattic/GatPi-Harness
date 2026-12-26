# Animation and rigging pack — source review and integration record

Date: 2026-12-26. Scope: one archive of eleven skills, written by this pack's owner, reviewed file by
file and integrated into the catalog. Machine-readable file ledger:
`research/animation-rigging-pack-provenance.json`.

## Source

| Field | Value |
|---|---|
| Archive | `animation-rigging-skills.zip`, SHA-256 `f7e72dee165362880217ba09017269190aa30457af58e1aaa31fe8e848830a34` |
| Contents | 192 files in 11 skill directories: 11 `SKILL.md`, 11 `SOURCES.md`, 47 reference documents, 110 scripts (55 of them five helper modules copied into every skill) and 13 example files |
| Author and licence | The owner of this pack. Contributed under the pack's MIT licence; **not third-party material**, so no skill carries a third-party notice for it |
| Inspection | Every archive member enumerated and hashed. The extracted tree supplied beside the archive was byte-identical to it |
| Stated target | Blender 5.3 and 4.5, as run by the author |

Each skill keeps its `SOURCES.md`. Those files credit the open repositories the author studied
(for example GameRig, mesh2motion-app and blender-procedural-animation-skill) and state that
**no code and no text was copied from them**. This review took that statement as the author's and
did not compare the scripts against those repositories. `SOURCES.md` names repositories without
links, so the catalog entries carry no `source_inspiration` URLs for the pack.

## Script review

All 110 scripts were searched and the hits read.

| Concern | Finding |
|---|---|
| Network access | None |
| `eval` / `exec` | None |
| Process spawning | `preview.py` and `beside.py` call `ffmpeg` and `ffprobe` from the PATH. `live.py` starts a second, windowless Blender on a copy of the open scene. `ship_check.py` runs the checkers of the neighbouring skills, each in its own Blender or Python |
| File deletion | `preview.py` and `beside.py` remove the temporary frame folders and list files they created. Nothing else is deleted |
| Session reset | `bl.open_file()` opens the input with `open_mainfile` or resets to an empty scene before an import, and `demo_machines.py` resets before building its examples. Every script therefore replaces the scene it runs in: run it headless on files, or through `live.py` from an open session |
| Preferences and add-ons | `bl.py` and `make_game_rig.py` enable Blender's bundled FBX and BVH importers for the running session. No script saves user preferences |
| Writes | Only to the output paths given on the command line, to temporary folders, and by `live.py` to a job folder beside its copy of the scene |

`rig_ui.py` is embedded into the built rig file as a registered text for the sidebar panel. Blender
runs it only when "Auto Run Python Scripts" is on; the rig itself needs no Python.

## Coverage decisions

| Pack skill | Decision |
|---|---|
| `character-rigging`, `skin-deformation`, `character-animation`, `motion-retargeting` | Added. Together they replace `rigging-animation-retarget`, which is retired (below) |
| `facial-animation` | Added beside `facial-blendshape-rigging`: that skill creates and names shape sets, this one makes a finished face speak, blink and look, and audits shapes for speech |
| `secondary-motion` | Added beside `physics-simulation-baking` (caches for rendering, liquids, smoke) and `hair-groom-cards` (the groom): this one ends in keyed bones for an engine |
| `mechanical-rigging` | Added beside `mechanical-animation-kinematics` (derivations, ratios and proof): this one builds the rig |
| `animation-styles` | Added beside `stylized-npr-rendering` (shading and outlines): this one styles timing and frames, and renders sprite sheets |
| `camera-and-staging` | Added beside `video-storyboard-shotlist` (preproduction documents) and `blender-cinematic-video-pipeline` (a whole authored film): this one places and checks cameras in an animated scene |
| `game-ready-characters` | Added, narrowed to skinned characters. Static props stay with `realtime-asset-optimization` and `game-engine-asset-export` |
| `character-production` | Added, narrowed to the brief, the clip list and the ship verdict. Its routing table became the animated-character playbook in `task-skill-router/references/3d-asset-playbooks.md`, because routing belongs to the router |

Skill names are the pack's own, so its 107 references between skills needed no remapping. The body of
each `SKILL.md` is kept unchanged as `references/<skill>-guide.md` under a provenance line; the
generated entrypoint routes to it.

### Retirement of `rigging-animation-retarget`

The owner decided to retire it into the four focused skills. From its EL4CTEO files:

| File | Outcome |
|---|---|
| `rigify_build.py`, `rig_check.py`, `_bpyx.py`, the rigging guide | Moved to `character-rigging` (the guide as `references/rigify-pipeline-guide.md`), with `THIRD_PARTY_NOTICES.md`. The pack has no Rigify generator or engine-profile check of its own |
| `bind_mesh.py`, `stress_poses.py` | Retired for `skin-deformation` (`bind_mesh.py`, `rom_test.py`) |
| `retarget.py`, `loop_check.py`, the animation guide | Retired for `motion-retargeting` (`retarget.py`) and `character-animation` (`anim_probe.py --loop`) |
| `bake_action.py` | Retired for `game-ready-characters` (`make_game_rig.py`) |
| `tests/blender/test_animation.py` | Retired with the scripts it covered. `test_rigging.py` now binds with the pack's script and bakes Rigify motion through `make_game_rig.py` |

`rig_check.py --fix` imported its weight clean-up from the retired `bind_mesh.py`; the three operator
calls are now inline. Guides of six other skills named the retired skill or its scripts and were
pointed at the new owners. All of this is recorded per file in
`research/blender-skills-provenance.json` under the tags `retired-scripts-replaced` and
`pack-section-added`, with the retired files listed under `retired`.

## Measured behaviour on the harness-pinned Blender

Blender 5.1.2 (build `ec6e62d40fa9`, Python 3.13.9, Linux x64), one laptop. Every command-line
script was run in its own background Blender, as the guides call it, on generated characters, faces
and machines.

| Tree | In-Blender tests for the pack | Passed | Failed |
|---|---:|---:|---:|
| Scripts as received, this pack's tests | 27 | 22 | 5 |
| This pack | 27 | 27 | 0 |

Both rows are runs of `tests/blender/test_pack_*.py`; for the first, the received scripts were laid
over a scratch copy of the pack. The five failures are the first five causes below, one test each.
That run predates the helper's check that no script writes `__pycache__` (cause 6); with the check,
every test that runs a received script fails on it. Whole suite with the EL4CTEO tests: 102 passed,
0 failed, 1 skipped of 103.

Changes made to the received scripts, each recorded in the ledger with a change tag:

1. `bonemap.py` (all 11 copies): run by itself it stopped with `ModuleNotFoundError: No module named 'bl'`. It now puts its own folder on the import path.
2. `preview.py` (all 11 copies): required `libx264`. On an ffmpeg with only `libopenh264` it stopped with `CalledProcessError`. It now asks ffmpeg which H.264 encoder it has.
3. `gait.py`: `KeyError` on the fist control for a skeleton without fingers. Fist controls are keyed only where they exist.
4. `build_control_rig.py` (3 copies): a twist bone inside the chain (forearm, forearm twist, hand; DAZ-style skeletons and Rigify deform chains) was driven from its own child. Result: a dependency cycle, 40 of 45 rig checks, FK/IK snaps 7 to 10 degrees off. The roll is now read from a hidden copy of the joint that hangs from the limb's target; 45 of 45.
5. `bind_mesh.py`: Blender's heat solver has absolute tolerances. A figure of millimetres got exactly one bone per vertex; one of kilometres had 8.6 % of its vertices left empty. Weights are now computed at the size of a person and the armature is put back. The retired EL4CTEO bind script had the same repair, which is why this was looked for.
6. 79 script copies import a neighbouring module (`bl`, `bonemap`, `feet` and others). Run from an installed skill directory, each left a `__pycache__` there; skill directories are installed and compared by digest. They now set `sys.dont_write_bytecode` before the import. `live.py` is imported by the open session itself, so the entrypoints say to set the flag there first.

## Limits and what is not claimed

- **NOT TESTED:** Blender 4.5, 5.2 and 5.3 (the author's statements only); any engine import; a
  Blender session with a window for `live.py`; characters with real topology, real faces, recorded
  speech or motion capture. Fixtures are generated voxel bodies, a sphere with shape keys and the
  pack's own demo machines.
- On a generated Rigify control rig the recogniser finds no head and `anim_probe.py` stops with a
  `KeyError`. The route that works was measured instead: extract the game skeleton, then probe it.
- `ship_check.py` needs the neighbouring skills installed beside `character-production`. Skills
  install one directory at a time, so a partial install gives a verdict with named gaps.
- Routing between the new skills and their neighbours is designed in the catalog and in each
  evaluation suite; no evaluation case was run against a model.
- The figures quoted in the guides (for example joint errors on seven open-licence characters) are
  the author's measurements and were not reproduced here.
