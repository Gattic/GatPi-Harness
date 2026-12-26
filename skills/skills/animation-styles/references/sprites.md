# Sprites from 3D

## Size and detail

| Height of the figure | Reads | Cell | Colours | Pictures in a walk |
|---|---|---|---|---|
| 16 px | Colour and bounce; head a third of the height | 16 to 24 | 4 to 8 | 2 to 4 |
| 32 px | Hat, weapon, big gestures; head a quarter | 48 | 8 to 16 | 4 to 6 |
| 48 px | Arms, hair, direction of the look | 64 | 16 | 6 to 8 |
| 64 to 96 px | Face as a few pixels, folds | 96 to 128 | 16 to 32 | 8 |
| 128 px and more | Everything: it is no longer pixel art but a small render | 192 | 32 to 64, or full | 8 to 12 |

Under 64 px change the *model*, not the renderer: head 1.4 times, hands and feet 1.3, weapon thicker, no thin straps, plain colours. Scale the bones on a copy; for one sheet that is allowed.

## Views and directions

- `--view iso`: camera 30 degrees above, floor tiles twice as wide as high (2:1). True isometric is 35.26: `--view 0,35.264`.
- `--view side` for platformers: `--dirs 2`, or 1 and mirrored by the engine. Mirroring exchanges the hands: a sword on the left. Accept it, or render both.
- 4 directions for grid games, 8 for free movement, 16 only for vehicles. With mirroring 8 become 5.
- Orthographic always. The same camera for figure, houses and tiles, and light from the same side (here from the upper left).

## Frames

- A loop's last frame is its first: name loops in `--loop`, they are cut and spread evenly.
- 8 pictures of a walk: contact, down, passing, up, twice. `--frames 8` hits them if the clip starts on a contact.
- Attack: 2 pictures wind-up, 1 the strike with trail, 2 to 3 the end. Lengths differ: hold the strongest picture longer in the engine instead of drawing more.
- Idle: 2 to 4 pictures.
- `--in-place` takes the travel out of clips with root motion. Move the sprite by whole pixels per picture: step length in pixels divided by pictures. Otherwise the feet skate.

## Colour

- `--palette 16` chooses over the whole sheet at once. For a game with one palette pass it as a file (`.hex`, `.gpl`, or a picture).
- `--bands 3` flat steps of light; 2 for tiny, 0 for smooth.
- `--outline` in a dark tone of the palette, not black. Do not use it when the background is dark.
- After the render an artist's hour: eyes, stray pixels, highlights, a hue shift in the shadows. Tell the person that the sheet is raw material for that.

## In the engine

- Filtering off (nearest), no mipmaps, compression off, scaling by whole numbers.
- Pivot from the JSON: pixels from the top left of the cell, on the ground under the figure. Unity counts from the bottom left and in shares of the cell: x / w, 1 - y / h. Pixels per unit is in the JSON.
- Sort by the y of the pivot.

## HD-2D and billboards

Pixel sprites in a 3D world: figure as a card that turns to the camera only about the vertical axis, lit by the world (render a second sheet with normals as colours if the engine wants it), real shadows from a simple capsule, depth of field on the world and not on the figures. Pixels of the figure and of the textures on
the walls have the same size on screen, or it falls apart.
