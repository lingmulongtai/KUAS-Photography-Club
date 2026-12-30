/**
 * Runtime schema & lightweight spatial lookup for optional OpenStreetMap street metadata
 * (`street-meta.json.gz`, schema version 1 produced by `tools/kyoto-data/extract_osm_street_meta.py`).
 *
 * Ships a compact curated Kyoto seed (`KYOTO_OSM_STREET_META_SEED`) covering major Kyoto avenues
 * (Karasuma, Shijo, Oike, Gojo, Sanjo, Kawaramachi) so turn-lane markings and pylon voltage heights
 * work with zero network latency and zero 404 console noise when an external sidecar is absent.
 */

export const OSM_STREET_META_VERSION = 1;

/** Compact bitmasks matching `tools/kyoto-data/extract_osm_street_meta.py` `TURN_BIT`. */
export const OSM_TURN_BIT = {
  left: 1 << 0,
  slight_left: 1 << 1,
  through: 1 << 2,
  slight_right: 1 << 3,
  right: 1 << 4,
  reverse: 1 << 5,
} as const;

export interface OsmRoadMeta {
  readonly id: number;
  readonly hw: string;
  readonly lanes: number;
  readonly lf?: number;
  readonly lb?: number;
  readonly tl?: readonly number[];
  readonly tf?: readonly number[];
  readonly tb?: readonly number[];
  /** Flat `[x0, z0, x1, z1, ...]` in Kyoto-local metres (+x east, +z south). */
  readonly pts: readonly number[];
}

export interface OsmPylonMeta {
  readonly id: number;
  readonly x: number;
  readonly z: number;
  readonly kv: number;
  readonly h: number;
  readonly portal?: boolean;
}

export interface OsmGantryMeta {
  readonly id: number;
  readonly x: number;
  readonly z: number;
  readonly kind: 'signal' | 'sign';
  readonly sign?: string;
  readonly name?: string;
}

export interface OsmStreetMeta {
  readonly v: number;
  readonly roads: readonly OsmRoadMeta[];
  readonly pylons: readonly OsmPylonMeta[];
  readonly gantries: readonly OsmGantryMeta[];
}

/**
 * Curated Kyoto avenue lane / turn-lane seed (Shijo-Karasuma tangent-plane metres)
 * derived from real Kyoto multi-lane arterials (left-hand traffic: outer lane = left/through,
 * center lane = through, inner lane = right-turn pocket).
 */
