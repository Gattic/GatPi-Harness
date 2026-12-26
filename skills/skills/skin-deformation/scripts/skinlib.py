"""Skin weights as numpy arrays: read, reason about, write back. Shared by the scripts in this folder.

W is (vertices x bones), positions are in armature space, triangles index vertices. Coincident vertices (UV or normal
splits) are welded for every neighbourhood question, because to a skinning defect a split seam is still one surface.
"""
import bpy
import numpy as np

import bl


class Skin:
    def __init__(self, mesh, arm):
        self.mesh, self.arm = mesh, arm
        me = mesh.data
        n = len(me.vertices)
        src = me.shape_keys.reference_key.data if me.shape_keys else me.vertices
        co = np.empty(n * 3, np.float32)
        src.foreach_get("co", co)
        to_arm = np.array(arm.matrix_world.inverted() @ mesh.matrix_world)
        self.V = co.reshape(-1, 3).astype(np.float64) @ to_arm[:3, :3].T + to_arm[:3, 3]
        me.calc_loop_triangles()
        tri = np.empty(len(me.loop_triangles) * 3, np.int32)
        me.loop_triangles.foreach_get("vertices", tri)
        self.F = tri.reshape(-1, 3)
        edge = np.empty(len(me.edges) * 2, np.int32)
        me.edges.foreach_get("vertices", edge)
        self.E = edge.reshape(-1, 2)

        self.bones = [b.name for b in arm.data.bones if b.use_deform and b.name in mesh.vertex_groups]
        self.col = {b: i for i, b in enumerate(self.bones)}
        group = {mesh.vertex_groups[b].index: i for b, i in self.col.items()}
        self.other_groups = [g.name for g in mesh.vertex_groups if g.index not in group]
        self.W = np.zeros((n, len(self.bones)), np.float32)
        for v in me.vertices:
            for g in v.groups:
                j = group.get(g.group)
                if j is not None:
                    self.W[v.index, j] = g.weight

        size = float(np.linalg.norm(np.ptp(self.V, axis=0))) or 1.0
        key = np.round(self.V / (size * 1e-6)).astype(np.int64)
        _, self.weld = np.unique(key, axis=0, return_inverse=True)
        self.weld = self.weld.ravel()
        self.size = size
        self.part = self._parts()

    # -------- topology on the welded surface
    def _components(self, n, pairs):
        label = np.arange(n)
        while len(pairs):                               # pointer jumping: a handful of passes, no Python loop per vertex
            a, b = label[pairs[:, 0]], label[pairs[:, 1]]
            low = np.minimum(a, b)
            new = label.copy()
            np.minimum.at(new, a, low)
            np.minimum.at(new, b, low)
            new = new[new]
            if np.array_equal(new, label):
                break
            label = new
        return label

    def _parts(self):
        """Loose part id per vertex."""
        w = self.weld
        lab = self._components(w.max() + 1, np.unique(np.sort(w[self.E], axis=1), axis=0))
        return lab[w]

    def islands(self, mask):
        """Connected components of the masked vertices; -1 outside the mask."""
        w = self.weld
        inside = np.zeros(w.max() + 1, bool)
        inside[w[mask]] = True
        e = w[self.E]
        e = e[inside[e[:, 0]] & inside[e[:, 1]]]
        lab = self._components(len(inside), e)
        out = lab[w]
        out[~inside[w]] = -1
        return out

    def smooth(self, X, amount, passes):
        """Laplacian smoothing of per-vertex rows over the welded surface. `amount` is 0..1 per vertex."""
        w, m = self.weld, self.weld.max() + 1
        count = np.bincount(w, minlength=m)[:, None]
        Y = np.zeros((m, X.shape[1]))
        np.add.at(Y, w, X)
        Y /= count
        a = np.zeros(m)
        np.maximum.at(a, w, amount)
        e = np.unique(np.sort(w[self.E], axis=1), axis=0)
        e = e[e[:, 0] != e[:, 1]]
        deg = np.bincount(e.ravel(), minlength=m)[:, None]
        for _ in range(passes):
            s = np.zeros_like(Y)
            np.add.at(s, e[:, 0], Y[e[:, 1]])
            np.add.at(s, e[:, 1], Y[e[:, 0]])
            Y += a[:, None] * (s / np.maximum(deg, 1) - Y) * (deg > 0)
        return Y[w]

    # -------- bones
    def head(self, b):
        return np.array(self.arm.data.bones[b].head_local)

    def tail(self, b):
        return np.array(self.arm.data.bones[b].tail_local)

    def along(self, a, b):
        """Per vertex: position along the segment a-b (0..1) and distance from its axis."""
        d = b - a
        L2 = float(d @ d) or 1e-12
        t = (self.V - a) @ d / L2
        return t, np.linalg.norm(self.V - a - t[:, None] * d, axis=1)

    def segment_distance(self, a, b):
        d = b - a
        t = np.clip((self.V - a) @ d / (float(d @ d) or 1e-12), 0, 1)
        return np.linalg.norm(self.V - a - t[:, None] * d, axis=1)

    # -------- evaluated state
    def posed(self):
        """Evaluated vertices in armature space."""
        dg = bpy.context.evaluated_depsgraph_get()
        ev = self.mesh.evaluated_get(dg)
        co = np.empty(len(ev.data.vertices) * 3, np.float32)
        ev.data.vertices.foreach_get("co", co)
        t = np.array(self.arm.matrix_world.inverted() @ ev.matrix_world)
        return co.reshape(-1, 3).astype(np.float64) @ t[:3, :3].T + t[:3, 3]

    def matrices(self):
        """Rest-to-pose 4x4 per bone, in armature space."""
        P, B = self.arm.pose.bones, self.arm.data.bones
        return np.array([np.array(P[b].matrix @ B[b].matrix_local.inverted()) for b in self.bones])

    def normalised(self):
        s = self.W.sum(1, keepdims=True)
        return np.divide(self.W, s, out=np.zeros_like(self.W), where=s > 1e-8)

    # -------- write back
    def write(self, W, names=None, tolerance=0.0):
        """Replace the weights of the deform groups; other groups (masks, cloth pins) are left alone."""
        names = names or self.bones
        mesh = self.mesh
        everyone = list(range(len(mesh.data.vertices)))
        for j, name in enumerate(names):
            g = mesh.vertex_groups.get(name) or mesh.vertex_groups.new(name=name)
            g.remove(everyone)
            idx = np.flatnonzero(W[:, j] > tolerance)
            values = np.round(W[idx, j].astype(np.float64), 6)
            order = np.argsort(values, kind="stable")
            idx, values = idx[order], values[order]
            cuts = np.flatnonzero(np.diff(values)) + 1  # one call per distinct value: far fewer calls than one per vertex
            for chunk, val in zip(np.split(idx, cuts), values[np.r_[0, cuts]] if len(values) else []):
                g.add(chunk.tolist(), float(val), "REPLACE")


