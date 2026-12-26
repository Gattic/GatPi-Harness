"""Inspect a character .glb/.gltf the way a strict importer would. Plain Python + numpy, no Blender needed.

    python check_glb.py char.glb [--influences 4] [--loops walk,run] [--json out.json]

STOP  breaks in a viewer or engine      FIX  loads, but wrong or fragile      NOTE  know about it
"""
import argparse
import base64
import json
import os
import struct
import sys

import numpy as np

TYPES = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4, "MAT2": 4, "MAT3": 9, "MAT4": 16}
DTYPE = {5120: np.int8, 5121: np.uint8, 5122: np.int16, 5123: np.uint16, 5125: np.uint32, 5126: np.float32}
FULL = {5120: 127.0, 5121: 255.0, 5122: 32767.0, 5123: 65535.0}


class Report:
    def __init__(self):
        self.rows = []

    def add(self, level, what, detail="", do=""):
        self.rows.append((level, what, str(detail), do))

    def show(self):
        order = {"STOP": 0, "FIX": 1, "NOTE": 2}
        for lv, what, detail, do in sorted(self.rows, key=lambda r: order[r[0]]):
            print(f"{lv:5s} {what}" + (f": {detail}" if detail else ""))
            if do:
                print(f"      -> {do}")
        n = {k: sum(r[0] == k for r in self.rows) for k in order}
        print(f"{n['STOP']} STOP, {n['FIX']} FIX, {n['NOTE']} NOTE")
        return n["STOP"]


class File:
    def __init__(self, path):
        raw = open(path, "rb").read()
        self.dir, self.bin = os.path.dirname(os.path.abspath(path)), None
        if raw[:4] == b"glTF":
            version, total = struct.unpack_from("<II", raw, 4)
            if version != 2 or total != len(raw):
                sys.exit(f"STOP: broken GLB header (version {version}, says {total} bytes, has {len(raw)})")
            at = 12
            while at < total:
                size, kind = struct.unpack_from("<I4s", raw, at)
                chunk = raw[at + 8:at + 8 + size]
                if kind == b"JSON":
                    self.j = json.loads(chunk)
                elif kind == b"BIN\0":
                    self.bin = chunk
                at += 8 + size
        else:
            self.j = json.loads(raw)
        self.cache = {}

    def get(self, key):
        return self.j.get(key, [])

    def buffer(self, i):
        if i not in self.cache:
            uri = self.j["buffers"][i].get("uri")
            if uri is None:
                self.cache[i] = self.bin
            elif uri.startswith("data:"):
                self.cache[i] = base64.b64decode(uri.split(",", 1)[1])
            else:
                self.cache[i] = open(os.path.join(self.dir, uri), "rb").read()
        return self.cache[i]

    def accessor(self, i, raw=False):
        a = self.j["accessors"][i]
        n, w, dt = a["count"], TYPES[a["type"]], DTYPE[a["componentType"]]
        if "bufferView" in a:
            v = self.j["bufferViews"][a["bufferView"]]
            buf = self.buffer(v["buffer"])
            at, size = v.get("byteOffset", 0) + a.get("byteOffset", 0), np.dtype(dt).itemsize * w
            step = v.get("byteStride") or size
            if step == size:
                out = np.frombuffer(buf, dt, n * w, at).reshape(n, w)
            else:
                rows = np.frombuffer(buf, np.uint8, step * (n - 1) + size, at)
                out = np.stack([np.frombuffer(rows[k * step:k * step + size].tobytes(), dt) for k in range(n)])
        else:
            out = np.zeros((n, w), dt)
        if a.get("sparse"):
            sp, out = a["sparse"], out.copy()
            vi, vv = self.j["bufferViews"][sp["indices"]["bufferView"]], self.j["bufferViews"][sp["values"]["bufferView"]]
            idx = np.frombuffer(self.buffer(vi["buffer"]), DTYPE[sp["indices"]["componentType"]], sp["count"], vi.get("byteOffset", 0) + sp["indices"].get("byteOffset", 0))
            out[idx] = np.frombuffer(self.buffer(vv["buffer"]), dt, sp["count"] * w, vv.get("byteOffset", 0) + sp["values"].get("byteOffset", 0)).reshape(-1, w)
        if a.get("normalized") and not raw:
            return np.maximum(out.astype(np.float64) / FULL[a["componentType"]], -1)
        return out if raw else out.astype(np.float64)


