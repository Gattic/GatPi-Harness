"""Run the machine through everything it can do and measure whether it still is a machine.

    blender -b --python test_mechanism.py -- rig.blend [--steps 13] [--action NAME] [--ignore "Door|Handle,..."] [--json out.json]

  rest       with all controls at zero every part stands where it was modelled
  rigid      no part is scaled or sheared at any setting
  limits     controls pushed past their limits stay inside
  gears      both rims run at the same speed where they touch; centres are as far apart as the teeth need
  hydraulics the rod stays on the cylinder's axis and is neither pulled out nor pushed through the bottom
  crank      the rod keeps its length, the piston stays in its bore
  steering   the axles of all wheels meet in one point, so no tyre is dragged sideways
  arm        with IK on, the tip reaches its control and the joints keep their limits
  track      links keep their spacing and move as far as the wheels turn
  clashes    where a moving part starts to run into another, that it did not touch at rest, with the setting at which it happens
With --action the clashes are looked for along a clip instead of the control sweeps. Exit code 1 when something fails.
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
from mathutils import Matrix
from mathutils.bvhtree import BVHTree

import bl


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("file")
    ap.add_argument("--steps", type=int, default=13)
    ap.add_argument("--action")
    ap.add_argument("--ignore", default="")
    ap.add_argument("--json")
    a = ap.parse_args(bl.script_args())
    bl.open_file(a.file)
    arm = bl.armature()
    if "mechanism" not in arm:
        sys.exit("STOP: not a rig made by build_mechanism.py")
    meta = json.loads(arm["mechanism"])
    info, size = meta["info"], meta["size"]
    P, B = arm.pose.bones, arm.data.bones
    if not a.action:
        bl.mute_animation(arm)
        bl.clear_pose(arm)
    rows = []

    def check(name, ok, detail):
        rows.append((name, bool(ok), detail))
        print(f"{'PASS' if ok else 'FAIL'}  {name:46s} {detail}")

    mm = lambda x: f"{x / size * 1000:.2f} per mille of the machine"
    W = lambda n: np.array(bl.world(arm, n))
    R0 = {b.name: np.array(bl.rest_world(arm, b.name)) for b in B}
    parts = [o for o in bl.skinned_meshes(arm)]
    of = {o.name: o.vertex_groups[0].name for o in parts}
    move = lambda n: W(n) @ np.linalg.inv(R0[n])           # what a part has done since rest

    def zero():
        bl.clear_pose(arm)
        for pb in P:
            for k in pb.keys():
                if k.startswith("ik_"):
                    pb[k] = 0.0
        bl.refresh(arm)

    def put(n, v, slide=False):
        if slide:
            P[n].location[1] = v
        else:
            P[n].rotation_euler[1] = math.radians(v)

    controls = {}
    for n, i in info.items():
        if n not in P or i.get("driven") or i["kind"] in ("piston", "conrod", "crank piston", "fixed", "root"):
            continue
        if i["kind"] in ("hinge", "turn"):
            controls[n] = (False, i["limits"] or [-180, 180], bool(i["limits"]))
        elif i["kind"] == "slider":
            controls[n] = (True, i["limits"] or [-0.1 * size, 0.1 * size], bool(i["limits"]))
        elif i["kind"] == "wheel":
            controls[n] = (False, [-180, 180], False)
            if max(map(abs, i.get("travel", [0]))) > 0:
                controls[f"{n}.suspension"] = (True, i["travel"], True)
    if "steering" in info:
        controls["steering"] = (False, [-info["steering"]["max"], info["steering"]["max"]], True)
    for n, i in info.items():
        if i["kind"] == "track":
            controls[i["control"]] = (True, [-2.5 * i["pitch"], 2.5 * i["pitch"]], False)
    sweep = lambda lim: np.linspace(lim[0], lim[1], a.steps)

    if not a.action:
        zero()
        d = max(np.abs(move(n) - np.eye(4)).max() for n in of.values())
        check("rest", d < 1e-4 * max(1, size), f"largest deviation {d:.1e}")
        worst, over = 0.0, []
        for n, (slide, lim, hard) in controls.items():
            for v in (*sweep(lim), lim[1] + 0.5 * abs(lim[1] - lim[0]), lim[0] - 0.5 * abs(lim[1] - lim[0])):
                put(n, v, slide)
                bl.refresh(arm)
                for b in of.values():
                    M = move(b)[:3, :3]
                    worst = max(worst, float(np.abs(M.T @ M - np.eye(3)).max()))
                if hard and not lim[0] - 1e-6 <= v <= lim[1] + 1e-6:
                    M = np.linalg.inv(np.array(arm.matrix_world @ (P[n].parent.matrix if P[n].parent else Matrix()))) @ W(n)
                    M0 = np.linalg.inv(R0[P[n].parent.name] if P[n].parent else np.eye(4)) @ R0[n]
                    D = np.linalg.inv(M0) @ M
                    got = D[1, 3] if slide else math.degrees(math.atan2(D[0, 2], D[0, 0]))
                    if not lim[0] - 0.02 * abs(lim[1] - lim[0]) - 1e-4 <= got <= lim[1] + 0.02 * abs(lim[1] - lim[0]) + 1e-4:
                        over.append(f"{n} reaches {got:.3g} of {lim}")
            zero()
        check("rigid", worst < 1e-4, f"largest scale or shear {worst:.1e} over {len(controls)} controls")
        check("limits", not over, "; ".join(over) or f"{sum(c[2] for c in controls.values())} limited controls hold")

    # ---- gears, belts, racks: speed at the pitch line
    for n, i in info.items():
        dr = i.get("driven")
        if not dr or dr["kind"] not in ("gear", "belt", "rack") or a.action:
            continue
        zero()
        src = dr["by"]
        while info[src].get("driven"):
            src = info[src]["driven"]["by"]
        put(src, 400.0)                                    # more than a full turn: a driver that loses count shows here
        bl.refresh(arm)
        by = info[dr["by"]]
        up = dr["by"]
        turned = P[up].rotation_euler[1] if not info[up].get("driven") else _driven(arm, up)
        mine = _driven(arm, n, "location" if dr["kind"] == "rack" else "rotation_euler")
        check(f"{dr['kind']} {dr['by']} > {n}", abs(mine - turned * dr["ratio"]) < 1e-4 * max(1, abs(mine)), f"{math.degrees(turned):.1f} deg give " + (f"{mine:.4f}" if dr["kind"] == "rack" else f"{math.degrees(mine):.1f} deg"))
        if dr["kind"] == "gear" and i.get("teeth") and by.get("teeth"):
            want = i["teeth"] / by["teeth"]
            check(f"  teeth of {n}", abs(abs(1 / dr["ratio"]) - want) < 1e-3, f"{by['teeth']} : {i['teeth']}")

    # ---- hydraulics
    done = set()
    for n, i in info.items():
        if i["kind"] != "piston" or n in done:
            continue
        m = i["partner"]
        done |= {n, m}
        cyl, rod = (n, m) if "rest_length" in i else (m, n)
        L0 = info[cyl]["rest_length"]
        V = {k: np.concatenate([_rest_points(o) for o in parts if of[o.name] == k]) for k in (cyl, rod)}
        reach = {k: float(((V[k] - R0[k][:3, 3]) @ R0[k][:3, 1]).max()) for k in (cyl, rod)}
        off, lo, hi, where = 0.0, 1e9, 0.0, ""
        for c, (slide, lim, _) in controls.items():
            for v in sweep(lim) if not a.action else [0]:
                zero() if not a.action else None
                put(c, v, slide)
                bl.refresh(arm)
                A, C = W(cyl), W(rod)
                d = C[:3, 3] - A[:3, 3]
                L = np.linalg.norm(d)
                off = max(off, *(math.degrees(math.asin(min(1.0, np.linalg.norm(np.cross(X[:3, 1], d)) / L))) for X in (A, C)))
                if L < lo:
                    lo = L
                if L > hi:
                    hi, where = L, f"{c} at {v:.3g}"
        zero()
        check(f"hydraulics {cyl} + {rod}: aligned", off < 0.05, f"axes differ by {off:.3f} deg at most")
        inside = reach[cyl] + reach[rod] - hi
        check(f"hydraulics {cyl} + {rod}: stays in", inside > 0, f"length {lo:.3f} to {hi:.3f} (rest {L0:.3f}), rod still {inside:.3f} inside at {where}" if inside > 0 else f"pulled out by {-inside:.3f} at {where}: longer parts or tighter limits")
        if lo < max(reach[cyl], reach[rod]) * 0.98:
            print(f"NOTE  {cyl}: pushed to {lo:.3f}, shorter than its longest part ({max(reach[cyl], reach[rod]):.3f}): it comes out at the bottom")

    # ---- crank drives
    for n, i in info.items():
        if i["kind"] != "conrod":
            continue
        pis = next(k for k, x in info.items() if x["kind"] == "crank piston")
        crank = info[pis]["driven"]["by"]
        err, bore = 0.0, 0.0
        ax = np.array(info[pis]["axis"])
        for v in np.linspace(0, 720, 49):
            put(crank, v)
            bl.refresh(arm)
            pin, wrist = W(n)[:3, 3], W(f"MCH-{pis}.wrist")[:3, 3]
            err = max(err, abs(np.linalg.norm(wrist - pin) - i["length"]))
            d = move(pis)[:3, 3]
            bore = max(bore, float(np.linalg.norm(d - (d @ ax) * ax)))
            err = max(err, float(np.linalg.norm(np.cross(W(n)[:3, 1], wrist - pin))))
        zero()
        check(f"crank {crank}: rod keeps its length", err < 1e-4 * size, mm(err))
        check(f"crank {crank}: piston stays in its bore", bore < 1e-4 * size, mm(bore))

    # ---- steering geometry
    if "steering" in info and not a.action:
        s = info["steering"]
        up, fwd = np.array([0, 0, 1.0]), np.array(meta["forward"])
        left = np.cross(up, fwd)
        spread, angles = 0.0, []
        for v in (s["max"], -s["max"], s["max"] / 3):
            zero()
            put("steering", v)
            bl.refresh(arm)
            mid = np.mean([W(w)[:3, 3] for w in s["rear"]], 0)
            hit = []
            for w in s["front"]:
                M = W(w)
                p, axle = M[:3, 3] - mid, M[:3, 1]
                t = -(p @ fwd) / (axle @ fwd)                # where the axle's line crosses the line of the rear axle
                hit.append((p + t * axle) @ left)
                angles.append(math.degrees(math.asin(np.clip(axle @ fwd, -1, 1))))
            spread = max(spread, abs(hit[0] - hit[1]) / abs(np.mean(hit)))
        zero()
        check("steering: axles meet in one point", spread < 0.002, f"{spread:.2%} of the turning radius apart; front wheels at {abs(angles[0]):.1f} and {abs(angles[1]):.1f} deg at full lock")
    # ---- robot arms
    for n, i in info.items():
        if i["kind"] != "arm" or a.action:
            continue
        name, goal, chain = n.split(" ", 1)[1], i["goal"], i["chain"]
        rng = np.random.default_rng(1)
        worst, broken, tries = 0.0, 0.0, 0
        for _ in range(40):                                # reachable targets are made by posing the joints first, then asking IK for the same spot
            zero()
            for c in chain:
                lim = info[c]["limits"] or [-60, 60]
                put(c, float(rng.uniform(*lim)))
            bl.refresh(arm)
            tip = (move(chain[-1]) @ np.r_[i["tip"], 1.0])[:3]
            zero()
            P[goal].matrix = Matrix.Translation(arm.matrix_world.inverted() @ Matrix.Translation(tip).translation) @ P[goal].matrix.to_3x3().to_4x4()
            P[goal][f"ik_{name}"] = 1.0
            bl.refresh(arm)
            got = (move(chain[-1]) @ np.r_[i["tip"], 1.0])[:3]
            worst = max(worst, float(np.linalg.norm(got - tip)))
            tries += 1
            for c in chain:
                lim = info[c]["limits"]
                if lim:
                    up_ = P[c].parent.name
                    D = np.linalg.inv(np.linalg.inv(R0[up_]) @ R0[c]) @ np.linalg.inv(W(up_)) @ W(c)
                    ang = math.degrees(math.atan2(D[0, 2], D[0, 0]))
                    broken = max(broken, lim[0] - ang, ang - lim[1])
        zero()
        check(f"arm {name}: tip reaches the control", worst < 0.01 * size, f"{worst / size:.2%} of the machine at worst over {tries} reachable targets")
        check(f"arm {name}: joints keep their limits", broken < 0.6, f"{max(0, broken):.2f} deg over")
    # ---- tracks
    for n, i in info.items():
        if i["kind"] != "track" or a.action:
            continue
        tpl = n.split(" ", 1)[1]
        names = [f"{tpl}.{k:03d}" for k in range(i["links"])]
        gap, slip = [], 0.0
        for v in (0.0, 0.37 * i["pitch"], 3.2 * i["pitch"], i["length"] * 1.25):
            put(i["control"], v, True)
            bl.refresh(arm)
            X = np.array([W(k)[:3, 3] for k in names])
            gap.append(np.linalg.norm(np.roll(X, -1, 0) - X, axis=1))
        zero()
        x0 = W(names[0])[:3, 3]
        put(i["control"], 0.01 * i["pitch"], True)
        bl.refresh(arm)
        v0 = np.linalg.norm(W(names[0])[:3, 3] - x0)
        slip = abs(v0 / (0.01 * i["pitch"]) - 1)
        zero()
        g = np.array(gap)
        check(f"track {tpl}: spacing", np.ptp(g) < 0.04 * i["pitch"], f"{g.min():.4f} to {g.max():.4f} for a pitch of {i['pitch']:.4f}")
        check(f"track {tpl}: moves as far as its control", slip < 0.02, f"{slip:.2%} off")

    # ---- clashes
    skip = {frozenset(x.split("|")) for x in a.ignore.split(",") if "|" in x}
    rest_pts = {o.name: (_rest_points(o), [t.vertices[:] for t in _tris(o)]) for o in parts}
    kin = {}
    for n in of.values():
        chain = [n]
        while P[chain[-1]].parent:
            chain.append(P[chain[-1]].parent.name)
        kin[n] = chain
    names = [o.name for o in parts if not (o.name[-3:].isdigit() and len(parts) > 40)]
    partner = {frozenset((n, i["partner"])) for n, i in info.items() if i["kind"] == "piston"}
    partner |= {frozenset((n, i["driven"]["by"])) for n, i in info.items() if i.get("driven")}

    def clash(state, base, found, moved):
        T = {}
        for x in names:
            M = move(of[x])
            V, F = rest_pts[x]
            T[x] = (V @ M[:3, :3].T + M[:3, 3], F, M)
        trees = {}
        for k, x in enumerate(names):
            for y in names[k + 1:]:
                key = frozenset((of[x], of[y]))
                if len(key) < 2 or key in skip or key in partner or not moved and base is not None:
                    continue
                if base is not None and np.abs(np.linalg.inv(T[x][2]) @ T[y][2] - np.eye(4)).max() < 1e-6:
                    continue                                # they have not moved against each other
                vx, vy = T[x][0], T[y][0]
                if (vx.min(0) > vy.max(0)).any() or (vy.min(0) > vx.max(0)).any():
                    continue
                for z in (x, y):
                    if z not in trees:
                        trees[z] = BVHTree.FromPolygons(T[z][0].tolist(), T[z][1])
                hits = trees[x].overlap(trees[y])
                if not hits:
                    continue
                if base is None:
                    found[key] = len(hits)
                    continue
                deep = _depth(vx, trees[y], vy, trees[x])
                if deep > base.get(key, (0, 0))[1] + 0.004 * size and key not in found:
                    found[key] = (state, deep)

    def depths():
        out = {}
        T = {}
        for x in names:
            M = move(of[x])
            T[x] = rest_pts[x][0] @ M[:3, :3].T + M[:3, 3]
        tr = {x: BVHTree.FromPolygons(T[x].tolist(), rest_pts[x][1]) for x in names}
        for k, x in enumerate(names):
            for y in names[k + 1:]:
                if of[x] != of[y] and tr[x].overlap(tr[y]):
                    key = frozenset((of[x], of[y]))
                    out[key] = (0, max(out.get(key, (0, 0))[1], _depth(T[x], tr[y], T[y], tr[x])))
        return out

    found = {}
    if a.action:
        bl.clear_pose(arm)
        hold, arm.data.pose_position = arm.data.pose_position, "REST"
        bl.refresh(arm)
        base = depths()
        arm.data.pose_position = hold
        act = bpy.data.actions.get(a.action) or sys.exit(f"STOP: no action {a.action!r}; there are {[x.name for x in bpy.data.actions]}")
        bl.assign_action(arm, act)
        lo, hi = act.frame_range
        for f in np.arange(lo, hi + 1):
            bl.set_frame(float(f))
            clash(f"frame {f:g}", base, found, True)
    else:
        zero()
        base = depths()
        for c, (slide, lim, _) in controls.items():
            start = [v for v in sweep(lim) if v >= 0] + sorted((v for v in sweep(lim) if v < 0), reverse=True)
            for v in start:
                zero()
                put(c, v, slide)
                bl.refresh(arm)
                clash(f"{c} at {v:.3g}" + ("" if slide else " deg"), base, found, True)
        zero()
    for key, (state, deep) in found.items():
        x, y = sorted(key)
        print(f"NOTE  {x} runs into {y}: {deep / size:.1%} of the machine deep, first at {state}")
    if not found:
        print("NOTE  no part runs into another over the whole range")
    else:
        print("      -> tighten the limits, move the pivot, or accept what nobody sees (--ignore \"A|B\")")
    bad = sum(not r[1] for r in rows)
    print(f"\n{len(rows) - bad} of {len(rows)} checks pass, {len(found)} clashes")
    if a.json:
        bl.write_json(a.json, {"checks": rows, "clashes": [{"parts": sorted(k), "at": s, "depth": d} for k, (s, d) in found.items()]})
    sys.exit(1 if bad else 0)


def _driven(arm, n, path="rotation_euler"):
    pb = arm.evaluated_get(bpy.context.evaluated_depsgraph_get()).pose.bones[n]
    return getattr(pb, path)[1]


def _tris(o):
    o.data.calc_loop_triangles()
    return o.data.loop_triangles


def _rest_points(o):
    v = np.empty(len(o.data.vertices) * 3, np.float32)
    o.data.vertices.foreach_get("co", v)
    M = np.array(o.matrix_world)
    return v.reshape(-1, 3) @ M[:3, :3].T + M[:3, 3]


def _depth(vx, ty, vy, tx):
    """How far vertices of one part lie behind the surface of the other."""
    deep = 0.0
    for V, t in ((vx, ty), (vy, tx)):
        for p in V[:: max(1, len(V) // 400)]:
            loc, nor, _, d = t.find_nearest(p.tolist())
            if loc is not None and (np.array(p) - np.array(loc)) @ np.array(nor) < 0:
                deep = max(deep, d)
    return deep


if __name__ == "__main__":
    main()