def limit(W, count=4):
    """Keep the strongest influences and renormalise, so the sum is exactly preserved per vertex."""
    if W.shape[1] > count:
        cut = np.partition(W, -count, axis=1)[:, -count][:, None]
        keep = W >= np.maximum(cut, 1e-12)
        extra = keep.sum(1) > count                     # ties
        for i in np.flatnonzero(extra):
            on = np.argsort(-W[i], kind="stable")[:count]
            keep[i] = False
            keep[i, on] = True
        W = np.where(keep, W, 0)
    s = W.sum(1, keepdims=True)
    return np.divide(W, s, out=np.zeros_like(W), where=s > 1e-8)


def stretch(rest, posed, F):
    """Two principal stretches per triangle and the rest area. 1 means unchanged."""
    a, b = rest[F[:, 1]] - rest[F[:, 0]], rest[F[:, 2]] - rest[F[:, 0]]
    p, q = posed[F[:, 1]] - posed[F[:, 0]], posed[F[:, 2]] - posed[F[:, 0]]
    la = np.maximum(np.linalg.norm(a, axis=1), 1e-12)
    x = np.einsum("ij,ij->i", a, b) / la
    h = np.linalg.norm(np.cross(a, b), axis=1) / la
    ok = h > 1e-4 * la
    h = np.maximum(h, 1e-12)
    u = p / la[:, None]
    v = (q - x[:, None] * u) / h[:, None]
    uu, vv, uv = (np.einsum("ij,ij->i", i, j) for i, j in ((u, u), (v, v), (u, v)))
    root = np.hypot(uu - vv, 2 * uv)
    hi = np.sqrt(np.maximum((uu + vv + root) / 2, 0))
    lo = np.sqrt(np.maximum((uu + vv - root) / 2, 0))
    return lo, hi, 0.5 * la * h, ok


def meshes_of(arm, name=None):
    out = [o for o in bl.skinned_meshes(arm) if name in (None, o.name)]
    if not out:
        raise SystemExit(f"No skinned mesh{f' named {name}' if name else ''} on {arm.name}")
    return out