def quat_mat(q):
    x, y, z, w = q / np.linalg.norm(q)
    return np.array([[1 - 2 * (y * y + z * z), 2 * (x * y - w * z), 2 * (x * z + w * y)], [2 * (x * y + w * z), 1 - 2 * (x * x + z * z), 2 * (y * z - w * x)], [2 * (x * z - w * y), 2 * (y * z + w * x), 1 - 2 * (x * x + y * y)]])


def local(n):
    if "matrix" in n:
        return np.array(n["matrix"], float).reshape(4, 4).T
    M = np.eye(4)
    M[:3, :3] = quat_mat(np.array(n.get("rotation", [0, 0, 0, 1]), float)) * np.array(n.get("scale", [1, 1, 1]), float)
    M[:3, 3] = n.get("translation", [0, 0, 0])
    return M


def few(names, k=6):
    names = list(names)
    return ", ".join(map(str, names[:k])) + (f" and {len(names) - k} more" if len(names) > k else "")


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("file")
    ap.add_argument("--influences", type=int, default=4)
    ap.add_argument("--loops", default="", help="comma separated clips that must close (or 'all')")
    ap.add_argument("--json")
    a = ap.parse_args()
    f, rep = File(a.file), Report()
    J, nodes = f.j, f.get("nodes")
    name = lambda i: nodes[i].get("name", f"node {i}")
    packed = [x for x in J.get("extensionsUsed", []) if x in ("EXT_meshopt_compression", "KHR_meshopt_compression", "KHR_draco_mesh_compression")]
    if packed:
        rep.add("NOTE", "compressed", few(packed), "The viewer needs the matching decoder. This check cannot read compressed data: run it on the file before compression")
        rep.show()
        return
    parent = {}
    for i, n in enumerate(nodes):
        for c in n.get("children", []):
            if c in parent:
                rep.add("STOP", f"{name(c)} has two parents")
            parent[c] = i
    G = {}

    def world(i):
        if i not in G:
            G[i] = (world(parent[i]) if i in parent else np.eye(4)) @ local(nodes[i])
        return G[i]

    def line(i):
        out = [i]
        while out[-1] in parent:
            out.append(parent[out[-1]])
        return out

    scene = J.get("scenes", [{}])[J.get("scene", 0)].get("nodes", [])
    live = set()
    stack = list(scene)
    while stack:
        i = stack.pop()
        live.add(i)
        stack += nodes[i].get("children", [])
    skins, joints_all = f.get("skins"), set()
    info = {"joints": [], "triangles": 0, "vertices": 0, "clips": {}}
    if not skins:
        rep.add("STOP", "no skin in the file", "", "The mesh was exported unbound: check the armature modifier and that the armature was part of the export selection")
    for si, sk in enumerate(skins):
        js = sk["joints"]
        joints_all |= set(js)
        info["joints"].append(len(js))
        label = f"skin {si}"
        if len(set(js)) != len(js):
            rep.add("STOP", f"{label} lists a joint twice")
        missing = [name(i) for i in js if i not in live]
        if missing:
            rep.add("STOP", f"{label}: joints that are not in the scene", few(missing), "They never get a transform. Export the whole skeleton")
        shared = set.intersection(*(set(line(i)) for i in js))
        if not shared:
            rep.add("STOP", f"{label}: joints have no common ancestor", few({name(line(i)[-1]) for i in js}), "The format demands one root. Parent every deform bone under a single root bone")
        else:
            tops = [i for i in js if parent.get(i) not in js]
            if len(tops) > 1:
                rep.add("FIX", f"{label}: {len(tops)} separate joint chains", few(map(name, tops)), "Unreal and Unity want one root bone: put them under it")
        if "skeleton" in sk and shared and sk["skeleton"] not in shared:
            rep.add("FIX", f"{label}: 'skeleton' names {name(sk['skeleton'])}, which is not above every joint", "", "Remove the property or point it at the common root")
        if "inverseBindMatrices" not in sk:
            rep.add("FIX", f"{label}: no inverse bind matrices", "", "Legal, but then the mesh must be modelled in joint space")
            continue
        ibm = f.accessor(sk["inverseBindMatrices"]).reshape(-1, 4, 4).transpose(0, 2, 1)
        if len(ibm) != len(js):
            rep.add("STOP", f"{label}: {len(ibm)} inverse bind matrices for {len(js)} joints")
            continue
        P = np.stack([world(i) for i in js]) @ ibm
        ref = P[0]
        off = [(np.abs(M - ref).max(), name(i)) for M, i in zip(P, js)]
        span = max(np.ptp(np.array([world(i)[:3, 3] for i in js]), axis=0).max(), 1e-9)
        bent = [n for d, n in off if d > 0.02 * max(1.0, span)]
        if bent:
            rep.add("NOTE", f"{label}: the rest transforms differ from the bind pose on {len(bent)} joints", few(bent), "The file opens in a pose. Tools that read the rest transforms as T-pose will misread it: export with the rest position")
        sc = np.linalg.norm(np.stack([world(i)[:3, :3] for i in js]), axis=1)
        if sc.max() / max(sc.min(), 1e-9) > 1.001 or abs(sc.mean() - 1) > 1e-3:
            odd = [name(i) for i, s in zip(js, sc) if np.abs(s - 1).max() > 1e-3]
            rep.add("FIX", f"{label}: joints carry scale {sc.min():.4g} to {sc.max():.4g}", few(odd), "Apply scale on the armature before export. Scale in the chain shears children and breaks retargeting and attachments")
        neg = [name(i) for i in js if np.linalg.det(world(i)[:3, :3]) < 0]
        if neg:
            rep.add("STOP", f"{label}: mirrored joints", few(neg), "Negative scale somewhere above them")
    # ---- meshes
    used, height = set(), None
    for ni, n in enumerate(nodes):
        if "mesh" not in n:
            continue
        me = J["meshes"][n["mesh"]]
        skinned = "skin" in n
        if skinned and (parent.get(ni) is not None and np.abs(world(ni) - np.eye(4)).max() > 1e-4 or parent.get(ni) is None and np.abs(local(n) - np.eye(4)).max() > 1e-4):
            rep.add("NOTE", f"{name(ni)}: transform on a skinned mesh", "", "Viewers must ignore it, some engines do not. Apply the object transform")
        for pi, p in enumerate(me["primitives"]):
            at = p["attributes"]
            pos = f.accessor(at["POSITION"])
            info["vertices"] += len(pos)
            info["triangles"] += (J["accessors"][p["indices"]]["count"] if "indices" in p else len(pos)) // 3
            label = f"{name(ni)}[{pi}]"
            if not np.isfinite(pos).all():
                rep.add("STOP", f"{label}: positions that are not numbers")
            for need, why in (("NORMAL", "shading is then faceted"), ("TEXCOORD_0", "no texture can be mapped")):
                if need not in at:
                    rep.add("NOTE", f"{label}: no {need}", why)
            if not skinned:
                if skins:
                    rep.add("NOTE", f"{label} is not skinned", "", "Right for a prop on a socket, wrong for clothing")
                continue
            if "JOINTS_0" not in at or "WEIGHTS_0" not in at:
                rep.add("STOP", f"{label}: skinned without joints or weights")
                continue
            sets = sorted(k for k in at if k.startswith("WEIGHTS_"))
            W = np.concatenate([f.accessor(at[k]) for k in sets], 1)
            Jn = np.concatenate([f.accessor(at[k.replace("WEIGHTS", "JOINTS")], raw=True) for k in sets], 1).astype(int)
            js = skins[n["skin"]]["joints"]
            if Jn[W > 0].max(initial=0) >= len(js):
                rep.add("STOP", f"{label}: vertices point at joints that do not exist")
                continue
            if (W < 0).any():
                rep.add("STOP", f"{label}: negative weights", int((W < 0).any(1).sum()))
            total = W.sum(1)
            zero = int((total < 1e-6).sum())
            if zero:
                rep.add("STOP", f"{label}: {zero} vertices without weight", "", "They stay at the origin of the skeleton or vanish. Bind them")
            off = int(((np.abs(total - 1) > 2e-3) & (total > 1e-6)).sum())
            if off:
                rep.add("FIX", f"{label}: weights of {off} vertices do not add up to 1", f"{total[total > 1e-6].min():.3f} to {total.max():.3f}", "Normalise before export; some importers renormalise, others scale the vertex towards the origin")
            count = (W > 1e-6).sum(1)
            if count.max() > a.influences:
                over = count > a.influences
                keep = np.sort(W[over], 1)[:, -a.influences:].sum(1)
                rep.add("FIX", f"{label}: {int(over.sum())} vertices have more than {a.influences} influences (up to {count.max()})",
                        f"cutting them loses up to {1 - keep.min():.0%} of a vertex's weight", "Limit and renormalise in the source, and look at the result there: importers cut silently")
            used |= {js[j] for j in np.unique(Jn[W > 1e-3])}
            M = np.stack([world(i) for i in js]) @ f.accessor(skins[n["skin"]]["inverseBindMatrices"]).reshape(-1, 4, 4).transpose(0, 2, 1) if "inverseBindMatrices" in skins[n["skin"]] else None
            if M is not None:
                h = np.c_[pos, np.ones(len(pos))]
                x = sum(W[:, k:k + 1] * np.einsum("vij,vj->vi", M[Jn[:, k]], h)[:, :3] for k in range(W.shape[1]))
                lo, hi = x.min(0), x.max(0)
                height = (min(lo[1], height[0]), max(hi[1], height[1])) if height else (lo[1], hi[1])
        t = me["primitives"][0].get("targets")
        if t:
            info["morphs"] = info.get("morphs", 0) + len(t)
            names = me.get("extras", {}).get("targetNames")
            rep.add("NOTE", f"{name(ni)}: {len(t)} morph targets", few(names) if names else "without names")
    if height:
        tall = height[1] - height[0]
        info["height"], info["floor"] = float(tall), float(height[0])
        if not 0.2 < tall < 6:
            rep.add("FIX", f"the character stands {tall:.3g} units tall", "", "glTF units are metres. A factor of 100 or 0.01 means a unit was applied twice or not at all")
        if abs(height[0]) > 0.03 * tall:
            rep.add("NOTE", f"the lowest vertex is at {height[0]:.3g}", "", "Characters normally stand with their soles at zero")
    idle = [name(i) for i in joints_all - used if not any(name(i).lower() == r for r in ("root", "armature"))]
    ends = [name(i) for i in joints_all - used if not nodes[i].get("children")]
    if ends:
        rep.add("NOTE", f"{len(ends)} end joints move nothing", few(ends), "Sockets and leaf bones cost a matrix each; drop the ones nobody attaches to")
    # ---- clips
    loops = {x.strip() for x in a.loops.split(",") if x.strip()}
    seen = {}
    for ai, an in enumerate(f.get("animations")):
        nm = an.get("name", f"animation {ai}")
        seen[nm] = seen.get(nm, 0) + 1
        lo, hi, keys, scaled, moved, strays, tangled, gaps, bad = 1e9, 0, 0, set(), set(), set(), set(), {}, False
        size = max(info.get("height", 1.8), 1e-6)
        for ch in an["channels"]:
            node, path = ch["target"].get("node"), ch["target"]["path"]
            if node is None:
                continue
            s = an["samplers"][ch["sampler"]]
            t, v = f.accessor(s["input"])[:, 0], f.accessor(s["output"])
            cubic = s.get("interpolation") == "CUBICSPLINE"
            if cubic:
                v = v[1::3]
            keys += len(t)
            if (np.diff(t) <= 0).any():
                tangled.add(name(node))
            if not np.isfinite(v).all():
                rep.add("STOP", f"{nm}: {name(node)} {path} holds values that are not numbers")
                bad = True
                continue
            lo, hi = min(lo, t[0]), max(hi, t[-1])
            if path == "scale" and np.abs(v - np.array(nodes[node].get("scale", [1, 1, 1]))).max() > 1e-3:
                scaled.add(name(node))
            if path == "translation" and np.ptp(v, axis=0).max() > 1e-3 * size and node in joints_all:
                moved.add(node)
            if path != "weights" and node not in joints_all and np.ptp(v, axis=0).max() > 1e-4:
                strays.add(name(node))
            if path == "rotation":
                q = v / np.linalg.norm(v, axis=1, keepdims=True)
                gaps[name(node)] = 2 * np.degrees(np.arccos(np.clip(abs(q[0] @ q[-1]), 0, 1)))
        if lo > 1e8:
            continue
        if tangled:
            rep.add("STOP", f"{nm}: key times that do not increase", few(tangled), "Duplicate or shuffled keys; some players then divide by zero")
        info["clips"][nm] = {"seconds": float(hi - lo), "keys": keys, "channels": len(an["channels"])}
        if lo > 1e-3:
            rep.add("FIX", f"{nm} starts at {lo:.3f} s", "", "Players hold the first pose until then. Shift the clip to start at 0")
        if scaled:
            rep.add("FIX", f"{nm}: animated scale on joints", few(scaled), "Humanoid retargeting and additive layers ignore or mangle it")
        if strays:
            rep.add("NOTE", f"{nm}: animates nodes that are not joints", few(strays), "Root motion on the armature object: Unreal and Unity look for it on the root bone")
        tops = {i for i in joints_all if parent.get(i) not in joints_all}
        near = tops | {c for i in tops for c in nodes[i].get("children", [])}
        odd = [name(i) for i in moved - near]
        if odd:
            rep.add("NOTE", f"{nm}: {len(odd)} joints below the pelvis or root also translate", few(odd), "Stretch or sliding joints. Engines that retarget by rotation drop it: check the limbs there")
        if (nm in loops or "all" in loops) and gaps and not bad:
            w = max(gaps, key=gaps.get)
            if gaps[w] > 1.0:
                rep.add("FIX", f"{nm}: the last key is not the first pose", f"{w} is {gaps[w]:.1f} deg off", "Players jump from the last key to the first. End the loop on a copy of the first pose")
    double = [n for n, c in seen.items() if c > 1]
    if double:
        rep.add("FIX", "clips share a name", few(double), "Lookups by name find one of them")
    if joints_all and any(c > 256 for c in info["joints"]):
        rep.add("FIX", "more than 256 joints in one skin", max(info["joints"]), "Older renderers and mobile stop well before that. Split the skin or drop bones")
    print(f"{os.path.basename(a.file)}: {len(joints_all)} joints, {info['vertices']} vertices, {info['triangles']} triangles, {len(f.get('materials'))} materials"
          + (f", {info['height']:.3g} m tall" if "height" in info else ""))
    for n, c in info["clips"].items():
        print(f"  clip {n}: {c['seconds']:.3f} s, {c['channels']} channels, {c['keys']} keys")
    stop = rep.show()
    if a.json:
        json.dump({**info, "findings": rep.rows}, open(a.json, "w"), indent=1, default=str)
    sys.exit(1 if stop else 0)


if __name__ == "__main__":
    main()
