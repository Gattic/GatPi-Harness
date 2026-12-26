"""Rig a machine from a short description of its joints: doors, gears, hydraulics, robot arms, engines, vehicles, tracks.

    blender -b --python build_mechanism.py -- machine.blend spec.json rig.blend

One armature, one bone per part, each part moved by exactly one bone, so the rig exports to any engine after baking.
One rule for the animator: THE BONE'S OWN Y AXIS IS THE JOINT'S AXIS. Turning parts turn about Y, sliding parts slide along Y,
every other channel is locked, and limits are built in.

{ "name": "digger", "root": "Base", "forward": [0, -1, 0],
  "parts": {
    "Door":    {"parent": "Frame", "joint": "hinge", "limits": [0, 110]},              degrees; "at" and "axis" are found from the shape
    "Boom":    {"parent": "Base", "joint": "hinge", "at": [x, y, z], "axis": [0, -1, 0], "limits": [-25, 35]},
    "Drawer":  {"parent": "Body", "joint": "slider", "axis": [0, -1, 0], "limits": [0, 0.4]},          metres
    "Knob":    {"parent": "Body", "joint": "turn"},                                    no limits, the axis of revolution
    "WheelFL": {"parent": "Chassis", "joint": "wheel", "travel": [-0.08, 0.1]},        spins, steers, moves on its suspension
    "Turret":  {"parent": "Hull", "joint": "ball", "limits": [30, 30, 180]},           swing x, swing z, turn
    "Cover":   {"parent": "Body", "joint": "fixed"} },                                 the default
  "links": [
    {"gears": ["A", "B"]},                 ratio from the teeth, else the radii; add "inside": true for a ring gear, or "teeth": [12, 30]
    {"belt": ["A", "B"], "radii": [a, b]}, {"rack": ["Pinion", "Rack"]},
    {"piston": ["Cylinder", "Rod"], "at": [[eye of the cylinder], [eye of the rod]]},  both parts aim at each other for ever
    {"arm": ["Boom", "Stick"], "tip": [x, y, z], "name": "reach"},                     IK over hinges, with their limits; a 0..1 switch
    {"crank": ["Crank", "ConRod", "Piston"], "pin": [...], "wrist": [...]},
    {"steer": ["FL", "FR"], "rear": ["RL", "RR"], "max": 35, "wheel": "SteeringWheel", "ratio": 10},     inner wheel turns further
    {"track": "Link", "around": ["Sprocket", "Roller", "Idler"], "thickness": 0.02} ] }                  one link is copied round the loop
"axis" gives the positive direction by the right-hand rule. Follow with test_mechanism.py.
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

import bl
import find_pivots as fp


def basis(at, y, toward):
    """World matrix with Y along the joint axis and X as near as possible to `toward`."""
    y = fp.unit(y)
    x = np.asarray(toward, float) - np.dot(toward, y) * y
    if np.linalg.norm(x) < 1e-6:
        x = np.cross(y, [0, 0, 1] if abs(y[2]) < 0.9 else [1, 0, 0])
    x = fp.unit(x)
    M = np.eye(4)
    M[:3, 0], M[:3, 1], M[:3, 2], M[:3, 3] = x, y, np.cross(x, y), at
    return M


def widget(kind):
    name = "WGT-" + kind
    if name in bpy.data.objects:
        return bpy.data.objects[name]
    if kind == "ring":
        v = [(math.cos(t), 0, math.sin(t)) for t in np.linspace(0, 2 * math.pi, 32, endpoint=False)] + [(1.0, 0.18, 0), (1.0, -0.18, 0)]
        e = [(i, (i + 1) % 32) for i in range(32)] + [(32, 33)]
    elif kind == "arrow":
        v = [(0, -1, 0), (0, 1, 0), (0.2, 0.75, 0), (-0.2, 0.75, 0), (0.2, -0.75, 0), (-0.2, -0.75, 0)]
        e = [(0, 1), (1, 2), (1, 3), (0, 4), (0, 5)]
    else:
        v = [(x, y, z) for x in (-1, 1) for y in (-1, 1) for z in (-1, 1)]
        e = [(i, j) for i in range(8) for j in range(i) if bin(i ^ j).count("1") == 1]
    me = bpy.data.meshes.new(name)
    me.from_pydata(v, e, [])
    ob = bpy.data.objects.new(name, me)
    ob.hide_render = ob.hide_viewport = True
    ob.use_fake_user = True
    return ob


def loop_path(circles, thickness):
    """Closed belt around circles in a plane: straight runs and arcs. Returns points (n, 2), dense and evenly spaced, and the length."""
    pts = []
    for (x, y), r in circles:
        t = np.linspace(0, 2 * math.pi, 720, endpoint=False)
        pts.append(np.c_[x + (r + thickness) * np.cos(t), y + (r + thickness) * np.sin(t)])
    P = np.concatenate(pts)
    P = P[np.lexsort((P[:, 1], P[:, 0]))]                # the convex hull is what a taut belt does

    def half(Q):
        h = []
        for p in Q:
            while len(h) > 1 and np.cross(np.r_[h[-1] - h[-2], 0], np.r_[p - h[-2], 0])[2] <= 0:
                h.pop()
            h.append(p)
        return h[:-1]
    H = np.array(half(P) + half(P[::-1]))                # counter-clockwise
    seg = np.linalg.norm(np.roll(H, -1, 0) - H, axis=1)
    return H, np.r_[0, np.cumsum(seg)]


class Mechanism:
    def __init__(self, spec):
        self.spec, self.parts = spec, spec["parts"]
        names = [spec["root"], *self.parts]
        missing = [n for n in names if n not in bpy.data.objects]
        if missing:
            sys.exit(f"STOP: no object called {missing}. In the file: {[o.name for o in bpy.data.objects if o.type == 'MESH']}")
        self.ob = {n: bpy.data.objects[n] for n in names}
        self.shape = {n: fp.world_points(o) for n, o in self.ob.items()}
        self.size = float(np.ptp(np.concatenate(list(self.shape.values())), axis=0).max())
        self.fwd = fp.unit(spec.get("forward", [0, -1, 0]))
        self.up = np.array([0, 0, 1.0])
        self.note, self.bones, self.jobs, self.info = [], {}, [], {}
        for n, p in self.parts.items():
            if p.get("parent", spec["root"]) not in names:
                sys.exit(f"STOP: {n} hangs from {p.get('parent')!r}, which is not a part")
        for n in self.parts:
            seen, x = set(), n
            while x in self.parts:
                if x in seen:
                    sys.exit(f"STOP: the parents of {n} run in a circle")
                seen.add(x)
                x = self.parts[x].get("parent", spec["root"])

    # -------- finding what the spec leaves out
    def joint(self, n):
        p = self.parts[n]
        kind = p.get("joint", "fixed")
        at, axis = p.get("at"), p.get("axis")
        V = self.shape[n]
        if kind == "fixed" or at is not None and axis is not None:
            pass
        elif kind in ("turn", "wheel", "hinge", "ball"):
            rev = fp.revolve(V, [np.array(self.ob[n].matrix_world)[:3, k] for k in range(3)])
            hub = self.parts.get(n, {}).get("parent", self.spec["root"])
            if rev and kind in ("turn", "wheel") or rev and kind == "hinge" and rev["width"] > 3 * rev["radius"]:
                at, axis = at if at is not None else rev["centre"], axis if axis is not None else rev["axis"]
                p.setdefault("radius", rev["radius"])
                p.setdefault("teeth", fp.teeth(V, rev))
            elif kind == "hinge":
                _, contacts = fp.describe([self.ob[hub], self.ob[n]], 0.01 * self.size)
                c = next((c for c in contacts if c["kind"] in ("edge", "inside")), None)
                if c:
                    at, axis = at if at is not None else c["at"], axis if axis is not None else c["axis"]
                    if axis is not None and p.get("axis") is None and "limits" in p:      # positive must open away from the frame: decided below
                        p["_guess"] = True
        elif kind == "slider" and axis is not None:
            at = at if at is not None else (V.min(0) + V.max(0)) / 2
        elif kind == "slider":
            rev = fp.revolve(V)
            if rev:
                at, axis = rev["centre"], rev["axis"]
        if kind == "fixed":
            at, axis = at if at is not None else (V.min(0) + V.max(0)) / 2, axis if axis is not None else self.up
        if at is None or axis is None:
            sys.exit(f"STOP: {n} ({kind}): cannot tell {'where' if at is None else 'about which axis'} it moves. Give \"at\" and \"axis\" (find_pivots.py has proposals)")
        at, axis = np.asarray(at, float), fp.unit(axis)
        if kind == "wheel" and axis @ np.cross(self.up, self.fwd) < 0:
            axis = -axis                                 # turning forward is positive on both sides of the vehicle
        self.info[n] = {"kind": kind, "at": at.tolist(), "axis": axis.tolist(), "radius": p.get("radius"), "teeth": p.get("teeth") or 0,
                        "limits": p.get("limits"), "parent": p.get("parent", self.spec["root"]), "guessed_axis": bool(p.get("_guess"))}
        return kind, at, axis

    # -------- declaring bones; built in one go later
    def bone(self, name, M, length, parent, group="Mechanism"):
        self.bones[name] = (np.asarray(M, float), max(length, 1e-3 * self.size), parent, group)
        return name

    def plan(self):
        R, root = self.spec["root"], self.shape[self.spec["root"]]
        base = (root.min(0) + root.max(0)) / 2
        base[2] = min(v[:, 2].min() for v in self.shape.values())
        self.bone("root", basis(base, self.fwd, np.cross(self.fwd, self.up)), 0.2 * self.size, None, "Controls")
        self.bone(R, basis(base, self.up, np.cross(self.fwd, self.up)), 0.08 * self.size, "root", "Parts")
        self.info[R] = {"kind": "root", "at": base.tolist(), "axis": self.up.tolist(), "parent": None}
        for n in self.parts:
            kind, at, axis = self.joint(n)
            V, parent = self.shape[n], self.info[n]["parent"]
            c = (V.min(0) + V.max(0)) / 2
            reach = max(0.35 * np.linalg.norm(np.ptp(V, axis=0)) / 1.7, 0.01 * self.size)
            if kind == "wheel":
                travel = self.parts[n].get("travel", [0, 0])
                steer_axis = basis(at, self.up, self.fwd)
                self.bone(f"{n}.suspension", steer_axis, reach, parent, "Controls")
                self.jobs.append(("slide", f"{n}.suspension", travel))
                self.bone(f"{n}.steer", steer_axis, 0.8 * reach, f"{n}.suspension")
                self.bone(n, basis(at, axis, self.fwd), reach, f"{n}.steer", "Controls")
                self.jobs.append(("turn", n, None))
                self.info[n]["travel"] = travel
                continue
            M = basis(at, axis, c - at)
            group = "Controls" if kind != "fixed" else "Parts"
            if kind == "hinge" and self.info[n]["guessed_axis"] and self.info[n]["limits"] and max(self.info[n]["limits"], key=abs) > 0:
                # sign of a guessed hinge axis: positive swings the free end towards the front
                if np.cross(axis, c - at) @ self.fwd < 0:
                    axis = -axis
                    M = basis(at, axis, c - at)
                    self.info[n]["axis"] = axis.tolist()
                self.note.append(f"{n}: hinge guessed at {np.round(at, 3).tolist()} along {np.round(axis, 3).tolist()}, opening forward. Check it")
            self.bone(n, M, reach, parent, group)
            self.jobs.append({"hinge": ("turn", n, self.info[n]["limits"]), "turn": ("turn", n, self.info[n]["limits"]), "slider": ("slide", n, self.info[n]["limits"]),
                              "ball": ("ball", n, self.info[n]["limits"]), "fixed": ("lock", n, None)}[kind])
        order = {"gears": self.gears, "belt": self.gears, "rack": self.rack, "piston": self.piston, "arm": self.arm, "crank": self.crank, "steer": self.steer, "track": self.track}
        for link in self.spec.get("links", []):
            kind = next((k for k in order if k in link), None)
            if not kind:
                sys.exit(f"STOP: unknown link {link}; use one of {list(order)}")
            order[kind](link)

    def radius(self, n):
        r = self.info[n].get("radius")
        if not r:
            rev = fp.revolve(self.shape[n]) or sys.exit(f"STOP: {n} is not round; give the ratio with \"teeth\" or \"radii\"")
            r = rev["radius"]
        return r

    def gears(self, link):
        belt = "belt" in link
        a, b = link["belt" if belt else "gears"]
        ta, tb = link.get("teeth") or (self.info[a]["teeth"], self.info[b]["teeth"])
        if link.get("radii"):
            ratio, how = link["radii"][0] / link["radii"][1], "radii"
        elif ta and tb and not belt:
            ratio, how = ta / tb, f"{ta} : {tb} teeth"
        else:
            ratio, how = self.radius(a) / self.radius(b), "measured radii"
        same = np.dot(self.info[a]["axis"], self.info[b]["axis"]) > 0
        sign = (1 if belt or link.get("inside") else -1) * (1 if same else -1)
        self.jobs.append(("drive", b, "rot", [("a", a, "ROT_Y")], f"a*{sign * ratio:.8g}"))
        self.info[b]["driven"] = {"by": a, "ratio": sign * ratio, "kind": "belt" if belt else "gear"}
        if not belt and not link.get("inside"):
            d = np.array(self.info[a]["at"]) - np.array(self.info[b]["at"])
            ax = np.array(self.info[a]["axis"])
            gap = np.linalg.norm(d - (d @ ax) * ax)
            ra, rb = self.radius(a), self.radius(b)
            if abs(np.dot(ax, self.info[b]["axis"])) > 0.99 and not 0.8 * (ra + rb) < gap < 1.02 * (ra + rb):
                self.note.append(f"{a} and {b}: centres are {gap:.3f} apart, their rims reach {ra + rb:.3f}: they do not mesh as modelled")
        self.note.append(f"{b} turns {sign * ratio:+.4f} times {a} ({how})")

    def rack(self, link):
        a, b = link["rack"]
        r = link.get("radius") or self.radius(a)
        contact = np.array(self.info[b]["at"]) - np.array(self.info[a]["at"])
        ax, s = np.array(self.info[a]["axis"]), np.array(self.info[b]["axis"])
        side = contact - (contact @ ax) * ax - (contact @ s) * s
        sign = 1 if np.cross(ax, fp.unit(side)) @ s > 0 else -1
        self.jobs.append(("drive", b, "loc", [("a", a, "ROT_Y")], f"a*{sign * r:.8g}"))
        self.info[b]["driven"] = {"by": a, "ratio": sign * r, "kind": "rack"}

    def piston(self, link):
        a, b = link["piston"]
        pa, pb = (np.asarray(x, float) for x in link["at"])
        L = np.linalg.norm(pb - pa)
        for n, here, there, other in ((a, pa, pb, b), (b, pb, pa, a)):
            par = self.info[n]["parent"]
            self.bone(n, basis(here, there - here, self.up), 0.4 * L, par, "Driven")
            self.bone(f"MCH-{n}.eye", basis(here, there - here, self.up), 0.05 * L, par)
            self.jobs = [j for j in self.jobs if j[1] != n] + [("lock", n, None)]
            self.jobs.append(("aim", n, f"MCH-{other}.eye"))
            self.info[n].update(kind="piston", at=here.tolist(), axis=fp.unit(there - here).tolist(), partner=other)
        self.info[a]["rest_length"] = float(L)

    def arm(self, link):
        chain, tip, name = link["arm"], np.asarray(link["tip"], float), link.get("name", "arm")
        pts = [np.array(self.info[n]["at"]) for n in chain] + [tip]
        for n in chain:
            if self.info[n]["kind"] != "hinge":
                sys.exit(f"STOP: arm {name}: {n} is a {self.info[n]['kind']}; an arm is made of hinges")
        for x, y in zip(chain, chain[1:]):
            if self.info[y]["parent"] != x:
                sys.exit(f"STOP: arm {name}: {y} must hang from {x}")
        prev = self.info[chain[0]]["parent"]
        ik = []
        for n, p, q in zip(chain, pts, pts[1:]):
            ax = np.array(self.info[n]["axis"])
            M = np.eye(4)
            y = fp.unit(q - p)
            z = fp.unit(np.cross(ax, y))
            M[:3, 0], M[:3, 1], M[:3, 2], M[:3, 3] = np.cross(y, z), y, z, p
            prev = self.bone(f"MCH-{n}.ik", M, np.linalg.norm(q - p), prev)
            self.bone(f"MCH-{n}.goal", self.bones[n][0], self.bones[n][1], prev)
            ik.append((prev, n, float(np.sign(np.dot(M[:3, 0], ax)))))
        goal = self.bone(f"CTL-{name}", basis(tip, self.up, self.fwd), 0.06 * self.size, "root", "Controls")
        self.jobs.append(("ik", name, ik, goal))
        self.info[f"arm {name}"] = {"kind": "arm", "chain": chain, "tip": tip.tolist(), "goal": goal}

    def crank(self, link):
        c, rod, pis = link["crank"]
        pin, wrist = np.asarray(link["pin"], float), np.asarray(link["wrist"], float)
        C, ax = np.array(self.info[c]["at"]), np.array(self.info[c]["axis"])
        s = np.array(self.info[pis]["axis"])
        if abs(s @ ax) > 0.02:
            sys.exit(f"STOP: {pis} must slide at a right angle to the axis of {c}")
        t = np.cross(ax, s)
        p, w = pin - C, wrist - C
        r = math.hypot(p @ s, p @ t)
        phi, e = math.atan2(p @ t, p @ s), float(w @ t)
        l = math.hypot((w - p) @ s, (w - p) @ t)
        if l <= r + abs(e):
            sys.exit(f"STOP: {rod} is {l:.3f} long, shorter than the throw of {c} ({r:.3f}): the engine would jam")
        up = 1 if (w - p) @ s > 0 else -1
        self.bone(rod, basis(pin, wrist - pin, ax), np.linalg.norm(wrist - pin), c, "Driven")
        self.bone(f"MCH-{pis}.wrist", basis(wrist, s, ax), 0.05 * l, pis)
        self.jobs = [j for j in self.jobs if j[1] not in (rod, pis)] + [("lock", rod, None), ("lock", pis, None), ("aim", rod, f"MCH-{pis}.wrist")]
        y0 = r * math.cos(phi) + up * math.sqrt(l * l - (r * math.sin(phi) - e) ** 2)
        q = f"({r:.7g}*sin(a+{phi:.7g})-{e:.7g})"
        self.jobs.append(("drive", pis, "loc", [("a", c, "ROT_Y")], f"{r:.7g}*cos(a+{phi:.7g})+{up}*sqrt({l * l:.8g}-{q}*{q})-{y0:.8g}"))
        self.info[rod].update(kind="conrod", at=pin.tolist(), length=l)
        self.info[pis].update(kind="crank piston", driven={"by": c, "kind": "crank", "stroke": 2 * r})
        self.note.append(f"{pis}: stroke {2 * r:.4g} with a rod of {l:.4g}")

    def steer(self, link):
        front, rear, most = link["steer"], link["rear"], link.get("max", 35)
        for w in [*front, *rear]:
            if self.info[w]["kind"] != "wheel":
                sys.exit(f"STOP: steer: {w} is not a wheel joint")
        P = lambda w: np.array(self.info[w]["at"])
        mid = np.mean([P(w) for w in rear], 0)
        left = np.cross(self.up, self.fwd)
        base = float(np.mean([(P(w) - mid) @ self.fwd for w in front]))
        if base <= 0:
            sys.exit('STOP: steer: the front wheels lie behind the rear ones. Check "forward"')
        at = np.mean([P(w) for w in front], 0) + self.up * 0.35 * self.size
        ctl = self.bone("steering", basis(at, self.up, self.fwd), 0.1 * self.size, self.spec["root"], "Controls")
        self.jobs.append(("turn", ctl, [-most, most]))
        for w in front:
            y = float((P(w) - mid) @ left)
            self.jobs.append(("drive", f"{w}.steer", "rot", [("a", ctl, "ROT_Y")], f"atan({base:.7g}*tan(a)/({base:.7g}-{y:.7g}*tan(a)))"))
            self.info[w]["steers"] = {"wheelbase": base, "offset": y}
        if link.get("wheel"):
            n = link["wheel"]
            same = np.dot(self.info[n]["axis"], self.up) > 0
            self.jobs.append(("drive", n, "rot", [("a", ctl, "ROT_Y")], f"a*{link.get('ratio', 12) * (1 if same else -1):.6g}"))
            self.info[n]["driven"] = {"by": ctl, "kind": "steering wheel", "ratio": link.get("ratio", 12)}
        self.info["steering"] = {"kind": "steering", "front": front, "rear": rear, "wheelbase": base, "max": most}
        self.note.append(f"steering: wheelbase {base:.3g}, tightest radius of the rear axle {base / math.tan(math.radians(most)):.3g}")

    def track(self, link):
        around, tpl = link["around"], link["track"]
        ob = bpy.data.objects.get(tpl) or sys.exit(f"STOP: no object {tpl!r}")
        ax = np.array(self.info[around[0]]["axis"])
        C = np.array([self.info[w]["at"] for w in around])
        V = fp.world_points(ob)
        lateral = float((V.min(0) + V.max(0)) @ np.abs(ax) / 2 - C[0] @ np.abs(ax))
        u, v = self.fwd, self.up                          # in the plane of the track; the belt runs u to v
        H, s = loop_path([((c @ u, c @ v), self.radius(w)) for c, w in zip(C, around)], link.get("thickness", 0.0))
        pitch = link.get("pitch") or float(np.ptp(V @ u)) * 1.05
        n = round(s[-1] / pitch)
        self.note.append(f"track: {n} links of {pitch:.4g} on a loop of {s[-1]:.4g} (each is off by {abs(s[-1] / n - pitch) / pitch:.1%})")
        plane = C[0] - (C[0] @ u) * u - (C[0] @ v) * v + np.abs(ax) * lateral * (1 if lateral else 0)
        self.belt = {"H": H, "s": s, "n": n, "u": u, "v": v, "plane": plane, "template": tpl, "V": V, "around": around}
        ctl = self.bone(f"CTL-{tpl}", basis(plane + u * H[:, 0].mean() + v * (H[:, 1].max() + 0.1 * self.size), self.fwd, self.up), 0.1 * self.size, self.spec["root"], "Controls")
        self.jobs.append(("slide", ctl, None))
        for w in around:                                  # a track that carries the hull forward runs backwards over the ground
            sign = 1 if np.dot(self.info[w]["axis"], np.cross(self.up, self.fwd)) > 0 else -1
            self.jobs.append(("drive", w, "rot", [("a", ctl, "LOC_Y")], f"a*{sign / (self.radius(w) + 0.5 * link.get('thickness', 0.0)):.8g}"))
            self.info[w]["driven"] = {"by": ctl, "kind": "track", "ratio": sign / self.radius(w)}
        self.info[f"track {tpl}"] = {"kind": "track", "links": n, "pitch": s[-1] / n, "control": ctl, "length": float(s[-1])}

    # -------- making it
    def build(self):
        for j in self.jobs:                               # what a driver moves is no control
            if j[0] == "drive" and self.bones[j[1]][3] == "Controls":
                M, L, p, _ = self.bones[j[1]]
                self.bones[j[1]] = (M, L, p, "Driven")
        spec = self.spec
        data = bpy.data.armatures.new(spec.get("name", "machine"))
        arm = bpy.data.objects.new(spec.get("name", "machine"), data)
        bpy.context.scene.collection.objects.link(arm)
        self.arm = arm
        belt = getattr(self, "belt", None)
        if belt:                                          # links ride on a real curve; their rest places are read from Blender itself
            cu = bpy.data.curves.new(f"PATH-{belt['template']}", "CURVE")
            cu.dimensions, cu.twist_mode = "3D", "MINIMUM"
            sp = cu.splines.new("POLY")
            m = 24 * belt["n"]
            at = np.linspace(0, belt["s"][-1], m, endpoint=False)
            H2 = np.vstack([belt["H"], belt["H"][:1]])
            P = np.stack([np.interp(at, belt["s"], H2[:, k]) for k in (0, 1)], 1)
            P3 = belt["plane"] + P[:, :1] * belt["u"] + P[:, 1:] * belt["v"]
            sp.points.add(m - 1)
            sp.points.foreach_set("co", np.c_[P3, np.ones(m)].ravel())
            sp.use_cyclic_u = True
            cu.use_path = True
            path = bpy.data.objects.new(cu.name, cu)
            bpy.context.scene.collection.objects.link(path)
            path.hide_render = True
            for i in range(belt["n"]):
                self.bone(f"MCH-{belt['template']}.{i:03d}", np.eye(4), 0.02 * self.size, None)
        bl.activate(arm, "EDIT")
        eb = data.edit_bones
        for n, (M, L, _, _) in self.bones.items():
            e = eb.new(n)
            e.head, e.tail = (0, 0, 0), (0, L, 0)
            e.matrix = Matrix(M.tolist())
            e.use_deform = False
        for n, (_, _, p, _) in self.bones.items():
            if p:
                eb[n].parent = eb[p]
        bpy.ops.object.mode_set(mode="OBJECT")
        P = arm.pose.bones
        if belt:
            for i in range(belt["n"]):
                c = P[f"MCH-{belt['template']}.{i:03d}"].constraints.new("FOLLOW_PATH")
                c.target, c.use_fixed_location, c.use_curve_follow = path, True, True
                c.forward_axis, c.up_axis = "FORWARD_Y", "UP_Z"
                c.offset_factor = i / belt["n"]
            bl.refresh(arm)
            self.lay_links(arm, P, belt)
            P = arm.pose.bones
        groups = {}
        for n, (_, _, _, g) in self.bones.items():
            if g not in groups:
                groups[g] = data.collections.new(g)
            groups[g].assign(data.bones[n])
        if "Mechanism" in groups:
            groups["Mechanism"].is_visible = False
        for n in self.bones:
            P[n].rotation_mode = "XYZ"
        for j in self.jobs:
            getattr(self, "do_" + j[0])(P, *j[1:])
        root = P["root"]
        root.custom_shape, root.custom_shape_scale_xyz = widget("ring"), (1.2,) * 3
        root.custom_shape_rotation_euler = (math.pi / 2, 0, 0)
        root.rotation_mode = "XYZ"
        # one part, one bone, weight 1: rigid by construction, and any exporter understands it
        for n, ob in self.ob.items():
            self.bind(ob, n)
        for b in data.bones:
            b.use_deform = b.name in self.ob or bool(belt and b.name.startswith(f"{belt['template']}.") and b.name[-3:].isdigit())
        arm["mechanism"] = json.dumps({"info": self.info, "forward": self.fwd.tolist(), "root": spec["root"], "size": self.size})
        arm.show_in_front = True
        bl.refresh(arm)
        return arm

    def bind(self, ob, bone):
        W = ob.matrix_world.copy()
        if ob.data.users > 1:
            ob.data = ob.data.copy()
        ob.parent = None
        for c in list(ob.constraints):
            ob.constraints.remove(c)
        if ob.animation_data:
            ob.animation_data_clear()
        ob.data.transform(W, shape_keys=True)
        if W.determinant() < 0:
            ob.data.flip_normals()
        ob.matrix_world = Matrix.Identity(4)
        ob.vertex_groups.clear()
        ob.vertex_groups.new(name=bone).add(range(len(ob.data.vertices)), 1.0, "REPLACE")
        for m in [m for m in ob.modifiers if m.type == "ARMATURE"]:
            ob.modifiers.remove(m)
        ob.modifiers.new("Armature", "ARMATURE").object = self.arm
        ob.parent = self.arm

    def lay_links(self, arm, P, belt):
        tpl = bpy.data.objects[belt["template"]]
        frames = [np.array(P[f"MCH-{belt['template']}.{i:03d}"].matrix) for i in range(belt["n"])]
        V, u, v = belt["V"], belt["u"], belt["v"]
        c = (V.min(0) + V.max(0)) / 2
        H2 = np.vstack([belt["H"], belt["H"][:1]])
        bl.activate(arm, "EDIT")
        for i, M in enumerate(frames):
            e = arm.data.edit_bones.new(f"{belt['template']}.{i:03d}")
            e.head, e.tail = (0, 0, 0), (0, 0.4 * belt["s"][-1] / belt["n"], 0)
            e.matrix = Matrix(M.tolist()).normalized()
            e.parent = arm.data.edit_bones[self.spec["root"]]
            self.bones[e.name] = (M, 0, None, "Driven")
        bpy.ops.object.mode_set(mode="OBJECT")
        ctl = f"CTL-{belt['template']}"
        L = belt["s"][-1]
        for i in range(belt["n"]):
            s = i / belt["n"] * L
            a, b = (np.array([np.interp((s + d) % L, belt["s"], H2[:, k]) for k in (0, 1)]) for d in (-1e-3 * L, 1e-3 * L))
            t = fp.unit((b - a)[0] * u + (b - a)[1] * v)
            here = belt["plane"] + ((a + b) / 2)[0] * u + ((a + b) / 2)[1] * v
            out = fp.unit(np.cross(t, np.cross(u, v)))    # away from the wheels
            side = np.cross(u, v)
            # the template lies flat: its length runs along `forward`, its top is up; on the loop its top looks outwards
            R = np.stack([t, side, out], 1) @ np.stack([u, side, np.cross(u, side)], 1).T
            cp = tpl.copy()
            cp.data = tpl.data.copy()
            cp.name = f"{belt['template']}_{i:03d}"
            cp.data.transform(tpl.matrix_world)
            cp.matrix_world = Matrix.Identity(4)
            T = np.eye(4)
            T[:3, :3], T[:3, 3] = R, here - R @ c
            cp.data.transform(Matrix(T.tolist()))
            bpy.context.scene.collection.objects.link(cp)
            n = f"{belt['template']}.{i:03d}"
            self.bind(cp, n)
            pb = arm.pose.bones[n]
            for kind in ("COPY_LOCATION", "COPY_ROTATION"):
                k = pb.constraints.new(kind)
                k.target, k.subtarget = arm, f"MCH-{belt['template']}.{i:03d}"
            pb.lock_location = pb.lock_rotation = pb.lock_scale = (True,) * 3
            c_ = arm.pose.bones[f"MCH-{belt['template']}.{i:03d}"].constraints[0]
            d = c_.driver_add("offset_factor").driver
            self.wire(d, [("a", ctl, "LOC_Y")], f"{i / belt['n']:.9g}-a*{1 / L:.9g}-floor({i / belt['n']:.9g}-a*{1 / L:.9g})")
        bpy.data.objects.remove(tpl)
        self.ob.pop(belt["template"], None)

    # -------- the kinds of joints and couplings
    def wire(self, d, sources, expr):
        d.type = "SCRIPTED"
        for var, bone, channel in sources:
            v = d.variables.new()
            v.name, v.type = var, "TRANSFORMS"
            t = v.targets[0]
            t.id, t.bone_target, t.transform_type, t.transform_space = self.arm, bone, channel, "LOCAL_SPACE"
            if channel.startswith("ROT"):
                t.rotation_mode = "XYZ"
        if any(c.startswith("ROT") for _, _, c in sources):      # a control channel, read as typed: several turns stay several turns
            for v, (var, bone, channel) in zip(d.variables, sources):
                v.type = "SINGLE_PROP"
                v.targets[0].id = self.arm
                v.targets[0].data_path = f'pose.bones["{bone}"].rotation_euler[1]'
        d.expression = expr
        if len(expr) > 255:
            sys.exit(f"STOP: driver expression too long: {expr}")

    def do_turn(self, P, n, limits):
        b = P[n]
        b.lock_location, b.lock_rotation, b.lock_scale = (True,) * 3, (True, False, True), (True,) * 3
        b.custom_shape = widget("ring")
        if limits:
            c = b.constraints.new("LIMIT_ROTATION")
            c.owner_space, c.use_transform_limit = "LOCAL", True
            c.use_limit_x = c.use_limit_y = c.use_limit_z = True
            c.min_y, c.max_y = (math.radians(x) for x in limits)

    def do_slide(self, P, n, limits):
        b = P[n]
        b.lock_location, b.lock_rotation, b.lock_scale = (True, False, True), (True,) * 3, (True,) * 3
        b.custom_shape = widget("arrow")
        if limits:
            c = b.constraints.new("LIMIT_LOCATION")
            c.owner_space, c.use_transform_limit = "LOCAL", True
            for k in "xyz":
                setattr(c, f"use_min_{k}", True)
                setattr(c, f"use_max_{k}", True)
            c.min_y, c.max_y = limits

    def do_ball(self, P, n, limits):
        b = P[n]
        b.lock_location, b.lock_scale = (True,) * 3, (True,) * 3
        b.custom_shape = widget("ring")
        if limits:
            c = b.constraints.new("LIMIT_ROTATION")
            c.owner_space, c.use_transform_limit = "LOCAL", True
            for k, x in zip("xzy", limits):
                setattr(c, f"use_limit_{k}", True)
                setattr(c, f"min_{k}", -math.radians(x))
                setattr(c, f"max_{k}", math.radians(x))

    def do_lock(self, P, n, _):
        b = P[n]
        b.lock_location = b.lock_rotation = b.lock_scale = (True,) * 3

    def do_aim(self, P, n, target):
        c = P[n].constraints.new("DAMPED_TRACK")
        c.target, c.subtarget, c.track_axis = self.arm, target, "TRACK_Y"

    def do_drive(self, P, n, channel, sources, expr):
        b = P[n]
        b.lock_location = b.lock_rotation = (True,) * 3
        d = b.driver_add("rotation_euler" if channel == "rot" else "location", 1).driver
        self.wire(d, sources, expr)
        b.custom_shape = None

    def do_ik(self, P, name, chain, goal):
        P[goal].custom_shape = widget("cube")
        P[goal].lock_scale = (True,) * 3
        P[goal][f"ik_{name}"] = 0.0
        P[goal].id_properties_ui(f"ik_{name}").update(min=0.0, max=1.0, description="0: turn the joints yourself, 1: the arm follows this control")
        last = P[chain[-1][0]]
        c = last.constraints.new("IK")
        c.target, c.subtarget, c.chain_count, c.use_stretch, c.iterations = self.arm, goal, len(chain), False, 200
        for ik, n, sign in chain:
            b = P[ik]
            b.lock_ik_y = b.lock_ik_z = True
            lim = self.info[n]["limits"]
            if lim:
                b.use_ik_limit_x = True
                lo, hi = sorted(math.radians(x) * sign for x in lim)
                b.ik_min_x, b.ik_max_x = lo, hi
            k = P[n].constraints.new("COPY_ROTATION")
            k.target, k.subtarget, k.name = self.arm, f"MCH-{n}.goal", "IK"
            d = k.driver_add("influence").driver
            d.type = "SCRIPTED"
            v = d.variables.new()
            v.name = "a"
            v.targets[0].id, v.targets[0].data_path = self.arm, f'pose.bones["{goal}"]["ik_{name}"]'
            d.expression = "a"


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("file")
    ap.add_argument("spec")
    ap.add_argument("out")
    ap.add_argument("--keep-others", action="store_true", help="leave objects that are not part of the machine in the file")
    a = ap.parse_args(bl.script_args())
    spec = json.load(open(a.spec, encoding="utf-8"))
    bl.open_file(a.file)
    bpy.context.view_layer.update()
    m = Mechanism(spec)
    m.plan()
    arm = m.build()
    if not a.keep_others:
        for o in list(bpy.data.objects):
            if o != arm and o.parent != arm and not o.name.startswith(("WGT-", "PATH-")):
                bpy.data.objects.remove(o)
    for x in m.note:
        print("  " + x)
    ctl = [n for n, b in m.bones.items() if b[3] == "Controls"]
    print(f"BUILT {arm.name}: {len(m.ob)} parts, {len(m.bones)} bones, controls: {', '.join(ctl)}")
    bl.save(a.out)
    print("SAVED " + a.out)


if __name__ == "__main__":
    main()
