"""Where the soles are and when they are planted. Shared by the motion probe and the retargeter, so both mean the same thing.

A contact needs two things at once: the sole point is near the floor AND it is not moving over it. Height alone calls a foot
that brushes past in a walk planted; speed alone calls the top of a kick planted. For a cycle animated on the spot the floor
itself moves, and its speed is recovered from the feet.
"""
import numpy as np

import bl


def sole(arm, m):
    """{(part, side): (bone name, rest position in world)} for part heel, ball and, with a toe bone, tip."""
    height = float(bl.rest_head(arm, m["head"]).z - bl.rest_head(arm, m["foot.L"]).z)
    pts = {}
    for s in "LR":
        foot, toe_bone = m[f"foot.{s}"], m.get(f"toe.{s}")
        ankle = np.array(bl.rest_head(arm, foot))
        toe = np.array(bl.rest_head(arm, toe_bone) if toe_bone else bl.rest_tail(arm, foot))
        heading = toe - ankle
        heading[2] = 0
        length = float(np.linalg.norm(heading)) or 1e-6
        heading /= length
        found = {}
        for me in bl.skinned_meshes(arm):
            for part, bone in (("foot", foot), ("toe", toe_bone)):
                if not bone:
                    continue
                family = {bone} | {b.name for b in arm.data.bones[bone].children_recursive}      # a leaf bone at the tip often owns the front of the shoe
                if part == "foot" and toe_bone:
                    family = {bone}
                idx = {g.index for g in me.vertex_groups if g.name in family}
                vs = [np.array(me.matrix_world @ v.co) for v in me.data.vertices if sum(e.weight for e in v.groups if e.group in idx) > 0.5] if idx else []
                if len(vs) > 3:
                    found.setdefault(part, []).extend(vs)
        lowest = {k: np.array(v)[np.array(v)[:, 2] < np.array(v)[:, 2].min() + 0.02 * height] for k, v in found.items()}
        side = np.array([-heading[1], heading[0], 0.0])

        def extreme(v, sign):
            """The end of the sole, centred across the foot: a single outermost vertex sits on whichever corner has one."""
            along = v @ heading * sign
            end = v[along > along.max() - 0.15 * length]
            return heading * sign * along.max() + side * ((end @ side).min() + (end @ side).max()) / 2 + [0, 0, v[:, 2].min()]

        if "foot" in lowest:
            heel, ball = extreme(lowest["foot"], -1), extreme(lowest["foot"], 1)
        else:                                           # a bare skeleton: the ankle sits about a third of a foot length ahead of the heel
            z = min(ankle[2], toe[2]) - 0.1 * length
            heel, ball = np.r_[(ankle - 0.35 * length * heading)[:2], z], np.r_[toe[:2], z]
        pts["heel", s], pts["ball", s] = (foot, heel), (foot, ball)
        if "toe" in lowest:
            pts["tip", s] = (toe_bone, extreme(lowest["toe"], 1))
        elif toe_bone:
            pts["tip", s] = (toe_bone, ball + 0.4 * length * heading)
    return pts, height


def spans(mask):
    """[(first, last)] index runs where mask is true."""
    out, start = [], None
    for i, v in enumerate(list(mask) + [False]):
        if v and start is None:
            start = i
        elif not v and start is not None:
            out.append((start, i - 1))
            start = None
    return out


def contacts(track, dt, height, travel):
    """track: {(part, side): (T, 3) world positions}. Returns floor height, belt velocity (x, y), {key: planted}, {side: planted}."""
    floor = float(np.percentile(np.min([t[:, 2] for t in track.values()], 0), 15))
    vel = {k: np.gradient(t, dt, axis=0)[:, :2] for k, t in track.items()}
    near = {k: t[:, 2] < floor + 0.022 * height for k, t in track.items()}
    low = np.concatenate([vel[k][near[k]] for k in track])
    belt = np.zeros(2)
    if len(low) > 6 and travel < 0.35 * height:
        guess = np.median(low, 0)                       # a moving floor only when most samples at floor level agree on one velocity
        speed = np.linalg.norm(guess)
        agree = np.linalg.norm(low - guess, axis=1) < 0.3 * speed
        if speed > 0.25 * height and agree.mean() > 0.35:
            belt = np.median(low[agree], 0)
    slow = 0.18 * height + 0.12 * np.linalg.norm(belt)
    on = {k: near[k] & (np.linalg.norm(vel[k] - belt, axis=1) < slow) for k in track}
    planted = {}
    for s in "LR":
        down = np.any([on[k] for k in track if k[1] == s], 0)
        for i, j in spans(~down):                       # a single missing sample is noise, not a step
            if i == j and 0 < i < len(down) - 1:
                down[i] = True
        planted[s] = down
    return floor, belt, on, planted