export const KYOTO_OSM_STREET_META_SEED: OsmStreetMeta = {
  v: OSM_STREET_META_VERSION,
  roads: [
    // Karasuma-dori (north-south 4-6 lane boulevard: Gojo -> Shijo -> Oike -> Marutamachi)
    {
      id: 900001,
      hw: 'primary',
      lanes: 6,
      lf: 3,
      lb: 3,
      tf: [OSM_TURN_BIT.left | OSM_TURN_BIT.through, OSM_TURN_BIT.through, OSM_TURN_BIT.right],
      tb: [OSM_TURN_BIT.left | OSM_TURN_BIT.through, OSM_TURN_BIT.through, OSM_TURN_BIT.right],
      pts: [0, -1700, 0, -820, 0, 0, 0, 880, 0, 1520],
    },
    // Shijo-dori (east-west 4-lane arterial: Nishioji -> Omiya -> Karasuma -> Kawaramachi -> Gion)
    {
      id: 900002,
      hw: 'primary',
      lanes: 4,
      lf: 2,
      lb: 2,
      tf: [OSM_TURN_BIT.left | OSM_TURN_BIT.through, OSM_TURN_BIT.through],
      tb: [OSM_TURN_BIT.left | OSM_TURN_BIT.through, OSM_TURN_BIT.right],
      pts: [-2520, 5.5, -1135, -1.5, 0, 0, 920, 0, 1450, 0],
    },
    // Oike-dori (east-west 6-lane grand boulevard)
    {
      id: 900003,
      hw: 'primary',
      lanes: 6,
      lf: 3,
      lb: 3,
      tf: [OSM_TURN_BIT.left, OSM_TURN_BIT.through, OSM_TURN_BIT.right],
      tb: [OSM_TURN_BIT.left, OSM_TURN_BIT.through, OSM_TURN_BIT.right],
      pts: [-2520, -816, -980, -816, 0, -816, 920, -816],
    },
    // Gojo-dori (Route 9 / Route 1 east-west 6-lane highway)
    {
      id: 900004,
      hw: 'trunk',
      lanes: 6,
      lf: 3,
      lb: 3,
      tf: [OSM_TURN_BIT.left | OSM_TURN_BIT.through, OSM_TURN_BIT.through, OSM_TURN_BIT.right],
      tb: [OSM_TURN_BIT.left | OSM_TURN_BIT.through, OSM_TURN_BIT.through, OSM_TURN_BIT.right],
      pts: [-2800, 876, -900, 876, 0, 876, 1080, 876],
    },
    // Kawaramachi-dori (north-south 4-6 lane downtown avenue)
    {
      id: 900005,
      hw: 'primary',
      lanes: 6,
      lf: 3,
      lb: 3,
      tf: [OSM_TURN_BIT.left | OSM_TURN_BIT.through, OSM_TURN_BIT.through, OSM_TURN_BIT.right],
      tb: [OSM_TURN_BIT.left | OSM_TURN_BIT.through, OSM_TURN_BIT.through, OSM_TURN_BIT.right],
      pts: [920, -1700, 920, -820, 920, 0, 920, 880],
    },
    // Sanjo-dori (Uzumasa / Randen shared-road boulevard near KUAS)
    {
      id: 900006,
      hw: 'secondary',
      lanes: 4,
      lf: 2,
      lb: 2,
      tf: [OSM_TURN_BIT.left | OSM_TURN_BIT.through, OSM_TURN_BIT.through],
      tb: [OSM_TURN_BIT.left | OSM_TURN_BIT.through, OSM_TURN_BIT.through],
      pts: [-3706.5, -518.0, -3356.5, -523.0, -3140.5, -525, -2520, -527.5],
    },
  ],
  pylons: [],
  gantries: [],
};

export function getDefaultKyotoStreetMeta(): OsmStreetMeta {
  return KYOTO_OSM_STREET_META_SEED;
}

