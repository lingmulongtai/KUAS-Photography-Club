"""
Backward-compatible OpenStreetMap road-lane, turn-lane, overhead gantry, and high-voltage
power-tower metadata extractor for the Kyoto / Kansai 3D scene.

Never alters the compact `lines.bin` binary stream format. Instead, writes an optional sidecar
`street-meta.json.gz` (schema version 1) using the exact Shijo-Karasuma tangent-plane projection
from `region.py` (`+x` east, `+z` south, 0.5 m quantized coordinates).

Usage:
  python extract_osm_street_meta.py --input cache/osm/kyoto-street-meta.json --output ../../public/kyoto/street-meta.json.gz
  python extract_osm_street_meta.py --fetch --bbox 34.96,135.71,35.06,135.81 --output ../../public/kyoto/street-meta.json.gz
"""
from __future__ import annotations

import argparse
import gzip
import json
import os
import re
import sys
import urllib.parse
import urllib.request
from typing import Any

import region as R

SCHEMA_VERSION = 1

# Compact bitmasks matching Japanese lane-marking stencils
TURN_BIT = {
    'left': 1 << 0,
    'slight_left': 1 << 1,
    'through': 1 << 2,
    'slight_right': 1 << 3,
    'right': 1 << 4,
    'reverse': 1 << 5,
    'merge_to_left': 1 << 1,
    'merge_to_right': 1 << 3,
}

OVERPASS_ENDPOINT = 'https://overpass-api.de/api/interpreter'


def parse_turn_lanes(raw: str | None) -> list[int]:
    """Parse an OSM `turn:lanes*` tag (e.g. 'left|through|through;right') into per-lane bitmasks."""
    if not raw or not isinstance(raw, str):
        return []
    out: list[int] = []
    for lane_str in raw.split('|'):
        mask = 0
        for token in lane_str.strip().lower().split(';'):
            tok = token.strip()
            if tok in TURN_BIT:
                mask |= TURN_BIT[tok]
        out.append(mask)
    return out


def parse_int_tag(raw: Any, default: int = 0) -> int:
    if raw is None:
        return default
    m = re.search(r'\d+', str(raw))
    return int(m.group(0)) if m else default


def parse_voltage_kv(raw: Any) -> float:
    """Parse OSM `voltage` tag (often semicolon-delimited volts like '154000;66000') to max kV."""
    if raw is None:
        return 0.0
    best_v = 0.0
    for part in str(raw).replace(',', ';').split(';'):
        m = re.search(r'(\d+(?:\.\d+)?)', part)
        if not m:
            continue
        val = float(m.group(1))
        if val > best_v:
            best_v = val
    # OSM stores volts (e.g. 66000); convert >= 1000 V to kV.
    return round(best_v / 1000.0, 1) if best_v >= 1000.0 else round(best_v, 1)


def parse_height_m(raw: Any, default: float = 0.0) -> float:
    if raw is None:
        return default
    m = re.search(r'(\d+(?:\.\d+)?)', str(raw))
    return round(float(m.group(1)), 1) if m else default


def _q(val: float) -> float:
    """Quantize local metres to 0.5 m precision to keep gzip payloads compact."""
    return round(val * 2.0) * 0.5


def build_overpass_query(south: float, west: float, north: float, east: float) -> str:
    bbox = f'{south:.5f},{west:.5f},{north:.5f},{east:.5f}'
    return (
        '[out:json][timeout:60];('
        f'way["highway"]["lanes"]({bbox});'
        f'way["highway"]["turn:lanes"]({bbox});'
        f'way["highway"]["turn:lanes:forward"]({bbox});'
        f'way["highway"]["turn:lanes:backward"]({bbox});'
        f'node["power"~"^(tower|portal)$"]({bbox});'
        f'node["highway"="traffic_signals"]({bbox});'
        f'node["traffic_sign"~"^JP:"]({bbox});'
        ');out body;>;out skel qt;'
    )


