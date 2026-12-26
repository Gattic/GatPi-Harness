"""character-animation, motion-retargeting, animation-styles and camera-and-staging on the generated character."""
import re

import bpy
import pack_fixtures as pf
from run_all import TMP

ASSETS = "character-animation/assets"


def test_gait_walks_in_a_closed_loop_without_sliding_feet():
    made = pf.run_script("character-animation", "gait.py", pf.hero_rig(), "walk_table.blend", "walk", "--table", "walk.json")
    assert pf.number(r"GAIT walk: (\d+) frames per cycle", made) > 12 and "keys on" in made, made[-400:]
    table = pf.read_json(TMP / "walk.json")
    assert table["loop"] is True and len(table["keys"]) > 10, "the pose table is kept for editing"
    probe = pf.run_script("character-animation", "anim_probe.py", pf.hero_walk(), "--loop")
    slides = [float(x) for x in re.findall(r"foot\.[LR] down [\d-]+: \w+ slides ([\d.]+) %", probe)]
    assert slides and max(slides) < 1.0, probe[-1200:]  # under 1 % of height is hard to see
    assert pf.number(r"seam: positions differ by ([\d.]+) %", probe) < 0.5, probe[-600:]


def test_gait_keys_a_rig_without_fingers():
    def build(path):
        _rig, body = pf.humanoid(name="Mitt", fingers=False)
        bpy.data.objects.remove(body)
        pf.save(TMP / "mitt.blend")
        pf.run_script("character-rigging", "build_control_rig.py", "mitt.blend", path)
    rig = pf.cached("mitt_rig.blend", build)
    made = pf.run_script("character-animation", "gait.py", rig, "mitt_run.blend", "run")
    assert "GAIT run" in made and "SAVED" in made, made[-400:]


def test_example_pose_tables_key_the_control_rig():
    for table, poses in (("cross_punch.json", 6), ("jump.json", 9), ("idle.json", 5)):
        out = pf.run_script("character-animation", "animate.py", pf.hero_rig(), f"shot_{table[:-5]}.blend",
                            pf.pack_copy() / ASSETS / table)
        assert pf.number(r"KEYED (\d+) poses", out) == poses, out[-400:]
    probe = pf.run_script("character-animation", "anim_probe.py", "shot_cross_punch.blend")
    assert "arrives on frame 8 and stops dead" in probe, "the probe finds the hit where the table puts it"
    pf.load(TMP / "shot_cross_punch.blend")
    rig = bpy.data.objects["Hero"]
    curves = rig.animation_data.action.layers[0].strips[0].channelbags[0].fcurves
    keyed = {curve.data_path.split('"')[1] for curve in curves if curve.data_path.startswith("pose.bones")}
    assert keyed and all(name.startswith("CTL-") for name in keyed), "only controls are keyed"
    assert max(len(curve.keyframe_points) for curve in curves) <= 12, "poses, not a key on every frame"


def test_review_sheet_preview_and_reference_comparison():
    walk = pf.hero_walk()
    sheet = pf.run_script("character-animation", "review_sheet.py", walk, "walk_sheet.png", "--frames", "1-8",
                          "--views", "side", "--arcs", "hand.L", "--size", "160")
    assert "frames [1.0, 2.0, 3.0, 4.0, 5.0, 6.0, 7.0, 8.0]" in sheet, sheet[-400:]
    still = pf.run_script("character-animation", "preview.py", walk, "walk_look.png", "--frames", "1-24:6", "--size", "160")
    assert "SHEET walk_look.png" in still and (TMP / "walk_look.png").stat().st_size > 1000
    film = pf.run_script("character-animation", "preview.py", walk, "walk_look.mp4", "--frames", "1-8", "--size", "160")
    if "VIDEO walk_look.mp4" in film:
        assert (TMP / "walk_look.mp4").stat().st_size > 1000
    else:  # no ffmpeg that encodes H.264 here: the frames are kept instead of a film
        assert "numbered frames are in" in film and (TMP / "walk_look_frames").is_dir(), film[-400:]
    pf.run_script("character-animation", "review_sheet.py", walk, "walk_ref.png", "--frames", "8", "--views", "side", "--size", "200")
    beside = pf.run_script("character-animation", "beside.py", walk, "walk_beside.png", "--ref", "walk_ref.png",
                           "--frame", "8", "--view", "side", "--box", "0,0,1,1")
    assert "reference, rig at frame 8, both" in beside and (TMP / "walk_beside.png").exists(), beside[-400:]


def _other_character():
    """Another figure for the same motion: plain names, every bone rolled, legs 15 % longer."""
    def build(path):
        pf.humanoid(name="Other", prefix="", legs=1.15, roll=0.7)
        pf.save(TMP / "other.blend")
        pf.run_script("skin-deformation", "bind_mesh.py", "other.blend", path)
    return pf.cached("other_bound.blend", build)