/** Validate and normalize an untrusted JSON object into schema-v1 `OsmStreetMeta`. */
export function parseOsmStreetMeta(raw: unknown): OsmStreetMeta | null {
  if (!raw || typeof raw !== 'object') return null;
  const doc = raw as Record<string, unknown>;
  if (doc.v !== OSM_STREET_META_VERSION) return null;
  const roadsIn = Array.isArray(doc.roads) ? doc.roads : [];
  const pylonsIn = Array.isArray(doc.pylons) ? doc.pylons : [];
  const gantriesIn = Array.isArray(doc.gantries) ? doc.gantries : [];

  const roads: OsmRoadMeta[] = [];
  for (const r of roadsIn) {
    if (!r || typeof r !== 'object') continue;
    const o = r as Record<string, unknown>;
    if (typeof o.id !== 'number' || !Array.isArray(o.pts) || o.pts.length < 4) continue;
    const pts: number[] = [];
    let validPts = true;
    for (const v of o.pts) {
      if (typeof v !== 'number' || !Number.isFinite(v)) {
        validPts = false;
        break;
      }
      pts.push(v);
    }
    if (!validPts) continue;
    const readMasks = (arr: unknown): number[] | undefined => {
      if (!Array.isArray(arr) || arr.length === 0) return undefined;
      return arr.map((v) => (typeof v === 'number' && Number.isFinite(v) ? (v | 0) : 0));
    };
    roads.push({
      id: o.id,
      hw: typeof o.hw === 'string' ? o.hw : 'secondary',
      lanes: typeof o.lanes === 'number' && Number.isFinite(o.lanes) ? Math.max(0, Math.round(o.lanes)) : 0,
      lf: typeof o.lf === 'number' && Number.isFinite(o.lf) ? Math.max(0, Math.round(o.lf)) : undefined,
      lb: typeof o.lb === 'number' && Number.isFinite(o.lb) ? Math.max(0, Math.round(o.lb)) : undefined,
      tl: readMasks(o.tl),
      tf: readMasks(o.tf),
      tb: readMasks(o.tb),
      pts,
    });
  }

  const pylons: OsmPylonMeta[] = [];
  for (const p of pylonsIn) {
    if (!p || typeof p !== 'object') continue;
    const o = p as Record<string, unknown>;
    if (typeof o.x !== 'number' || typeof o.z !== 'number' || !Number.isFinite(o.x) || !Number.isFinite(o.z)) continue;
    pylons.push({
      id: typeof o.id === 'number' ? o.id : pylons.length,
      x: o.x,
      z: o.z,
      kv: typeof o.kv === 'number' && Number.isFinite(o.kv) ? o.kv : 0,
      h: typeof o.h === 'number' && Number.isFinite(o.h) && o.h > 8 ? o.h : 36,
      portal: Boolean(o.portal),
    });
  }

  const gantries: OsmGantryMeta[] = [];
  for (const g of gantriesIn) {
    if (!g || typeof g !== 'object') continue;
    const o = g as Record<string, unknown>;
    if (typeof o.x !== 'number' || typeof o.z !== 'number' || !Number.isFinite(o.x) || !Number.isFinite(o.z)) continue;
    gantries.push({
      id: typeof o.id === 'number' ? o.id : gantries.length,
      x: o.x,
      z: o.z,
      kind: o.kind === 'sign' ? 'sign' : 'signal',
      sign: typeof o.sign === 'string' ? o.sign : undefined,
      name: typeof o.name === 'string' ? o.name : undefined,
    });
  }

  return { v: OSM_STREET_META_VERSION, roads, pylons, gantries };
}

/**
 * Translate a single OSM turn-lane bitmask into our `ROAD_STENCIL_CELLS` index:
 *   2 = arrow-straight, 3 = arrow-right, 4 = arrow-left, 5 = arrow-straight-left
 */
export function turnMaskToStencilCell(mask: number): number | null {
  const m = mask | 0;
  if (m <= 0) return null;
  const hasLeft = Boolean(m & (OSM_TURN_BIT.left | OSM_TURN_BIT.slight_left));
  const hasRight = Boolean(m & (OSM_TURN_BIT.right | OSM_TURN_BIT.slight_right));
  const hasThrough = Boolean(m & OSM_TURN_BIT.through);
  if (hasLeft && hasThrough) return 5;
  if (hasLeft && !hasRight) return 4;
  if (hasRight && !hasLeft) return 3;
  if (hasThrough) return 2;
  return null;
}

/**
 * Look up the best matching OSM `turn:lanes` stencil cell near `(x, z)` for a travel direction `(ux, uz)`
 * and lane index (`laneIndex`: 0 = outer/curbside lane, `laneCount - 1` = innermost lane).
 * Maps outer (`0 -> 0`), inner (`laneCount - 1 -> masks.length - 1`), and middle lanes proportionally
 * so 2-lane vs 3-lane OSM turn arrays never duplicate right-turn arrows or drop inner turn pockets.
 */
