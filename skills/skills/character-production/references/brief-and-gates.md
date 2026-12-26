# Brief and gates

## The form

```
WHO        one sentence: role, character, size, weight
WHERE      engine or film, version, platform, camera distance, how many on screen
MOVES LIKE one comparison, one word it must never look like
MUST DO    three actions, in order of importance
SPEEDS     walk / run in metres per second, jump height and time (from the game, not from the animator)
STYLE      frames per second, on ones or twos, how large poses are
SKELETON   shared with ..., or own; joints; fingers; face
EXISTS     files, with licence
DELIVER    files, names, folder; date
NOT        what is deliberately left out
```

Example:

```
WHO        Orla, dock guard, 1.9 m, 110 kg with armour, left knee hurts
WHERE      Unity 6, PC, third person, camera at 4 m, up to 12 guards
MOVES LIKE a door that somebody pushes open; never quick, never funny
MUST DO    patrol, notice, heavy swing
SPEEDS     walk 1.1, run 3.2, turns 120 deg a second
STYLE      30 fps, realistic, poses 10 % larger than life
SKELETON   Unity Humanoid, 58 joints, fingers as one mitten each, jaw only
EXISTS     mesh from the client (own), walk and idle from mesh2motion (CC0)
DELIVER    Orla.fbx + 9 clips, speeds in a table
NOT        no face capture, no ladder, no swimming
```

Speeds that come from the game before animation starts prevent half of all sliding feet.

## Gates

| Gate | Shown | Frozen afterwards | A later change costs |
|---|---|---|---|
| 1 Brief | Ten lines, reference pictures | Purpose, style | Little |
| 2 Mesh | `topology_audit.py` (skin-deformation), picture with wires | Silhouette, loops | Skin again |
| 3 Skeleton | Joints over the mesh, front and side | Joints, names, rest pose | Skin, controls, all clips |
| 4 Range of motion | Sheet of extreme poses | Mesh and weights | Correctives; clips stay if joints stay |
| 5 Three clips in the target | Film from the engine | Speeds, sizes of movement, style numbers | The three clips |
| 6 All clips blocked | Film, no polish | The list, lengths, events | One clip each |
| 7 Final | `ship_check.py`, film, table | | Repeat the export |

Ask for a clear yes at 3 and 5. At the others show and go on.

## Budgets

Start values for 2020s hardware; the engine team's numbers win.

| | Hero | Opponent | Crowd | Phone, hero |
|---|---|---|---|---|
| Triangles, nearest | 40 to 100 k | 15 to 40 k | 3 to 8 k | 8 to 20 k |
| Joints | 80 to 150 | 60 to 80 | 25 to 40 | 40 to 60 |
| Bones per vertex | 4 to 8 | 4 | 2 to 4 | 4 |
| Shape keys | 52 + correctives | 10 to 15 | 0 | 15 to 25 |
| LODs | 4 | 4 | 3 | 3 |
| Swinging bones | 30 | 12 | 0 | 8 |

## Who may touch what

One file is the source for each thing: mesh, rig, each clip. Everything else is made from these by a command and can be thrown away. Never repair an exported file: repair the source and export again. Keep a text file with the commands beside the source.
