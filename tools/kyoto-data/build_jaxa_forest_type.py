"""Aggregate JAXA EORC High-Resolution Land Use & Land Cover (10 m) forest classes onto the scene's 20 m grid.

Classifies Kyoto/Kansai woodland into evergreen vs deciduous ratio for winter/autumn shading:
  Class 6:  Deciduous Broadleaf Forest (DBF)
  Class 7:  Deciduous Needleleaf Forest (DNF)
  Class 8:  Evergreen Broadleaf Forest (EBF)
  Class 9:  Evergreen Needleleaf Forest (ENF)
  Class 11: Bamboo forest (included in evergreen stands such as Sagano bamboo groves)

Usage:
  python build_jaxa_forest_type.py --fetch [--register]
  python build_jaxa_forest_type.py [--register] HRLULC_Japan_tile.tif [more_tiles.tif ...]

Outputs gzipped KFB1 binary to public/kyoto/forest-biome.bin:
  Header (<4siiIII): ASCII magic 'KFB1', x0 (m), z0 (m), step (20 m), width, height
  Payload (uint8):   0..250 = evergreen fraction * 250, 255 = non-forest / < 5% forest cover

Passing --fetch downloads the official JAXA Earth COG tiles (HRLULC v25.04, 2024, EPSG:4326)
for Kyoto's outer bounds into tools/kyoto-data/cache/jaxa-hrlulc-v25.04/.
Passing --register also updates public/kyoto/terrain.json with forestBiome metadata.
Requires NumPy and rasterio.
"""
import argparse
import gzip
import json
import math
from pathlib import Path
import struct
import urllib.error
import urllib.request

import numpy as np
import rasterio
from rasterio.merge import merge as merge_rasters
from rasterio.transform import from_bounds
from rasterio.warp import Resampling, reproject

import region

PUBLIC = Path(__file__).resolve().parents[2] / "public" / "kyoto"
DEFAULT_CACHE_DIR = Path(__file__).resolve().parent / "cache" / "jaxa-hrlulc-v25.04"
JAXA_COG_BASE = (
    "https://s3.ap-northeast-1.wasabisys.com/je-pds/cog/v1/"
    "JAXA.EORC_ALOS_HRLULC.v25.04_japan/2024/4"
)
STEP = 20
DECIDUOUS_CLASSES = (6, 7)
EVERGREEN_CLASSES = (8, 9, 11)
# Quantize fraction * 250 to steps of 25 (10% increments, 0..250) to keep the gzipped
# outer Kyoto grid under 1 MB while preserving clean evergreen/deciduous gradients.
QUANT_STEP = 25


def fetch_jaxa_tiles(west, south, east, north, cache_dir):
    cache_path = Path(cache_dir)
    cache_path.mkdir(parents=True, exist_ok=True)
    lon_start = math.floor(west * 10)
    lon_end = math.floor(east * 10)
    lat_start = math.floor(south * 10)
    lat_end = math.floor(north * 10)
    downloaded = []
    for lon_t in range(lon_start, lon_end + 1):
        lon0 = lon_t / 10.0
        lon1 = (lon_t + 1) / 10.0
        band = f"E{lon0:.2f}-E{lon1:.2f}"
        for lat_t in range(lat_start, lat_end + 1):
            lat0 = lat_t / 10.0
            lat1 = (lat_t + 1) / 10.0
            name = f"E{lon0:.2f}-N{lat0:.2f}-E{lon1:.2f}-N{lat1:.2f}-HRLULC.tiff"
            dest = cache_path / name
            if dest.exists() and dest.stat().st_size > 0:
                downloaded.append(dest)
                continue
            url = f"{JAXA_COG_BASE}/{band}/{name}"
            req = urllib.request.Request(url, headers={"User-Agent": "KUAS-Photography-Club-DataBuilder/1.0"})
            try:
                with urllib.request.urlopen(req, timeout=30) as resp:
                    dest.write_bytes(resp.read())
                downloaded.append(dest)
            except urllib.error.HTTPError as exc:
                if exc.code == 404:
                    continue
                raise
    if not downloaded:
        raise RuntimeError(f"No JAXA HRLULC COG tiles found covering [{west}, {south}, {east}, {north}]")
    print(f"Prepared {len(downloaded)} JAXA HRLULC v25.04 tiles in {cache_path}")
    return downloaded