export function resolveOsmTurnStencilCell(
  meta: OsmStreetMeta | null | undefined,
  x: number,
  z: number,
  ux: number,
  uz: number,
  laneIndex = 0,
  maxDistM = 28,
  laneCount?: number,
): number | null {
  if (!meta || meta.roads.length === 0) return null;
  let bestDist2 = maxDistM * maxDistM;
  let bestMask = 0;

  for (let r = 0; r < meta.roads.length; r++) {
    const road = meta.roads[r];
    const pts = road.pts;
    for (let i = 0; i + 3 < pts.length; i += 2) {
      const ax = pts[i];
      const az = pts[i + 1];
      const bx = pts[i + 2];
      const bz = pts[i + 3];
      const dx = bx - ax;
      const dz = bz - az;
      const len2 = dx * dx + dz * dz;
      if (len2 < 1) continue;
      const t = Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / len2));
      const px = ax + dx * t;
      const pz = az + dz * t;
      const d2 = (x - px) * (x - px) + (z - pz) * (z - pz);
      if (d2 >= bestDist2) continue;
      const invLen = 1 / Math.sqrt(len2);
      const dot = (dx * ux + dz * uz) * invLen;
      if (Math.abs(dot) < 0.72) continue;
      const masks = dot >= 0 ? (road.tf ?? road.tl) : (road.tb ?? road.tl);
      if (!masks || masks.length === 0) continue;
      let idx: number;
      if (laneCount !== undefined && laneCount > 1 && masks.length !== laneCount) {
        if (laneIndex <= 0) {
          idx = 0;
        } else if (laneIndex >= laneCount - 1) {
          idx = masks.length - 1;
        } else if (masks.length === 2) {
          // 3 rendered lanes vs 2 OSM masks (outer + inner right): keep middle lane through-only
          bestDist2 = d2;
          bestMask = OSM_TURN_BIT.through;
          continue;
        } else {
          idx = Math.max(1, Math.min(masks.length - 2, Math.round((laneIndex / (laneCount - 1)) * (masks.length - 1))));
        }
      } else {
        idx = Math.max(0, Math.min(masks.length - 1, laneIndex));
      }
      bestDist2 = d2;
      bestMask = masks[idx];
    }
  }
  return bestMask > 0 ? turnMaskToStencilCell(bestMask) : null;
}

/**
 * Load an optional external `street-meta.json.gz` sidecar (gzip or plain JSON) and fall back
 * cleanly to `KYOTO_OSM_STREET_META_SEED` on missing file, network error, or invalid payload.
 */
export async function loadOptionalOsmStreetMeta(
  url?: string | null,
  opts?: { signal?: AbortSignal; fetchImpl?: typeof fetch; fallback?: OsmStreetMeta },
): Promise<OsmStreetMeta> {
  const fallback = opts?.fallback ?? KYOTO_OSM_STREET_META_SEED;
  if (!url) return fallback;
  const doFetch = opts?.fetchImpl ?? fetch;
  try {
    const res = await doFetch(url, { signal: opts?.signal });
    if (!res.ok) return fallback;
    const buf = new Uint8Array(await res.arrayBuffer());
    let text: string;
    if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b && typeof DecompressionStream !== 'undefined') {
      // Pipe concurrently through DecompressionStream so large >64 KB payloads never deadlock on backpressure
      const body = new Response(buf).body;
      if (body) {
        text = await new Response(body.pipeThrough(new DecompressionStream('gzip'))).text();
      } else {
        const ds = new DecompressionStream('gzip');
        const textPromise = new Response(ds.readable).text();
        const writer = ds.writable.getWriter();
        await Promise.all([textPromise, writer.write(buf).then(() => writer.close())]);
        text = await textPromise;
      }
    } else {
      text = new TextDecoder().decode(buf);
    }
    const parsed = parseOsmStreetMeta(JSON.parse(text));
    if (!parsed) return fallback;
    return {
      v: OSM_STREET_META_VERSION,
      roads: parsed.roads.length > 0 ? parsed.roads : fallback.roads,
      pylons: parsed.pylons.length > 0 ? parsed.pylons : fallback.pylons,
      gantries: parsed.gantries.length > 0 ? parsed.gantries : fallback.gantries,
    };
  } catch {
    return fallback;
  }
}