def extract_street_metadata(osm_doc: dict[str, Any], box: tuple[float, float, float, float] | None = None) -> dict[str, Any]:
    """
    Convert an Overpass JSON payload into schema-v1 Kyoto/Kansai street metadata:
      - `roads`: ways with explicit `lanes` or `turn:lanes*` tags + local `(x, z)` polylines
      - `pylons`: `power=tower|portal` nodes with voltage (kV) and optional height (m)
      - `gantries`: `highway=traffic_signals` / `traffic_sign=JP:*` nodes with local `(x, z)`
    """
    elements = osm_doc.get('elements') or []
    nodes: dict[int, tuple[float, float, dict[str, Any]]] = {}
    for el in elements:
        if el.get('type') != 'node':
            continue
        lat = el.get('lat')
        lon = el.get('lon')
        if lat is None or lon is None:
            continue
        x, z = R.to_local(float(lat), float(lon))
        nodes[int(el['id'])] = (x, z, el.get('tags') or {})

    def in_box(x: float, z: float) -> bool:
        if box is None:
            return True
        return box[0] <= x <= box[2] and box[1] <= z <= box[3]

    roads: list[dict[str, Any]] = []
    pylons: list[dict[str, Any]] = []
    gantries: list[dict[str, Any]] = []

    for nid, (x, z, tags) in nodes.items():
        if not in_box(x, z):
            continue
        power = tags.get('power')
        if power in ('tower', 'portal'):
            voltage_kv = parse_voltage_kv(tags.get('voltage'))
            height_m = parse_height_m(tags.get('height'), 38.0 if voltage_kv >= 154.0 else 28.0)
            pylons.append({
                'id': nid,
                'x': _q(x),
                'z': _q(z),
                'kv': voltage_kv,
                'h': height_m,
                'portal': power == 'portal',
            })
        elif tags.get('highway') == 'traffic_signals' or str(tags.get('traffic_sign', '')).startswith('JP:'):
            gantries.append({
                'id': nid,
                'x': _q(x),
                'z': _q(z),
                'kind': 'signal' if tags.get('highway') == 'traffic_signals' else 'sign',
                'sign': str(tags.get('traffic_sign', '')),
                'name': str(tags.get('name', '')),
            })

    for el in elements:
        if el.get('type') != 'way':
            continue
        tags = el.get('tags') or {}
        if 'highway' not in tags:
            continue
        lanes = parse_int_tag(tags.get('lanes'), 0)
        lanes_fwd = parse_int_tag(tags.get('lanes:forward'), 0)
        lanes_bwd = parse_int_tag(tags.get('lanes:backward'), 0)
        turn_all = parse_turn_lanes(tags.get('turn:lanes'))
        turn_fwd = parse_turn_lanes(tags.get('turn:lanes:forward'))
        turn_bwd = parse_turn_lanes(tags.get('turn:lanes:backward'))
        if lanes <= 0 and not (turn_all or turn_fwd or turn_bwd):
            continue

        pts: list[float] = []
        any_inside = False
        for ref in el.get('nodes') or []:
            node = nodes.get(int(ref))
            if node is None:
                continue
            nx, nz, _ = node
            if in_box(nx, nz):
                any_inside = True
            qx, qz = _q(nx), _q(nz)
            if len(pts) >= 2 and pts[-2] == qx and pts[-1] == qz:
                continue
            pts.extend((qx, qz))
        if len(pts) < 4 or not any_inside:
            continue

        entry: dict[str, Any] = {
            'id': int(el['id']),
            'hw': str(tags.get('highway', '')),
            'lanes': lanes or max(len(turn_all), lanes_fwd + lanes_bwd),
            'pts': pts,
        }
        if lanes_fwd > 0:
            entry['lanesFwd'] = lanes_fwd
        if lanes_bwd > 0:
            entry['lanesBwd'] = lanes_bwd
        if turn_all:
            entry['turn'] = turn_all
        if turn_fwd:
            entry['turnFwd'] = turn_fwd
        if turn_bwd:
            entry['turnBwd'] = turn_bwd
        if tags.get('oneway') in ('yes', '1', 'true', '-1'):
            entry['oneway'] = tags.get('oneway')
        maxspeed = parse_int_tag(tags.get('maxspeed'), 0)
        if maxspeed > 0:
            entry['maxspeed'] = maxspeed
        if tags.get('name'):
            entry['name'] = str(tags['name'])
        roads.append(entry)

    return {
        'schema': SCHEMA_VERSION,
        'origin': {'lat': R.ORIGIN[0], 'lon': R.ORIGIN[1]},
        'counts': {
            'roads': len(roads),
            'pylons': len(pylons),
            'gantries': len(gantries),
        },
        'roads': roads,
        'pylons': pylons,
        'gantries': gantries,
    }


def fetch_overpass(south: float, west: float, north: float, east: float) -> dict[str, Any]:
    query = build_overpass_query(south, west, north, east)
    req = urllib.request.Request(
        OVERPASS_ENDPOINT,
        data=urllib.parse.urlencode({'data': query}).encode('utf-8'),
        headers={'User-Agent': 'KUAS-Photography-Club-GeoTools/1.0'},
    )
    with urllib.request.urlopen(req, timeout=90) as resp:
        return json.loads(resp.read().decode('utf-8'))


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description='Extract OSM road-lane, turn-lane & power-tower metadata sidecar.')
    parser.add_argument('--input', help='Path to local Overpass JSON file (.json or .json.gz)')
    parser.add_argument('--fetch', action='store_true', help='Fetch live from Overpass API using --bbox')
    parser.add_argument('--bbox', help='south,west,north,east in WGS84 degrees (defaults to region.LINES)')
    parser.add_argument('--output', required=True, help='Output .json or .json.gz path')
    args = parser.parse_args(argv)

    box: tuple[float, float, float, float] | None = None
    if args.bbox:
        parts = [float(v.strip()) for v in args.bbox.split(',')]
        if len(parts) != 4:
            parser.error('--bbox must be south,west,north,east')
        south, west, north, east = parts
        x0, z1 = R.to_local(south, west)
        x1, z0 = R.to_local(north, east)
        box = (min(x0, x1), min(z0, z1), max(x0, x1), max(z0, z1))
    else:
        minx, minz, maxx, maxz = R.LINES
        south, west = R.to_geo(minx, maxz)
        north, east = R.to_geo(maxx, minz)
        box = R.LINES

    if args.input:
        opener = gzip.open if args.input.endswith('.gz') else open
        with opener(args.input, 'rt', encoding='utf-8') as f:
            osm_doc = json.load(f)
    elif args.fetch:
        osm_doc = fetch_overpass(south, west, north, east)
    else:
        parser.error('Provide --input <overpass.json> or --fetch')

    meta = extract_street_metadata(osm_doc, box=box)
    raw = json.dumps(meta, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
    os.makedirs(os.path.dirname(os.path.abspath(args.output)), exist_ok=True)
    if args.output.endswith('.gz'):
        with gzip.open(args.output, 'wb', compresslevel=9) as out_f:
            out_f.write(raw)
    else:
        with open(args.output, 'wb') as out_f:
            out_f.write(raw)

    print(
        f"wrote {args.output}: roads={meta['counts']['roads']} "
        f"pylons={meta['counts']['pylons']} gantries={meta['counts']['gantries']} raw={len(raw)}B"
    )
    return 0


if __name__ == '__main__':
    sys.exit(main())
