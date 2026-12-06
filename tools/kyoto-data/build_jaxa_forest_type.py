"""Aggregate JAXA EORC High-Resolution Land Use & Land Cover (10 m) forest classes onto the scene's 20 m grid.

Classifies Kyoto/Kansai woodland into evergreen vs deciduous ratio for winter/autumn shading:
  Class 6:  Deciduous Broadleaf Forest (DBF)
  Class 7:  Deciduous Needleleaf Forest (DNF)
  Class 8:  Evergreen Broadleaf Forest (EBF)
  Class 9:  Evergreen Needleleaf Forest (ENF)
  Class 11: Bamboo forest (included in evergreen stands such as Sagano bamboo groves)

Usage:
  python build_jaxa_forest_type.py [--register] HRLULC_Japan_2018_2020_N35E135.tif [more_tiles.tif ...]

Outputs gzipped KFB1 binary to public/kyoto/forest-biome.bin:
  Header (<4siiIII): ASCII magic 'KFB1', x0 (m), z0 (m), step (20 m), width, height
  Payload (uint8):   0..250 = evergreen fraction * 250, 255 = non-forest / < 5% forest cover

Passing --register also updates public/kyoto/terrain.json with forestBiome metadata.
Requires NumPy and rasterio.
"""
import argparse
import gzip
import json
from pathlib import Path
import struct

import numpy as np
import rasterio
from rasterio.transform import from_bounds
from rasterio.warp import Resampling, reproject
from rasterio.windows import Window, from_bounds as window_from_bounds

import region

PUBLIC = Path(__file__).resolve().parents[2] / "public" / "kyoto"
STEP = 20
DECIDUOUS_CLASSES = (6, 7)
EVERGREEN_CLASSES = (8, 9, 11)


def accumulate_tile(path, target_transform, dst_crs, height, width, west, south, east, north):
    evg_acc = np.zeros((height, width), dtype=np.float32)
    dec_acc = np.zeros((height, width), dtype=np.float32)
    with rasterio.open(path) as src:
        bounds = window_from_bounds(west, south, east, north, transform=src.transform)
        col = max(0, int(np.floor(bounds.col_off)) - 1)
        row = max(0, int(np.floor(bounds.row_off)) - 1)
        col_end = min(src.width, int(np.ceil(bounds.col_off + bounds.width)) + 2)
        row_end = min(src.height, int(np.ceil(bounds.row_off + bounds.height)) + 2)
        if col_end <= col or row_end <= row:
            return evg_acc, dec_acc
        window = Window(col, row, col_end - col, row_end - row)
        classes = src.read(1, window=window)
        src_transform = src.window_transform(window)

        def avg_mask(mask):
            out = np.zeros((height, width), dtype=np.float32)
            reproject(
                mask.astype(np.float32),
                out,
                src_transform=src_transform,
                src_crs=src.crs,
                dst_transform=target_transform,
                dst_crs=dst_crs,
                resampling=Resampling.average,
            )
            return out

        evg_acc += avg_mask(np.isin(classes, EVERGREEN_CLASSES))
        dec_acc += avg_mask(np.isin(classes, DECIDUOUS_CLASSES))
    return evg_acc, dec_acc


def main(paths, register=False):
    if not paths:
        raise SystemExit("Pass one or more JAXA HRLULC GeoTIFF paths")
    terrain_path = PUBLIC / "terrain.json"
    terrain_meta = json.loads(terrain_path.read_text(encoding="utf-8"))
    x0, z0, x1, z1 = terrain_meta["outer"]["box"]
    width, height = (x1 - x0) // STEP, (z1 - z0) // STEP
    assert width * STEP == x1 - x0 and height * STEP == z1 - z0
    north, west = region.to_geo(x0, z0)
    south, east = region.to_geo(x1, z1)
    target = from_bounds(west, south, east, north, width, height)
    dst_crs = "EPSG:4326"

    evg_total = np.zeros((height, width), dtype=np.float32)
    dec_total = np.zeros((height, width), dtype=np.float32)
    for tile_path in paths:
        e, d = accumulate_tile(tile_path, target, dst_crs, height, width, west, south, east, north)
        evg_total += e
        dec_total += d

    forest_sum = evg_total + dec_total
    out = np.full((height, width), 255, dtype=np.uint8)
    valid = forest_sum >= 0.05
    ratio = np.clip(np.round((evg_total[valid] / forest_sum[valid]) * 250.0), 0, 250).astype(np.uint8)
    out[valid] = ratio

    header = struct.pack("<4siiIII", b"KFB1", x0, z0, STEP, width, height)
    payload = gzip.compress(header + out.tobytes(), mtime=0)
    out_path = PUBLIC / "forest-biome.bin"
    out_path.write_bytes(payload)
    if register:
        terrain_meta["forestBiome"] = {"file": "forest-biome.bin", "bytes": len(payload)}
        terrain_path.write_text(json.dumps(terrain_meta, indent=1) + "\n", encoding="utf-8")
    print(f"{width} x {height} cells at {STEP} m; {int(valid.sum()):,} forest cells; {len(payload):,} bytes")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Build KFB1 forest biome grid from JAXA HRLULC GeoTIFF tiles")
    parser.add_argument("--register", action="store_true", help="Register forest-biome.bin in public/kyoto/terrain.json")
    parser.add_argument("tiles", nargs="+", help="JAXA HRLULC GeoTIFF file path(s)")
    args = parser.parse_args()
    main(args.tiles, register=args.register)