def test_retarget_onto_other_names_rolls_and_proportions():
    pf.hero_game()
    out = pf.run_script("motion-retargeting", "retarget.py", "--target", _other_character(), "--source", "hero.glb",
                        "--out", "other_walk.blend", "--glb", "other_walk.glb", "--loop", "--report", "other_walk.json")
    assert abs(pf.number(r"travel scaled ([\d.]+)", out) - 1.15) < 0.01, "travel follows the ratio of the leg lengths"
    assert pf.number(r"worst slide in a stance [\d.]+ % -> ([\d.]+) %", out) < 1.0, out[-800:]
    assert pf.number(r"read back from Blender: differs by ([\d.]+)", out) < 0.5, out[-800:]
    probe = pf.run_script("motion-retargeting", "anim_probe.py", "other_walk.blend", "--loop")
    assert pf.number(r"seam: positions differ by ([\d.]+) %", probe) < 0.5, probe[-600:]
    pf.load(TMP / "other_walk.blend")
    rig = bpy.data.objects["Other"]
    assert rig.animation_data.action and "LeftForeArm" in rig.pose.bones and (TMP / "other_walk.glb").stat().st_size > 10000


def test_root_motion_is_measured_and_motion_returns_to_controls():
    game = pf.hero_game()
    measured = pf.run_script("motion-retargeting", "root_motion.py", game)
    speed = pf.number(r"moving the character at ([\d.]+) units/s", measured)
    assert 0.8 < speed < 2.0 and "on the spot" in measured, measured[-600:]
    placed = pf.run_script("motion-retargeting", "root_motion.py", game, "--out", "hero_inplace.blend", "--in-place")
    assert pf.number(r"joints under the root are within ([\d.e+-]+) heights", placed) < 1e-4, placed[-600:]
    back = pf.run_script("motion-retargeting", "to_controls.py", "--rig", pf.hero_rig(), "--motion", game,
                         "--out", "hero_shot.blend", "--tolerance", "1.0")
    assert pf.number(r"\((\d+)% of keying every frame\)", back) < 60, back[-600:]
    assert pf.number(r"worst turn ([\d.]+) deg", back) < 6, back[-600:]


def test_stylise_step_and_render_sprites():
    game = pf.hero_game()
    style = pf.run_script("animation-styles", "stylise.py", game, "hero_cartoon.blend", "--action", "walk.001",
                          "--preset", "cartoon", "--loop")
    assert pf.number(r"poses \+(\d+)% larger", style) > 5 and pf.number(r"feet ([\d.]+)% off their places", style) < 0.5
    assert pf.number(r"first against last frame: ([\d.]+) deg", style) < 0.5, style[-600:]
    twos = pf.run_script("animation-styles", "stepped.py", "hero_cartoon.blend", "hero_twos.blend", "--hold", "2", "--loop")
    assert "holds 13 x 2" in twos, twos[-400:]
    chosen = pf.run_script("animation-styles", "stepped.py", "hero_cartoon.blend", "hero_holds.blend", "--hold", "auto")
    assert pf.number(r"(\d+) poses over", chosen) <= 14 and "extremes and contacts are shown" in chosen, chosen[-400:]
    sprites = pf.run_script("animation-styles", "sprite_sheet.py", game, "hero_sprites.png", "--actions", "walk.001",
                            "--loop", "walk.001", "--dirs", "4", "--cell", "40x64", "--height", "44", "--frames", "4",
                            "--palette", "8")
    assert "16 cells of 40x64, 4 directions" in sprites, sprites[-600:]
    data = pf.read_json(TMP / "hero_sprites.json")
    assert (TMP / "hero_sprites.png").stat().st_size > 500 and data, "the sheet comes with the data an engine needs"


def test_shot_list_is_solved_and_checked():
    shots = pf.pack_copy() / "camera-and-staging" / "assets" / "action.json"
    solved = pf.run_script("camera-and-staging", "stage_shot.py", pf.hero_walk(), "hero_filmed.blend", shots)
    assert solved.count("SHOT ") == 4 and "close up of Hero" in solved, solved[-900:]
    checked = pf.run_script("camera-and-staging", "shot_check.py", "hero_filmed.blend", "--json", "hero_shots.json")
    assert "SHOTS: 4 (1_place, 2_walks, 3_stops, 4_sees)" in checked and "0 FIX" in checked, checked[-600:]
    board = pf.run_script("camera-and-staging", "preview.py", "hero_filmed.blend", "hero_cuts.png", "--view", "cam",
                          "--frames", "1,61,121,151", "--size", "120")
    assert "frames [1.0, 61.0, 121.0, 151.0]" in board, board[-400:]
    pf.load(TMP / "hero_filmed.blend")
    scene = bpy.context.scene
    cameras = [marker.camera.name for marker in sorted(scene.timeline_markers, key=lambda m: m.frame) if marker.camera]
    assert len(cameras) == 4 and len(set(cameras)) == 4, "one camera and one marker per shot, so playback cuts by itself"
