# Photo studio assets

Used by the 3D photo studio on `/learn/` (`src/scripts/studio/`). All files are CC0 (public
domain) from [Poly Haven](https://polyhaven.com/). The tone-mapped panoramas were resized to
4096×2048 JPEG and 640×320 thumbnails. The tea set and classic camera include only the meshes
visible in the studio composition. The chess pieces share identical vertex and index buffers.
The model buffers use lossless meshopt compression. Their decoded geometry, materials and texture pixels use the source data.

Models (1k textures, glTF): `marble_bust_01`, `horse_statue_01`, `tea_set_01`, `food_apple_01`,
`food_pomegranate_01`, `Camera_01`, `chess_set`.

Panoramas (`<name>.jpg` seen behind the subject, `<name>_1k.hdr` for lighting):
`ninomaru_teien` (Nagoya Castle Ninomaru garden), `autumn_forest_04`, `shanghai_bund`,
`studio_small_09`, `the_sky_is_on_fire`, `flower_road`, `snowy_forest_path_01`,
`cobblestone_street_night`, `neon_photostudio`.

The drawing mannequin, the torii gates, the pinwheel, the cosmos field, the lone tree and the
night sky are generated in code. `stars_thumb.jpg` is a picture taken in the studio itself.