def reproject_mosaic(paths, target_transform, dst_crs, height, width, west, south, east, north):
    datasets = [rasterio.open(p) for p in paths]
    try:
        mosaic, mosaic_transform = merge_rasters(datasets, bounds=(west, south, east, north), nodata=0)
        classes = mosaic[0]
        src_crs = datasets[0].crs
    finally:
        for ds in datasets:
            ds.close()

    def avg_mask(mask):
        out = np.zeros((height, width), dtype=np.float32)
        reproject(
            mask.astype(np.float32),
            out,
            src_transform=mosaic_transform,
            src_crs=src_crs,
            dst_transform=target_transform,
            dst_crs=dst_crs,
            resampling=Resampling.average,
        )
        return out

    evg = avg_mask(np.isin(classes, EVERGREEN_CLASSES))
    dec = avg_mask(np.isin(classes, DECIDUOUS_CLASSES))
    return evg, dec


def main(paths, register=False, fetch=False, cache_dir=DEFAULT_CACHE_DIR, quant_step=QUANT_STEP):
    terrain_path = PUBLIC / "terrain.json"
    terrain_meta = json.loads(terrain_path.read_text(encoding="utf-8"))
    x0, z0, x1, z1 = terrain_meta["outer"]["box"]
    width, height = (x1 - x0) // STEP, (z1 - z0) // STEP
    assert width * STEP == x1 - x0 and height * STEP == z1 - z0
    north, west = region.to_geo(x0, z0)
    south, east = region.to_geo(x1, z1)
    if fetch:
        paths = fetch_jaxa_tiles(west, south, east, north, cache_dir)
    if not paths:
        raise SystemExit("Pass GeoTIFF paths or specify --fetch")

    target = from_bounds(west, south, east, north, width, height)
    dst_crs = "EPSG:4326"
    evg_total, dec_total = reproject_mosaic(paths, target, dst_crs, height, width, west, south, east, north)

    forest_sum = evg_total + dec_total
    out = np.full((height, width), 255, dtype=np.uint8)
    valid = forest_sum >= 0.05
    raw_ratio = (evg_total[valid] / forest_sum[valid]) * 250.0
    if quant_step > 1:
        quantized = np.round(raw_ratio / quant_step) * quant_step
    else:
        quantized = np.round(raw_ratio)
    out[valid] = np.clip(quantized, 0, 250).astype(np.uint8)

    header = struct.pack("<4siiIII", b"KFB1", x0, z0, STEP, width, height)
    payload = gzip.compress(header + out.tobytes(), mtime=0)
    out_path = PUBLIC / "forest-biome.bin"
    out_path.write_bytes(payload)
    if register:
        terrain_meta["forestBiome"] = {"file": "forest-biome.bin", "bytes": len(payload)}
        terrain_path.write_text(json.dumps(terrain_meta, indent=1) + "\n", encoding="utf-8")
    evg_mean = float(out[valid].mean() / 250.0) if valid.any() else 0.0
    print(
        f"{width} x {height} cells at {STEP} m; {int(valid.sum()):,} forest cells "
        f"({100.0 * valid.mean():.1f}%, mean evergreen {100.0 * evg_mean:.1f}%); {len(payload):,} bytes"
    )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Build KFB1 forest biome grid from JAXA HRLULC GeoTIFF tiles")
    parser.add_argument("--fetch", action="store_true", help="Download official JAXA HRLULC v25.04 COG tiles for Kyoto")
    parser.add_argument("--cache-dir", default=str(DEFAULT_CACHE_DIR), help="Cache directory for downloaded COG tiles")
    parser.add_argument("--quant-step", type=int, default=QUANT_STEP, help="Quantization step in 0..250 (default: 25 = 10%%)")
    parser.add_argument("--register", action="store_true", help="Register forest-biome.bin in public/kyoto/terrain.json")
    parser.add_argument("tiles", nargs="*", help="JAXA HRLULC GeoTIFF file path(s)")
    args = parser.parse_args()
    main(args.tiles, register=args.register, fetch=args.fetch, cache_dir=args.cache_dir, quant_step=args.quant_step)
