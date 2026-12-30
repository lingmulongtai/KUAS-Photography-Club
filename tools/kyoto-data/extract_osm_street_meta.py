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
import math
import os
import re
import sys
import tempfile
import urllib.error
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

_SIGNED_INT_RE = re.compile(r'^\s*([+-]?\d+)')
_SIGNED_NUM_RE = re.compile(r'([+-]?\d+(?:\.\d+)?)')
_THOUSANDS_COMMA_RE = re.compile(r'(?<=\d),(?=\d{3}(?!\d))')


def _finite_float(raw: Any) -> float | None:
    try:
        val = float(raw)
    except (TypeError, ValueError):
        return None
    return val if math.isfinite(val) else None


def _parse_osm_id(raw: Any) -> int | None:
    if isinstance(raw, bool) or raw is None:
        return None
    try:
        val = int(raw)
    except (TypeError, ValueError):
        return None
    return val


def parse_turn_lanes(raw: str | None) -> list[int]:
    """Parse an OSM `turn:lanes*` tag (e.g. 'left|through|through;right') into per-lane bitmasks."""
    if not raw or not isinstance(raw, str) or not raw.strip():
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


def parse_int_tag(raw: Any, default: int = 0, *, max_value: int = 1000) -> int:
    if raw is None or isinstance(raw, bool):
        return default
    m = _SIGNED_INT_RE.match(str(raw))
    if not m:
        return default
    val = int(m.group(1))
    if val <= 0 or val > max_value:
        return default
    return val


def parse_voltage_kv(raw: Any) -> float:
    """Parse OSM `voltage` tag (e.g. '154000;66000', '6,600', '66 kV', '500 V') to max kV."""
    if raw is None or isinstance(raw, bool):
        return 0.0
    # Strip thousands commas (e.g. '6,600' -> '6600') before splitting multi-circuit lists.
    normalized = _THOUSANDS_COMMA_RE.sub('', str(raw))
    best_kv = 0.0
    for part in normalized.replace(',', ';').split(';'):
        chunk = part.strip()
        if not chunk:
            continue
        m = _SIGNED_NUM_RE.search(chunk)
        if not m:
            continue
        val = _finite_float(m.group(1))
        if val is None or val <= 0.0 or val > 2_000_000.0:
            continue
        unit_tail = chunk[m.end():].strip().lower()
        if unit_tail.startswith('kv'):
            kv = val
        elif unit_tail.startswith('v'):
            kv = val / 1000.0
        else:
            # OSM voltage tags are stored in volts (e.g. 66000, 154000, 500).
            kv = val / 1000.0
        if kv > best_kv:
            best_kv = kv
    return round(best_kv, 1)


