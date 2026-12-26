# 3D asset playbooks

Provenance: adapted from `skills/blender-workflow-recipes/SKILL.md` of [EL4CTEO/blender-skills](https://github.com/EL4CTEO/blender-skills) at commit `1a1cc6c` (MIT, Copyright (c) 2026 EL4CTEO; notice in `../THIRD_PARTY_NOTICES.md`). Skill names and links were remapped to this pack; `scripts/` and `assets/` paths are relative to this skill's directory. Upstream targets Blender 5.2 LTS+ and verified its scripts on 5.3: read `procedural-3d-blender/references/version-compatibility.md` before relying on a 5.2+ API on an older build.

`S` = the skills folder. Every `.py` runs headless via `python S/procedural-3d-blender/scripts/run_in_blender.py --blend F.blend S/<skill>/scripts/<x>.py -- ...`, or live via MCP import + `run()` (see `procedural-3d-blender`). **Gate** = stop and fix before continuing. Save after every stage (`--save`).

## 1. Game prop, mid-poly (fast, no bake)
1. Blockout at real scale (`3d-modeling-topology`). Gate: `ob.dimensions` vs reference.
2. UV the blockout **before** beveling (the Bevel/Boolean modifiers carry UVs): `uv_pack.py --objects SM_X --method seams --seams-from-sharp 60` → `texel_density.py --res 2048 --set 512`
3. `apply_stack.py --objects SM_X --preset midpoly [--cutters ...]` (keep it live; `--apply --triangulate` only on the export copy)
4. Materials: `build_pbr_material.py --preset ...` or tiling/trim textures.
5. Gate: `qa_check.py --objects SM_X --profile game` passes, plus `look` (angles, material + wireframe).
6. `mesh_stats.py --budget <platform>` → `make_lods.py --objects SM_X --rename`
7. `export_asset.py --preset <engine> --objects SM_X_LOD0 SM_X_LOD1 ...` Gate: re-import dims / GLB summary.

## 2. Game prop, high → low baked (hero quality)
1. High poly: hardsurface `--preset subd` or sculpt (`sculpt_ops.py`), named `X_high`.
2. Low: `auto_retopo.py --objects X_high --tris N --method planar|decimate|quadriflow`, or manual. Rename it `SM_X`.
3. `uv_pack.py --objects SM_X --method seams --seams-from-sharp 60 --margin-px 16`
4. Gate: `qa_check.py` on `SM_X` (game) **and** `X_high` (render profile, no inverted parts).
5. `bake_maps.py --low SM_X --high X_high --maps normal ao curvature id --pack-orm [--directx for Unreal]`
6. `build_pbr_material.py --name M_X --textures //textures --objects SM_X`. Wear/grime: `smart_material.py --curvature-map //textures/T_X_CURV.png --ao-map //textures/T_X_AO.png --wear 0.4 --grime 0.4`, then self-bake (`bake_maps.py --low SM_X --maps basecolor roughness metallic`) (`pbr-material-lookdev`).
7. Gate: `look` in material shading (no seams/waviness), then steps 6–7 of recipe 1.

## 3. Game character (sculpt or AI mesh → animated export)
1. Source mesh (sculpt / `generate_3d` / scan) at real height, facing -Y, feet on Z=0. Run `qa_check.py --profile render`.
2. `auto_retopo.py --method quadriflow --tris 20000` (or manual retopo for heroes, keeping the edge flow rules). `uv_pack.py --method min_stretch`.
3. `bake_maps.py --low Body --high Body_src --maps normal ao basecolor` (basecolor via emission override if the source has colors/materials).
4. `rigify_build.py --add basic_human --fit Body` → place joints (look xray) → `--metarig META_Body --generate`
5. Bind with `skin-deformation`: `bind_mesh.py in.blend bound.blend --armature RIG_Body --mesh Body`, then pose the controls to extremes and `look`. Gate: no collapse at the elbows/knees/shoulders. Fix weights.
6. `rigify_build.py --rig RIG_Body --game-skeleton` → `rig_check.py --armature GAME_RIG_Body --profile unity|unreal`
6b. Clothes and hair: `garment.py --body Body --group Torso --name Shirt --hide-body --morphs` (`character-garment-fitting`), `groom.py --surface Head --mask Scalp` → `--cards Hair` for engines (`hair-groom-cards`). Gate: `garment.py --check` in every stress pose.
7. Animate on RIG_Body (`character-animation`), or bring a clip onto the character with `motion-retargeting` (`retarget.py --target char.blend --source clip.glb --out result.blend --loop`). Then bake and export with `game-ready-characters`: `make_game_rig.py rig.blend --armature RIG_Body --out game.blend --glb char.glb --loops walk,run`, and measure cycles with `anim_probe.py game.blend --loop`.
8. For FBX presets: `export_asset.py --preset unity_skeletal|unreal_skeletal --objects <game skeleton>` (meshes are included as children). Gate: GLB/FBX summary shows skins + all clips, `check_glb.py` shows no STOP. Engine scale check.

## 3b. Animated character on a skeleton that already exists (Mixamo, Unreal, VRM, Mesh2Motion, generated)
This playbook is pack material, not from the upstream recipes. `character-production` holds the brief, the clip list and the final verdict; every step has one owner. Scripts run as `blender -b --python S/<skill>/scripts/<x>.py -- ...`, or through `live.py` in an open session.
1. Brief and clip list (`character-production`): `clips.py "<kind of game>"`. Decide engine, format, skeleton standard, budgets, root motion or in-place.
2. Skeleton (`character-rigging`): `rig_audit.py char.glb` → `fix_joints.py char.glb fixed.blend`. Gate: no STOP.
3. Skin (`skin-deformation`): `bind_mesh.py` (when unbound) → `skin_audit.py` → `skin_fix.py` → `rom_test.py`. Gate: no STOP, range of motion looked at.
4. Controls (`character-rigging`): `build_control_rig.py fixed.blend rig.blend` → `test_control_rig.py rig.blend`. Gate: every check passes.
5. Three test clips (`character-animation`: `gait.py`, `animate.py`; or `motion-retargeting`: `retarget.py`), measured with `anim_probe.py`, exported with `game-ready-characters` `make_game_rig.py` and tried in the target engine. Gate: rest pose, scale, facing and one loop are right there before the remaining clips are made.
6. The remaining clips. Then as needed: `facial-animation` (speech, blinks, gaze), `secondary-motion` (hair, cloth, tails baked to bones), `animation-styles` (stepped timing, sprites), `camera-and-staging` (shots for a trailer or cinematic).
7. Export (`game-ready-characters`): `make_game_rig.py` → `check_glb.py`; `make_lods.py` and `make_colliders.py` where asked. Other formats: `game-engine-asset-export`.
8. Verdict (`character-production`): `ship_check.py char.blend --glb char.glb --loops idle,walk,run`. SHIP, FIX FIRST or BLOCKED, with the owner of each repair.

Machines (doors, vehicles, robots, weapons) take the same shape with `mechanical-rigging` in place of steps 2 to 4: `find_pivots.py` → spec → `build_mechanism.py` → `test_mechanism.py`.

## 4. Roblox
- **MeshPart prop**: recipe 1 with `--profile roblox` in QA (≤20k tris, watertight, no n-gons, single UV 0–1), separate grayscale maps (no ORM), `export_asset.py --preset roblox` (FBX) or `roblox_gltf`. Textures 1024² (PBR).
- **Rigid accessory**: ≤4k tris, an attachment point empty matching an R15 `_Att` name, `--preset roblox`.
- **Layered clothing**: start from Roblox's official cage templates. Build `<Name>_InnerCage`/`_OuterCage` (never change cage vertex count/order/UVs), skin to R15 bones, ≤4 influences, no weights on Root. Validate in Studio's Accessory Fitting Tool.
- **Avatar body**: 15 `_Geo` parts, R15 skeleton, attachments, outer cages, 10,742 tri budget. Read `game-engine-asset-export/references/roblox.md` first.
- Upload: Studio `AssetService:CreateAssetAsync` for batches.

## 5. Cleaning AI-generated / downloaded assets
1. Import (`import_asset` / `generate_3d` / file). Scale to real size (`world_bounding_box`), origin to the bottom, ground at z=0, `transform_apply`.
2. `scene_audit.py --fix purge scale` → `qa_check.py --profile game`. Typical findings: non-manifold, duplicate verts, inverted islands, floating debris, z-fighting shells.
3. Fix: `make_lods.py --cleanup` (merge/degenerate/loose), recalc normals, delete floating debris (or `remesh` via `sculpt_ops.py` for garbage topology), then `auto_retopo.py --method decimate` to budget.
4. Re-UV if the UVs are fragmented (`uv_pack.py`) and re-bake from the original (`bake_maps.py --high original`).
5. Gate: QA passes + `look`. Never ship generated meshes unreviewed.

## 6. Procedural environment
1. `terrain.py --size 400 --res 513 --type ridged --erosion 30 --material` (or `--heightmap`), then one `scatter.py` layer per biome element (trees by slope/height, rocks aligned, grass masked) (`environment-terrain-scatter`). Custom scatter logic: `gn_builder.py` (recipes in `procedural-3d-blender/references/recipes.md`). Modular buildings: `kit_check.py --grid 0.5 --fix` on every kit piece.
2. Assets to scatter: optimized props with LODs (recipe 1). Keep instances (don't realize) for engines that support instancing (`export_gpu_instances`).
3. Gate: `mesh_stats.py` on the evaluated result, plus `look` from the gameplay camera height.

## 7. Web / AR asset
Recipe 1 or 2 with budgets `--budget web` (≤30k tris, 1–2 materials, 2k textures) → `export_asset.py --preset web` (meshopt + WebP) → optional `gltf-transform optimize --texture-compress ktx2`. USDZ for iOS AR: `--preset usd --out x.usdz`. Gate: GLB summary (size < 5 MB) and Khronos PBR Neutral look-dev match.

## 8. Product shot / turntable
1. Materials with measured values (`build_pbr_material.py --preset`), and QA for z-fighting/floating parts (very visible in close-ups).
2. Set the render resolution, then `turntable.py --objects Product --rig studio --backdrop --frames 120 --lens 85`
3. `render_batch.py --preset preview --frames 1` → review → `--preset product --frames 1-120 --format PNG` → encode, or `--format MP4`.
4. Gate: no fireflies or clipped highlights (AgX / Khronos PBR Neutral), and the product sits on the backdrop (contact shadow).

## 9. Mood / weather shot (rainy night, snowy morning, foggy dawn)
1. Scene at real scale with a camera. QA the hero assets first (wet reflections and snow expose z-fighting and gaps).
2. `scene_mood.py --time night --fog-visibility 250` (or `--mood cyberpunk|horror|underwater|desert`). Add practical lights (street, windows, neon) at real color temperatures.
3. Weather: `precipitation.py --type rain --intensity heavy --ground <ground/roofs>` → `surface_weather.py --objects <surfaces> --wetness 0.7 --puddles 0.4 --ripples 1 --streaks 0.5` → `lightning.py --flashes 2`. Snow: `--type snow` + `--snow 0.8 --snow-depth 0.06`.
4. Gate: `render_batch.py --preset preview --frames <mid>,<flash>` at the final aspect ratio. Rain must read (backlit), puddles must reflect a light, the night must keep contrast. Then render the full loop (frame range = the precipitation loop).
