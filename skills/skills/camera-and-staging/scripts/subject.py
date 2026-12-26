"""What a camera looks at: named places on a figure (crown, eyes, chin, collar, chest, waist, thigh, knee, sole) that follow its animation, or the
box of any object. Used by stage_shot.py and shot_check.py."""
import math
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
sys.dont_write_bytecode = True  # skills are installed by digest: leave no __pycache__ beside the scripts
import bpy
import numpy as np
from mathutils import Vector

import bl
import bonemap


class Subject:
    """marks(f) -> {place: world position}; facing(f) -> flat unit vector the figure faces; cloud(f) -> points to keep in frame."""

    def __init__(self, name):
        self.name = name
        self.ob = bpy.data.objects.get(name) or sys.exit(f"STOP: no object {name!r}; there are {[o.name for o in bpy.context.scene.objects if o.type in ('ARMATURE', 'MESH')][:40]}")
        self.memory, self.kind = {}, "object"
        if self.ob.type == "ARMATURE":
            try:
                self.build(bonemap.flat(bonemap.load(self.ob)[0]) if isinstance(bonemap.load(self.ob), tuple) else bonemap.flat(bonemap.load(self.ob)))
                self.kind = "figure"
            except (ValueError, KeyError, StopIteration, IndexError, SystemExit):      # not a humanoid: treated as an object
                pass
        self.meshes = [self.ob] if self.ob.type == "MESH" else [o for o in bpy.context.scene.objects if o.type == "MESH" and (o.find_armature() == self.ob or self.ob in self.chain(o))]
        if self.kind == "object" and not self.meshes and self.ob.type != "EMPTY":
            self.meshes = [self.ob]

    @staticmethod
    def chain(o):
        while o:
            yield o
            o = o.parent

    def build(self, roles):
        arm = self.ob
        rest = lambda b: np.array(bl.rest_head(arm, b))
        get = lambda *r: next((roles[x] for x in r if x in roles), None)
        head = get("head") or sys.exit("no head")
        pel = get("pelvis", "hips")
        spine = [roles[k] for k in sorted((k for k in roles if k.startswith("spine")), key=lambda s: int(s.split(".")[1]) if "." in s else 0)]
        # the skull: skin that belongs to the head bone and what hangs on it, without hair that hangs below the chin
        P, face = [], []
        below = {head} | {b.name for b in arm.data.bones[head].children_recursive}
        for me in bl.skinned_meshes(arm):
            gi = {g.index: g.name for g in me.vertex_groups}
            for v in me.data.vertices:
                if v.groups:
                    g = max(v.groups, key=lambda g: g.weight)
                    if gi.get(g.group) in below and g.weight > 0.5:
                        P.append(me.matrix_world @ v.co)
                        face.append(gi.get(g.group) == head)
        hj = rest(head)
        toes = [r for s in "LR" for r in [get(f"toe.{s}", f"ball.{s}", f"toes.{s}")] if r]
        feet = [get(f"foot.{s}") for s in "LR"]
        soles = [rest(f) for f in feet if f]
        ground = min([0.0 if abs(p[2]) < 0.2 * abs(hj[2]) else p[2] for p in soles], default=0.0)
        tall = hj[2] - ground
        fwd = np.array([0, -1.0, 0])
        if len(toes) == 2:
            fwd = sum(rest(t) - rest(f) for t, f in zip(toes, feet))
        elif len(soles) == 2:
            side = rest(feet[0]) - rest(feet[1])
            fwd = np.cross(side, [0, 0, 1.0])
        fwd = np.array([fwd[0], fwd[1], 0]) / max(np.linalg.norm(fwd[:2]), 1e-9)
        if P:
            Q = np.array([list(p) for p in P])
            F = Q[np.array(face)] if np.any(face) else Q
            crown = np.percentile(Q[:, 2], 99.7)
            ahead = F[(F - hj) @ fwd > 0.3 * ((F - hj) @ fwd).max()]
            chin = float(np.clip(np.percentile(ahead[:, 2], 2), hj[2] - 0.05 * tall, hj[2] + 0.06 * tall))
        else:
            crown, chin = hj[2] + 0.13 * tall, hj[2]
        mid = np.array([hj[0], hj[1], 0])
        nose = fwd * 0.05 * tall
        up = lambda z, extra=0: np.array([mid[0], mid[1], z]) + extra
        neck = get("neck.0", "neck") or head
        nz, pz = rest(neck)[2], rest(pel)[2]
        chest = spine[-1] if spine else pel
        belly = spine[0] if spine else pel
        self.marks_ = {"crown": (head, up(crown)), "eyes": (head, up((crown + chin) / 2, nose)), "chin": (head, up(chin, nose)), "collar": (chest, up(nz - 0.02 * tall)), "chest": (chest, up(nz - 0.33 * (nz - pz))),
                       "waist": (belly, up(pz + 0.28 * (nz - pz)))}
        for s in "LR":
            hip, knee, foot = get(f"thigh.{s}", f"upleg.{s}"), get(f"shin.{s}", f"calf.{s}"), get(f"foot.{s}")
            if hip and knee and foot:
                a, b, c = rest(hip), rest(knee), rest(foot)
                self.marks_[f"thigh.{s}"] = (hip, a + 0.55 * (b - a))
                self.marks_[f"knee.{s}"] = (knee, b)
                self.marks_[f"ankle.{s}"] = (foot, c)
                self.marks_[f"sole.{s}"] = (foot, np.array([c[0], c[1], ground]) + 0.04 * tall * fwd)
            hand = get(f"hand.{s}")
            if hand:
                self.marks_[f"hand.{s}"] = (hand, np.array(bl.rest_tail(arm, hand)))
                self.marks_[f"elbow.{s}"] = (get(f"forearm.{s}", f"lowerarm.{s}") or hand, rest(get(f"forearm.{s}", f"lowerarm.{s}") or hand))
        self.height = float(crown - ground)
        self.fwd, self.pel, self.headbone = fwd, pel, head
        self.inv = {b: np.linalg.inv(np.array(bl.rest_world(arm, b))) for b in {b for b, _ in self.marks_.values()} | {pel, head}}

    def at(self, f):
        if f not in self.memory:
            bl.set_frame(f)
            if self.kind == "figure":
                W = {b: np.array(bl.world(self.ob, b)) @ i for b, i in self.inv.items()}
                m = {k: (W[b] @ np.r_[p, 1])[:3] for k, (b, p) in self.marks_.items()}
                flat = lambda b: (W[b][:3, :3] @ self.fwd) * (1, 1, 0)
                body, look = flat(self.pel), W[self.headbone][:3, :3] @ self.fwd
                self.memory[f] = (m, body / max(np.linalg.norm(body), 1e-9), look / max(np.linalg.norm(look), 1e-9), np.array(list(m.values())))
            else:
                dep = bpy.context.evaluated_depsgraph_get()
                pts = []
                for o in self.meshes:
                    e = o.evaluated_get(dep)
                    pts += [list(e.matrix_world @ Vector(c)) for c in e.bound_box]
                pts = np.array(pts) if pts else np.array([list(self.ob.evaluated_get(dep).matrix_world.translation)] * 2)
                lo, hi = pts.min(0), pts.max(0)
                c = (lo + hi) / 2
                R = np.array(self.ob.evaluated_get(dep).matrix_world)[:3, :3]
                d = R @ [0, -1, 0] * (1, 1, 0)
                d = d / max(np.linalg.norm(d), 1e-9)
                z = lambda t: np.array([c[0], c[1], lo[2] + t * (hi[2] - lo[2])])
                m = {"crown": z(1), "eyes": z(0.75), "chin": z(0.65), "collar": z(0.6), "chest": z(0.5), "waist": z(0.35), "thigh.L": z(0.2), "knee.L": z(0.12), "ankle.L": z(0.02), "sole.L": z(0), "centre": c}
                self.height = max(float(hi[2] - lo[2]), 1e-6) if not getattr(self, "height", 0) else self.height
                self.memory[f] = (m, d, d, pts)
        return self.memory[f]

    def skin(self, f, most=4000):
        """Points of the figure's surface in the world at frame f."""
        bl.set_frame(f)
        dep = bpy.context.evaluated_depsgraph_get()
        out = []
        for o in self.meshes:
            if o.hide_render:
                continue
            ev = o.evaluated_get(dep)
            me = ev.to_mesh()
            c = np.zeros(len(me.vertices) * 3)
            me.vertices.foreach_get("co", c)
            M = np.array(ev.matrix_world)
            out.append(c.reshape(-1, 3)[:: max(1, len(me.vertices) * len(self.meshes) // most)] @ M[:3, :3].T + M[:3, 3])
            ev.to_mesh_clear()
        return np.concatenate(out) if out else self.at(f)[3]


def place(m, name):
    """A mark by name; pairs (sole, knee, thigh, ankle) give the lower of left and right for the frame's edge."""
    if name in m:
        return m[name]
    both = [m[k] for k in (name + ".L", name + ".R") if k in m]
    return min(both, key=lambda p: p[2])


class Lens:
    """A pinhole: world point -> frame coordinates -1..1 (right, up) and distance along the axis."""

    def __init__(self, pos, R, lens, sensor=36.0, ratio=16 / 9):
        self.pos, self.R, self.kx, self.ky = np.asarray(pos, float), np.asarray(R, float), 2 * lens / sensor, 2 * lens / sensor * ratio

    def see(self, p):
        q = (np.atleast_2d(p) - self.pos) @ self.R
        d = np.maximum(-q[:, 2], 1e-9)
        return np.c_[self.kx * q[:, 0] / d, self.ky * q[:, 1] / d, -q[:, 2]]


def frame_ratio(sc):
    r = sc.render
    return r.resolution_x * r.pixel_aspect_x / (r.resolution_y * r.pixel_aspect_y)


def look(b, yaw=0.0, pitch=0.0):
    """Camera axes for a camera that sits in direction b from what it looks at, turned a little by yaw (right) and pitch (up), in radians. Level."""
    def axes(b):
        b = b / np.linalg.norm(b)
        up = np.array([0, 0, 1.0]) if abs(b[2]) < 0.999 else np.array([0, 1.0, 0])
        x = np.cross(up, b)
        x /= np.linalg.norm(x)
        return np.stack([x, np.cross(b, x), b], 1)
    R = axes(np.asarray(b, float))
    return axes(R @ np.array([-math.sin(yaw) * math.cos(pitch), -math.sin(pitch), math.cos(yaw) * math.cos(pitch)]))