def parse_height_m(raw: Any, default: float = 0.0) -> float:
    if raw is None or isinstance(raw, bool):
        return default
    text = str(raw).strip()
    if not text:
        return default
    m = _SIGNED_NUM_RE.match(text)
    if not m:
        return default
    val = _finite_float(m.group(1))
    if val is None or val <= 0.0 or val > 1000.0:
        return default
    return round(val, 1)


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
    if not isinstance(osm_doc, dict):
        raise ValueError('OSM payload must be a JSON object')
    elements = osm_doc.get('elements') or []
    if not isinstance(elements, list):
        raise ValueError('OSM payload `elements` must be a list')

    nodes: dict[int, tuple[float, float, dict[str, Any]]] = {}
    for el in elements:
        if not isinstance(el, dict) or el.get('type') != 'node':
            continue
        nid = _parse_osm_id(el.get('id'))
        lat = _finite_float(el.get('lat'))
        lon = _finite_float(el.get('lon'))
        if nid is None or lat is None or lon is None:
            continue
        if not (-90.0 <= lat <= 90.0 and -180.0 <= lon <= 180.0):
            continue
        x, z = R.to_local(lat, lon)
        if not (math.isfinite(x) and math.isfinite(z)):
            continue
        tags = el.get('tags') if isinstance(el.get('tags'), dict) else {}
        nodes[nid] = (x, z, tags)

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
        if not isinstance(el, dict) or el.get('type') != 'way':
            continue
        wid = _parse_osm_id(el.get('id'))
        tags = el.get('tags') if isinstance(el.get('tags'), dict) else {}
        if wid is None or 'highway' not in tags:
            continue
        lanes = parse_int_tag(tags.get('lanes'), 0, max_value=32)
        lanes_fwd = parse_int_tag(tags.get('lanes:forward'), 0, max_value=16)
        lanes_bwd = parse_int_tag(tags.get('lanes:backward'), 0, max_value=16)
        turn_all = parse_turn_lanes(tags.get('turn:lanes'))
        turn_fwd = parse_turn_lanes(tags.get('turn:lanes:forward'))
        turn_bwd = parse_turn_lanes(tags.get('turn:lanes:backward'))
        if lanes <= 0 and not (turn_all or turn_fwd or turn_bwd):
            continue

        pts: list[float] = []
        any_inside = False
        raw_refs = el.get('nodes') or []
        if not isinstance(raw_refs, list):
            continue
        for ref in raw_refs:
            rid = _parse_osm_id(ref)
            if rid is None:
                continue
            node = nodes.get(rid)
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

        inferred_lanes = max(
            len(turn_all),
            max(lanes_fwd, len(turn_fwd)) + max(lanes_bwd, len(turn_bwd)),
        )
        entry: dict[str, Any] = {
            'id': wid,
            'hw': str(tags.get('highway', '')),
            'lanes': lanes or inferred_lanes,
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
        maxspeed = parse_int_tag(tags.get('maxspeed'), 0, max_value=300)
        if maxspeed > 0:
            entry['maxspeed'] = maxspeed
        if tags.get('name'):
            entry['name'] = str(tags['name'])
        roads.append(entry)

    roads.sort(key=lambda item: item['id'])
    pylons.sort(key=lambda item: item['id'])
    gantries.sort(key=lambda item: item['id'])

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


def validate_overpass_doc(osm_doc: Any) -> dict[str, Any]:
    """Raise RuntimeError if an Overpass API response contains a server-side remark error."""
    if not isinstance(osm_doc, dict):
        raise RuntimeError('Overpass response is not a JSON object')
    remark = osm_doc.get('remark')
    if isinstance(remark, str) and remark.strip():
        raise RuntimeError(f'Overpass API remark error: {remark.strip()}')
    if 'elements' not in osm_doc or not isinstance(osm_doc['elements'], list):
        raise RuntimeError('Overpass response missing `elements` array')
    return osm_doc


def fetch_overpass(south: float, west: float, north: float, east: float) -> dict[str, Any]:
    query = build_overpass_query(south, west, north, east)
    req = urllib.request.Request(
        OVERPASS_ENDPOINT,
        data=urllib.parse.urlencode({'data': query}).encode('utf-8'),
        headers={'User-Agent': 'KUAS-Photography-Club-GeoTools/1.0'},
    )
    try:
        with urllib.request.urlopen(req, timeout=90) as resp:
            status = getattr(resp, 'status', 200)
            if status != 200:
                raise RuntimeError(f'Overpass API returned HTTP {status}')
            body = resp.read().decode('utf-8')
    except (urllib.error.HTTPError, urllib.error.URLError) as exc:
        raise RuntimeError(f'Overpass API request failed: {exc}') from exc
    try:
        doc = json.loads(body)
    except json.JSONDecodeError as exc:
        raise RuntimeError(f'Overpass API returned invalid JSON: {exc}') from exc
    return validate_overpass_doc(doc)


def _write_atomic(path: str, data: bytes) -> None:
    out_abs = os.path.abspath(path)
    out_dir = os.path.dirname(out_abs)
    os.makedirs(out_dir, exist_ok=True)
    fd, tmp_path = tempfile.mkstemp(prefix='.street-meta-', dir=out_dir)
    try:
        with os.fdopen(fd, 'wb') as out_f:
            out_f.write(data)
        os.replace(tmp_path, out_abs)
    except BaseException:
        if os.path.exists(tmp_path):
            os.unlink(tmp_path)
        raise


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description='Extract OSM road-lane, turn-lane & power-tower metadata sidecar.')
    parser.add_argument('--input', help='Path to local Overpass JSON file (.json or .json.gz)')
    parser.add_argument('--fetch', action='store_true', help='Fetch live from Overpass API using --bbox')
    parser.add_argument('--bbox', help='south,west,north,east in WGS84 degrees (defaults to region.LINES)')
    parser.add_argument('--output', required=True, help='Output .json or .json.gz path')
    args = parser.parse_args(argv)

    box: tuple[float, float, float, float] | None = None
    if args.bbox:
        raw_parts = [v.strip() for v in args.bbox.split(',')]
        if len(raw_parts) != 4:
            parser.error('--bbox must be south,west,north,east')
        parsed = [_finite_float(v) for v in raw_parts]
        if any(v is None for v in parsed):
            parser.error('--bbox coordinates must be finite numbers')
        south, west, north, east = (float(v) for v in parsed)  # type: ignore[arg-type]
        if not (-90.0 <= south < north <= 90.0 and -180.0 <= west < east <= 180.0):
            parser.error('--bbox must satisfy -90 <= south < north <= 90 and -180 <= west < east <= 180')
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
            osm_doc = validate_overpass_doc(json.load(f))
    elif args.fetch:
        osm_doc = fetch_overpass(south, west, north, east)
    else:
        parser.error('Provide --input <overpass.json> or --fetch')

    meta = extract_street_metadata(osm_doc, box=box)
    raw = json.dumps(meta, ensure_ascii=False, separators=(',', ':'), allow_nan=False).encode('utf-8')
    payload = gzip.compress(raw, compresslevel=9, mtime=0) if args.output.endswith('.gz') else raw
    _write_atomic(args.output, payload)

    print(
        f"wrote {args.output}: roads={meta['counts']['roads']} "
        f"pylons={meta['counts']['pylons']} gantries={meta['counts']['gantries']} raw={len(raw)}B"
    )
    return 0


if __name__ == '__main__':
    sys.exit(main())
