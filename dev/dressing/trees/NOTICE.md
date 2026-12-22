# Backdrop trees (dev page only)

`backdrop_atlas.webp` holds orthographic renders of two CC0 Poly Haven models, used as crossed
billboards behind the roadside kit on the dev page. Nothing here ships in the game.

| Model | Page | Licence | Download md5 (1k glTF) |
|---|---|---|---|
| island_tree_02 | https://polyhaven.com/a/island_tree_02 | CC0 1.0 | verified against the Poly Haven API when fetched |
| searsia_lucida | https://polyhaven.com/a/searsia_lucida | CC0 1.0 | verified against the Poly Haven API when fetched |

Rendered with `dev/dressing/tools/render_billboards.py` (Blender, Cycles, even sky light, 768 px
tall, transparent film), then packed with ffmpeg (`hstack`/`vstack`) and encoded with
`cwebp -q 84 -alpha_q 90 -exact`.

Atlas layout (1920 × 2304 px, y from the top):

- row 0 (0–768): the tree seen from two sides, 960 px each (4.38 m wide, 3.48 m tall)
- row 1 (768–1536): three shrubs (the strip is 4.97 m wide, 2.39 m tall)
- row 2 (1536–2304): two shrubs from the other side
