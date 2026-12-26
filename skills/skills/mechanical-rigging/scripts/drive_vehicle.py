"""Drive a wheeled rig along a path: steering, wheel spin without slip, suspension over the ground, body that dives, squats and leans.

    blender -b --python drive_vehicle.py -- rig.blend out.blend --path CURVE | --points "0,0; 0,-12; 8,-20" --speed "0:0, 2:9, 6:9, 8:0"
        [--ground OBJECT[,OBJECT]] [--softness 1.0] [--reverse] [--fps 24] [--action drive]

The rig comes from build_mechanism.py with a "steer" link. --speed is time:metres per second (straight lines between), or one number.
What is computed, in this order: the middle of the rear axle follows the path; its bend gives the steering angle; each wheel turns by the
distance its own contact point travels along its own heading (outer wheels turn more); each wheel sits on the ground below it; the body hangs
on a spring and damper over the four wheels and reacts to braking, accelerating and cornering. Constraints and drivers of the rig stay, so
everything can be touched up. The result is measured afterwards: slip, wheels off the ground, springs at their stops, sideways g.
"""
import argparse
import json
import math
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
sys.dont_write_bytecode = True  # skills are installed by digest: leave no __pycache__ beside the scripts
import bpy
import numpy as np
from mathutils import Matrix, Vector
from mathutils.bvhtree import BVHTree

import bl
import find_pivots as fp


