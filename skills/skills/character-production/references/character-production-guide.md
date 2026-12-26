# Character production field guide

Provenance: body of `character-production/SKILL.md` from the animation and rigging pack (`animation-rigging-skills.zip`, SHA-256 `f7e72dee1653…`), written by this pack's owner and included under the pack's MIT license; the sources it studied are credited in `../SOURCES.md`. Its frontmatter and title were replaced by this title. Skill names are unchanged, and `scripts/`, `references/` and `assets/` paths are relative to this skill's directory. The author ran the scripts on Blender 5.3 and 4.5; what this pack measured on 5.1.2 is in `procedural-3d-blender/references/version-compatibility.md`.

Most characters fail between the steps, not in them: a mesh without loops at the elbow found after 40 clips, two skeletons that almost match, a walk at a speed the game does not have. This skill is the order of work, the decisions at each gate, and the check at the end. The craft is in the others:

| Need | Skill |
|---|---|
| Skeleton, controls, IK, a rig that behaves | `character-rigging` |
| Weights, elbows and shoulders, correctives, will this mesh bend | `skin-deformation` |
| Motion from nothing | `character-animation` |
| Motion from clips, capture, other characters | `motion-retargeting` |
| Lip sync, eyes, expressions, blendshapes | `facial-animation` |
| Hair, cloth, tails, breaking things | `secondary-motion` |
| Doors, vehicles, weapons, robots, gears | `mechanical-rigging` |
| Shots, cutting, cameras, presentation | `camera-and-staging` |
| On twos, cartoon, anime, sprites | `animation-styles` |
| Files for an engine, LODs, collision shapes | `game-ready-characters` |

A skill that is not installed: say so, and do that step by hand with ordinary care.

## 1. The brief

Ask only what changes the work, at most four questions, each with a proposed answer. The rest you decide and write down.

1. **Where will it live?** Engine or film, camera distance, how many at once. (Decides budgets, fingers, face.)
2. **What must it do?** The three most important actions. (Decides the rig, and what is tested first.)
3. **What exists already?** Mesh, skeleton, clips, a style, a skeleton it must share.
4. **How should it move?** One sentence with a comparison: "like a tired bear". (Decides everything the numbers do not.)

Write the brief in ten lines and show it before any long work: `references/brief-and-gates.md` has the form and an example.

## 2. The order

```
mesh check -> skeleton -> skin -> range of motion -> controls -> THREE TEST CLIPS IN THE TARGET -> the rest of the clips -> face, hair, cloth -> export -> verdict
```

Two gates save most of the lost time:

- **After skinning:** range-of-motion test looked at. After this the mesh and the skeleton are frozen. Every later change of either costs all clips.
- **After three clips** (idle, the main movement, the hardest action): in the engine or in the final camera, at the right speed, seen by the person. Only then make the others.

At each gate show a picture or a film, not a description.

## 3. The clip list

```
python scripts/clips.py --list
python scripts/clips.py "third person action"                              the brief: lengths, loops, root motion, events
python scripts/clips.py platformer char.glb --csv todo.csv                 what is there, what is missing, what is too slow
```

Ten kinds of games are in `assets/clip_sets.json`; copy and change it for the project (`--sets`). Make the *needed* ones first, in the order of how often the player sees them: idle, move, main action, hit, death. How clips join, how to name them, which ones can be made from others: `references/clip-sets.md`.

## 4. Working in the person's open Blender

If a tool can run code in a Blender that somebody has open (a Blender MCP server, for instance), the rule is: **their scene is theirs.** Look first (objects, a screenshot), say what you will change, save a copy, do heavy work in a second Blender, bring back only the result as a new object or an unassigned action.
`scripts/live.py` does exactly this for every script of these skills. Never open another file, purge data, or apply modifiers in their session without being asked. Details: `references/blender-notes.md`.

## 5. The verdict

```
ship_check.py char.blend --glb char.glb --loops idle,walk,run
```

runs the checkers of all neighbouring skills that apply (mesh, weights, skeleton, face, every clip, the exported file) and prints one table with STOP, FIX and NOTE, then SHIP, FIX FIRST or BLOCKED. Checks whose skill is missing are listed as gaps.
It judges facts. Taste is judged by looking: `preview.py char.blend look.mp4 --action walk --loops 3` from two sides, at the size it will have. Give the person both, separately, in the form of `references/review.md`: what is broken, what is weak, what is a matter of taste.

Do not say "ready" when a FIX is open. Say which it is, what it will look like, and what repairing it costs.

## Common starting points

| The person has | Begin with |
|---|---|
| Only an idea | Brief; then a rough figure from a free base character, three clips, talk again. Modelling the final figure is another craft, outside these skills |
| A mesh from a scan, a shop or an AI generator | `topology_audit.py` (skin-deformation): often it has no loops at the joints. Decide now: retopology, or a camera that stays far away |
| A rigged character, no motion | `rig_audit.py` (character-rigging), then clips from a library (`motion-retargeting`), own ones only for what makes it special |
| Clips that feel wrong | `ship_check.py --skip mesh,skin`; repair feet and timing before polish |
| A game that "feels bad" | Lengths first: `clips.py` with the file. Start-up over 4 frames on a jump is a design fault, not an animation fault |
| Something to show on Friday | One clip, one camera, one look. Cut everything else and say so |

## Before you say it is done

- [ ] The brief is answered point by point
- [ ] `ship_check.py`: verdict and open points told to the person in plain words
- [ ] Seen in the target (engine, final camera), or said clearly that it was not
- [ ] Files, names, speeds, events and licences handed over in one table
- [ ] The commands to repeat the export are written down

## References

- `references/brief-and-gates.md`: form of the brief, example, gates, budgets, what a change costs
- `references/clip-sets.md`: joining clips, naming, deriving clips from others, paired animation, crowds
- `references/review.md`: how to review, wording, severity, table for hand-over
- `references/blender-notes.md`: installing, versions, working in an open Blender