def smooth_line(P, rounds=5):
    """Corner cutting: turns waypoints into something a car can follow, ends stay put."""
    for _ in range(rounds):
        Q = [P[0]]
        for a, b in zip(P, P[1:]):
            Q += [0.75 * a + 0.25 * b, 0.25 * a + 0.75 * b]
        P = np.array([*Q, P[-1]])
    return P


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("file")
    ap.add_argument("out")
    ap.add_argument("--path")
    ap.add_argument("--points")
    ap.add_argument("--speed", default="8")
    ap.add_argument("--ground")
    ap.add_argument("--softness", type=float, default=1.0, help="0.5 sports car, 1 family car, 2 old limousine, lorry or cartoon")
    ap.add_argument("--reverse", action="store_true")
    ap.add_argument("--fps", type=float)
    ap.add_argument("--action", default="drive")
    a = ap.parse_args(bl.script_args())
    bl.open_file(a.file)
    sc = bpy.context.scene
    if a.fps:
        sc.render.fps, sc.render.fps_base = round(a.fps), 1.0
    fps = sc.render.fps / sc.render.fps_base
    arm = bl.armature()
    if "mechanism" not in arm or "steering" not in json.loads(arm["mechanism"])["info"]:
        sys.exit('STOP: needs a rig from build_mechanism.py with a {"steer": ...} link')
    meta = json.loads(arm["mechanism"])
    info, st = meta["info"], json.loads(arm["mechanism"])["info"]["steering"]
    wheels, L = [*st["front"], *st["rear"]], st["wheelbase"]
    up, fwd = np.array([0, 0, 1.0]), np.array(meta["forward"])
    left = np.cross(up, fwd)
    at = {w: np.array(info[w]["at"]) for w in wheels}
    rad = {w: info[w]["radius"] or fp.revolve(fp.world_points(bpy.data.objects[w]))["radius"] for w in wheels}
    rear = np.mean([at[w] for w in st["rear"]], 0)
    local = {w: np.array([(at[w] - rear) @ fwd, (at[w] - rear) @ left]) for w in wheels}

    # ---- the path of the rear axle, by distance
    if a.path:
        ob = bpy.data.objects.get(a.path) or sys.exit(f"STOP: no curve {a.path!r}")
        me = ob.evaluated_get(bpy.context.evaluated_depsgraph_get()).to_mesh()
        P = np.array([list(ob.matrix_world @ v.co) for v in me.vertices])[:, :2]
    elif a.points:
        P = smooth_line(np.array([[float(x) for x in p.split(",")[:2]] for p in a.points.split(";")]))
    else:
        sys.exit("STOP: --path CURVE or --points")
    keep = np.r_[True, np.linalg.norm(np.diff(P, axis=0), axis=1) > 1e-6]
    P = P[keep]
    s = np.r_[0, np.cumsum(np.linalg.norm(np.diff(P, axis=0), axis=1))]
    fine = np.linspace(0, s[-1], max(50, int(s[-1] / (0.05 * L)) + 1))
    P = np.stack([np.interp(fine, s, P[:, k]) for k in (0, 1)], 1)
    ds = fine[1] - fine[0]
    k = max(1, round(0.35 * L / ds))                      # a wheel cannot jump to a new angle: bends are eased over a third of the wheelbase
    w = np.hanning(2 * k + 3)[1:-1]
    head = np.unwrap(np.arctan2(np.gradient(P[:, 1]), np.gradient(P[:, 0])))
    head = np.convolve(np.pad(head, k, mode="edge"), w / w.sum(), "valid")
    if a.reverse:
        head = head + math.pi
    P = P[0] + np.r_[np.zeros((1, 2)), np.cumsum((np.stack([np.cos(head), np.sin(head)], 1) * ds * (-1 if a.reverse else 1))[:-1], 0)]
    bend = np.gradient(head, ds) * (-1 if a.reverse else 1)
    if (over := np.abs(np.degrees(np.arctan(bend * L))).max()) > st["max"] + 0.5:
        print(f"  << the path asks for {over:.0f} deg of steering, the rig allows {st['max']}: widen the bend (radius of at least {L / math.tan(math.radians(st['max'])):.1f})")

    # ---- when it is where
    if ":" in a.speed:
        pts = np.array([[float(y) for y in x.split(":")] for x in a.speed.split(",")])
    else:
        pts = np.array([[0, float(a.speed)], [1e6, float(a.speed)]])
    sub = 8
    dt = 1 / (fps * sub)
    dist, v, t, trail = 0.0, [], 0.0, []
    end = pts[-1, 0] if ":" in a.speed else 1e6
    while dist < fine[-1] and t <= end + 1e-9 and len(trail) < 200000:
        vi = float(np.interp(t, pts[:, 0], pts[:, 1]))
        trail.append(dist)
        v.append(vi)
        dist += vi * dt
        t += dt
    trail, v = np.array(trail), np.array(v)
    n = len(trail)
    if n < 2 * sub:
        sys.exit("STOP: the drive is shorter than two frames")
    if ":" in a.speed and dist < fine[-1] * 0.98:
        print(f"  the speed profile ends after {dist:.1f} of the {fine[-1]:.1f} units of path")
    pos = np.stack([np.interp(trail, fine, P[:, j]) for j in (0, 1)], 1)
    yaw, curve = np.interp(trail, fine, head), np.interp(trail, fine, bend)
    along = np.gradient(v, dt)
    side = v * v * curve

    # ---- the ground
    trees = []
    for g in [x for x in (a.ground or "").split(",") if x]:
        ob = bpy.data.objects.get(g) or sys.exit(f"STOP: no object {g!r}")
        me = ob.evaluated_get(bpy.context.evaluated_depsgraph_get()).to_mesh()
        me.calc_loop_triangles()
        trees.append(BVHTree.FromPolygons([ob.matrix_world @ x.co for x in me.vertices], [q.vertices[:] for q in me.loop_triangles]))
    floor0 = min(at[w][2] - rad[w] for w in wheels)

    def ground(x, y):
        best = None
        for q in trees:
            hit = q.ray_cast(Vector((x, y, 1e4)), Vector((0, 0, -1)))
            if hit[0] is not None and (best is None or hit[0].z > best):
                best = hit[0].z
        return floor0 if best is None else best

    c, d = np.cos(yaw), np.sin(yaw)
    place = {w: pos + np.stack([c * q[0] - d * q[1], d * q[0] + c * q[1]], 1) for w, q in local.items()}
    # a round wheel does not drop into every dent: the highest of what lies under it, each point lowered by the roundness
    high = {}
    for w in wheels:
        g = np.full(n, -1e9)
        for u in np.linspace(-0.8, 0.8, 7):
            x = place[w] + u * rad[w] * np.stack([c, d], 1)
            z = np.array([ground(*q) for q in x]) if trees else np.full(n, floor0)
            g = np.maximum(g, z - rad[w] * (1 - math.sqrt(1 - u * u)))
        high[w] = g

    # ---- the body on its springs: heave, pitch, roll as three damped oscillators chasing the plane through the wheels
    A = np.array([[1.0, *local[w]] for w in wheels])
    plane = np.linalg.lstsq(A, np.stack([high[w] - floor0 for w in wheels]), rcond=None)[0]         # height, slope along, slope across
    track = np.ptp([q[1] for q in local.values()])
    chassis = fp.world_points(bpy.data.objects[meta["root"]])
    tall = np.percentile(chassis[:, 2], 50) - floor0
    freq, damp = 1.5 / math.sqrt(a.softness), 0.33 / math.sqrt(max(a.softness, 0.25))
    om = 2 * math.pi * freq
    push = np.stack([np.zeros(n), along / 9.81 * tall / L * 0.10 * a.softness, side / 9.81 * tall / max(track, 1e-6) * 0.12 * a.softness])
    # sign: accelerating lifts the nose (slope along grows), a left bend (side > 0) leans the body to the right, its left side rises
    state, speed, out = plane[:, 0].copy(), np.zeros(3), np.zeros((3, n))
    for i in range(n):
        goal = plane[:, i] + push[:, i]
        acc = om * om * (goal - state) - 2 * damp * om * speed
        speed = speed + acc * dt
        state = state + speed * dt
        out[:, i] = state

    # ---- write it on the rig
    frames = np.arange(0, n, sub)
    F = len(frames)
    bl.mute_animation(arm)
    bl.clear_pose(arm)
    act = bpy.data.actions.new(a.action)
    ad = arm.animation_data_create()
    ad.action = act
    if hasattr(act, "slots") and not act.slots:
        ad.action_slot = act.slots.new(id_type="OBJECT", name=arm.name)
    act.use_fake_user = True
    Pb = arm.pose.bones
    R0 = {b: np.array(bl.rest_world(arm, b)) for b in ("root", meta["root"], *(f"{w}.suspension" for w in wheels))}
    rootrel = R0["root"]
    yaw0 = math.atan2(fwd[1], fwd[0])
    root_loc, root_rot, body_loc, body_rot = [], [], [], []
    susp, steer = {w: [] for w in wheels}, []
    spin = {}
    for w in wheels:
        dx = np.gradient(place[w], axis=0)
        y = local[w][1]
        ang = np.arctan2(L * np.tan(np.arctan(curve * L)), L - y * np.tan(np.arctan(curve * L))) if w in st["front"] else np.zeros(n)
        roll = dx[:, 0] * np.cos(yaw + ang) + dx[:, 1] * np.sin(yaw + ang)
        spin[w] = np.r_[0, np.cumsum((roll[1:] + roll[:-1]) / 2)] / rad[w]
    for i in frames:
        T = np.eye(4)
        r = yaw[i] - yaw0
        T[:2, :2] = [[math.cos(r), -math.sin(r)], [math.sin(r), math.cos(r)]]
        T[:2, 3] = pos[i] - T[:2, :2] @ rear[:2]           # rigid move of the whole vehicle on flat ground, rear axle on the path
        B = np.linalg.inv(rootrel) @ T @ rootrel
        root_loc.append(B[:3, 3])
        root_rot.append(B)
        h, sx, sy = out[:, i]
        # body: turn about the rear axle's ground point by the two slopes, then lift
        ax = Matrix.Rotation(-math.atan(sx), 4, Vector(left)) @ Matrix.Rotation(math.atan(sy), 4, Vector(fwd))
        piv = np.array([*rear[:2], floor0])
        D = np.array(Matrix.Translation(piv + up * h) @ ax @ Matrix.Translation(-piv))
        rest = R0[meta["root"]]
        C = np.linalg.inv(rest) @ D @ rest
        body_loc.append(C[:3, 3])
        body_rot.append(C)
        for w in wheels:
            q = (D @ np.r_[at[w], 1.0])[:3]
            susp[w].append(((high[w][i] + rad[w]) - q[2]) / D[2, 2])
        steer.append(math.atan(curve[i] * L))

    def euler(Ms, order="XYZ"):
        e, last = [], None
        for M in Ms:
            last = Matrix(M.tolist()).to_euler(order, last) if last else Matrix(M.tolist()).to_euler(order)
            e.append(list(last))
        return e

    def one(values):
        return [[0.0, x, 0.0] for x in values]
    Pb[meta["root"]].rotation_mode = "XYZ"
    bl.write_curves(arm, Pb["root"], "location", root_loc, 1)
    bl.write_curves(arm, Pb["root"], "rotation_euler", euler(root_rot), 1)
    bl.write_curves(arm, Pb[meta["root"]], "location", body_loc, 1)
    bl.write_curves(arm, Pb[meta["root"]], "rotation_euler", euler(body_rot), 1)
    bl.write_curves(arm, Pb["steering"], "rotation_euler", one(steer), 1)
    for w in wheels:
        bl.write_curves(arm, Pb[f"{w}.suspension"], "location", one(susp[w]), 1)
        bl.write_curves(arm, Pb[w], "rotation_euler", one(spin[w][frames]), 1)
    sc.frame_start, sc.frame_end = 1, F
    # ---- look at what the rig really does
    slip, lift, stops = 0.0, 0.0, set()
    prev = None
    for f in range(1, F + 1):
        bl.set_frame(f)
        now = {w: (np.array(bl.world(arm, w)), Pb[w].rotation_euler[1]) for w in wheels}
        for w in wheels:
            M = now[w][0]
            lift = max(lift, abs(M[2, 3] - rad[w] - high[w][frames[f - 1]]))
            lim = info[w].get("travel") or [0, 0]
            if not lim[0] - 1e-4 <= susp[w][f - 1] <= lim[1] + 1e-4:
                stops.add(w)
            if prev:
                M1, r1 = prev[w]
                ahead = np.cross(np.array((M[:3, 1] + M1[:3, 1]) / 2), up)
                go = (M[:3, 3] - M1[:3, 3]) @ ahead / np.linalg.norm(ahead)
                slip = max(slip, abs(go - (now[w][1] - r1) * rad[w]))
        prev = now
    bl.set_frame(1)
    g = np.abs(side).max() / 9.81
    print(f"DRIVE {a.action}: {F} frames, {trail[-1]:.1f} units in {F / fps:.1f} s, top speed {v.max():.1f} ({v.max() * 3.6:.0f} km/h if a unit is a metre), steering up to {np.degrees(np.abs(steer).max()):.0f} deg")
    print(f"  slip per frame at most {slip * 1000:.1f} thousandths of a unit; wheels off the ground by at most {lift:.4f}; body pitch {np.degrees(np.arctan(np.ptp(out[1]))):.1f} deg, roll {np.degrees(np.arctan(np.ptp(out[2]))):.1f} deg in total")
    print(f"  sideways {g:.2f} g" + ("  << more than tyres hold (about 0.9): slow down in the bend, or animate a drift" if g > 0.9 else ""))
    if stops:
        print(f"  << suspension at its stops on {sorted(stops)}: the wheels leave the ground or cut into it there. More \"travel\", smoother ground, or slower")
    bl.save(a.out)
    print("SAVED " + a.out)


if __name__ == "__main__":
    main()
