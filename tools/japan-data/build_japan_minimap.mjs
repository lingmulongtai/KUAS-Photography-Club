#!/usr/bin/env node
/**
 * Generate compact 47-prefecture nationwide Japan minimap outlines and major lakes
 * in hero local metres (`public/japan/minimap-japan.json`).
 *
 * Schema matches `MinimapRawData` in `src/scripts/hero/place-name.ts` verbatim:
 *   { version, scale, bounds, prefectures, municipalities, water: { lakes, rivers } }
 *
 * Public open geodata sources (all real survey / official data):
 * - 47 prefecture outlines:
 *   1) SmartNews SMRI japan-topography (derived from MLIT National Land Numerical Information N03)
 *   2) Fallback: dataofjapan/land `japan.geojson`
 * - 14 major Japanese lakes (Biwa, Kasumigaura, Saroma, Inawashiro, Nakaumi, Kussharo,
 *   Shinji, Shikotsu, Toya, Hamana, Towada, Kawaguchi, Ashi, Tazawa):
 *   MLIT National Land Numerical Information W09 Lakes (`W09-05_GML.zip`).
 *
 * Projection matches `toLocal(lat, lon)` in `src/scripts/hero/geo.ts` verbatim.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');
const OUT_FILE = path.join(ROOT, 'public/japan/minimap-japan.json');

// Must match src/scripts/hero/geo.ts verbatim.
const ORIGIN_LAT = 35.0036;
const ORIGIN_LON = 135.7595;
const M_PER_DEG_LON = 91284.17129262601;
const M_PER_DEG_LAT = 110940.6404266756;

const SCALE_M = 200; // 200 m quantized steps for compact nationwide rendering
const PREF_SIMPLIFY_TOL_M = 1000; // Douglas-Peucker tolerance (~1.0 km)
const MIN_ISLET_AREA_M2 = 1_500_000; // 1.5 km² minimum islet area

const PREF_GEOJSON_SOURCES = [
  'https://raw.githubusercontent.com/smartnews-smri/japan-topography/main/data/municipality/geojson/s0010/prefectures.json',
  'https://raw.githubusercontent.com/dataofjapan/land/master/japan.geojson',
];

const MLIT_W09_LAKES_URL = 'https://nlftp.mlit.go.jp/ksj/gml/data/W09/W09-05/W09-05_GML.zip';

/** Official JIS X 0401 prefecture codes (01..47) with JA + EN names matching build_minimap.py. */
const PREFECTURES = [
  ['01', '北海道', 'Hokkaido'],
  ['02', '青森県', 'Aomori'],
  ['03', '岩手県', 'Iwate'],
  ['04', '宮城県', 'Miyagi'],
  ['05', '秋田県', 'Akita'],
  ['06', '山形県', 'Yamagata'],
  ['07', '福島県', 'Fukushima'],
  ['08', '茨城県', 'Ibaraki'],
  ['09', '栃木県', 'Tochigi'],
  ['10', '群馬県', 'Gunma'],
  ['11', '埼玉県', 'Saitama'],
  ['12', '千葉県', 'Chiba'],
  ['13', '東京都', 'Tokyo'],
  ['14', '神奈川県', 'Kanagawa'],
  ['15', '新潟県', 'Niigata'],
  ['16', '富山県', 'Toyama'],
  ['17', '石川県', 'Ishikawa'],
  ['18', '福井県', 'Fukui'],
  ['19', '山梨県', 'Yamanashi'],
  ['20', '長野県', 'Nagano'],
  ['21', '岐阜県', 'Gifu'],
  ['22', '静岡県', 'Shizuoka'],
  ['23', '愛知県', 'Aichi'],
  ['24', '三重県', 'Mie'],
  ['25', '滋賀県', 'Shiga'],
  ['26', '京都府', 'Kyoto'],
  ['27', '大阪府', 'Osaka'],
  ['28', '兵庫県', 'Hyogo'],
  ['29', '奈良県', 'Nara'],
  ['30', '和歌山県', 'Wakayama'],
  ['31', '鳥取県', 'Tottori'],
  ['32', '島根県', 'Shimane'],
  ['33', '岡山県', 'Okayama'],
  ['34', '広島県', 'Hiroshima'],
  ['35', '山口県', 'Yamaguchi'],
  ['36', '徳島県', 'Tokushima'],
  ['37', '香川県', 'Kagawa'],
  ['38', '愛媛県', 'Ehime'],
  ['39', '高知県', 'Kochi'],
  ['40', '福岡県', 'Fukuoka'],
  ['41', '佐賀県', 'Saga'],
  ['42', '長崎県', 'Nagasaki'],
  ['43', '熊本県', 'Kumamoto'],
  ['44', '大分県', 'Oita'],
  ['45', '宮崎県', 'Miyazaki'],
  ['46', '鹿児島県', 'Kagoshima'],
  ['47', '沖縄県', 'Okinawa'],
];

const PREF_BY_JA = new Map(PREFECTURES.map(([code, ja, en]) => [ja, { code, ja, en }]));
const PREF_BY_CODE = new Map(PREFECTURES.map(([code, ja, en]) => [code, { code, ja, en }]));

/**
 * Key named Japanese islands explicitly preserved even if a part is small:
 * Okinawa, Ishigaki, Miyako, Sado, Awaji, Yakushima, Amami, Tsushima, Goto, Oki, Rishiri, Rebun.
 * Bounds are [minLon, minLat, maxLon, maxLat].
 */
const KEY_ISLAND_BOXES = [
  [127.55, 26.05, 128.35, 26.92], // Okinawa main island
  [124.05, 24.30, 124.36, 24.64], // Ishigaki
  [125.14, 24.70, 125.49, 24.96], // Miyako
  [138.18, 37.78, 138.58, 38.36], // Sado
  [134.62, 34.18, 135.03, 34.64], // Awaji
  [130.36, 30.22, 130.69, 30.48], // Yakushima
  [129.10, 28.08, 129.74, 28.56], // Amami Oshima
  [129.14, 34.07, 129.52, 34.72], // Tsushima
  [128.60, 32.55, 129.18, 33.32], // Goto Islands
  [132.92, 35.98, 133.42, 36.38], // Oki Islands
  [141.12, 45.09, 141.34, 45.27], // Rishiri
  [140.94, 45.27, 141.10, 45.48], // Rebun
];

/** Top 14 major lakes of Japan to extract from official MLIT W09 survey polygons. */
const TARGET_LAKES = [
  { key: 'biwa', match: '琵琶湖', tolM: 320 },
  { key: 'kasumigaura', match: '霞ヶ浦', tolM: 320 },
  { key: 'saroma', match: 'サロマ湖', tolM: 320 },
  { key: 'inawashiro', match: '猪苗代湖', tolM: 280 },
  { key: 'nakaumi', match: '中海', tolM: 280 },
  { key: 'kussharo', match: '屈斜路湖', tolM: 260 },
  { key: 'shinji', match: '宍道湖', tolM: 260 },
  { key: 'shikotsu', match: '支笏湖', tolM: 260 },
  { key: 'toya', match: '洞爺湖', tolM: 260 },
  { key: 'hamana', match: '浜名湖', tolM: 260 },
  { key: 'towada', match: '十和田湖', tolM: 240 },
  { key: 'kawaguchi', match: '河口湖', tolM: 150 },
  { key: 'ashi', match: '芦ノ湖', tolM: 150 },
  { key: 'tazawa', match: '田沢湖', tolM: 180 },
];

function toLocal(lat, lon) {
  return [(lon - ORIGIN_LON) * M_PER_DEG_LON, -(lat - ORIGIN_LAT) * M_PER_DEG_LAT];
}

function signedAreaM2(pts) {
  let a = 0;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    a += pts[j][0] * pts[i][1] - pts[i][0] * pts[j][1];
  }
  return a * 0.5;
}

function isKeyIsland(lonLatRing) {
  let minLon = Infinity;
  let maxLon = -Infinity;
  let minLat = Infinity;
  let maxLat = -Infinity;
  for (const [lon, lat] of lonLatRing) {
    if (lon < minLon) minLon = lon;
    if (lon > maxLon) maxLon = lon;
    if (lat < minLat) minLat = lat;
    if (lat > maxLat) maxLat = lat;
  }
  const cx = (minLon + maxLon) * 0.5;
  const cy = (minLat + maxLat) * 0.5;
  for (const [x0, y0, x1, y1] of KEY_ISLAND_BOXES) {
    if (cx >= x0 && cx <= x1 && cy >= y0 && cy <= y1) return true;
  }
  return false;
}

function sqSegDist(p, a, b) {
  let x = a[0];
  let y = a[1];
  let dx = b[0] - x;
  let dy = b[1] - y;
  if (dx !== 0 || dy !== 0) {
    const t = ((p[0] - x) * dx + (p[1] - y) * dy) / (dx * dx + dy * dy);
    if (t > 1) {
      x = b[0];
      y = b[1];
    } else if (t > 0) {
      x += dx * t;
      y += dy * t;
    }
  }
  dx = p[0] - x;
  dy = p[1] - y;
  return dx * dx + dy * dy;
}

function simplifyDPSection(pts, first, last, sqTol, out) {
  let maxSqDist = sqTol;
  let index = -1;
  for (let i = first + 1; i < last; i++) {
    const sqDist = sqSegDist(pts[i], pts[first], pts[last]);
    if (sqDist > maxSqDist) {
      index = i;
      maxSqDist = sqDist;
    }
  }
  if (index !== -1) {
    if (index - first > 1) simplifyDPSection(pts, first, index, sqTol, out);
    out.push(pts[index]);
    if (last - index > 1) simplifyDPSection(pts, index, last, sqTol, out);
  }
}

/** Closed-ring Douglas-Peucker simplification split at antipodal vertices so the seam stays crisp. */
function simplifyClosedRing(pts, tolM) {
  let ring = pts;
  if (ring.length >= 2 && ring[0][0] === ring[ring.length - 1][0] && ring[0][1] === ring[ring.length - 1][1]) {
    ring = ring.slice(0, -1);
  }
  if (ring.length <= 4) return ring;

  // Find vertex farthest from vertex 0 to split the closed ring cleanly into two open chains.
  let farIdx = Math.floor(ring.length / 2);
  let maxD2 = -1;
  const p0 = ring[0];
  for (let i = 1; i < ring.length; i++) {
    const dx = ring[i][0] - p0[0];
    const dy = ring[i][1] - p0[1];
    const d2 = dx * dx + dy * dy;
    if (d2 > maxD2) {
      maxD2 = d2;
      farIdx = i;
    }
  }

  const sqTol = tolM * tolM;
  const chainA = ring.slice(0, farIdx + 1);
  const chainB = [...ring.slice(farIdx), ring[0]];

  const outA = [chainA[0]];
  simplifyDPSection(chainA, 0, chainA.length - 1, sqTol, outA);
  outA.push(chainA[chainA.length - 1]);

  const outB = [chainB[0]];
  simplifyDPSection(chainB, 0, chainB.length - 1, sqTol, outB);
  // Omit duplicate chainB[0] (already at end of outA) and closing chainB[last] (equals outA[0]).
  const combined = [...outA, ...outB.slice(1)];
  return combined.length >= 3 ? combined : ring;
}

/** Quantize to `scale` metres and delta-encode `[x0, z0, dx1, dz1, ...]`, matching build_minimap.py. */
function encodeRing(pts, scale = SCALE_M) {
  let src = pts;
  if (src.length >= 2 && src[0][0] === src[src.length - 1][0] && src[0][1] === src[src.length - 1][1]) {
    src = src.slice(0, -1);
  }
  const quant = [];
  for (const [x, z] of src) {
    const ix = Math.round(x / scale);
    const iz = Math.round(z / scale);
    if (quant.length && quant[quant.length - 1][0] === ix && quant[quant.length - 1][1] === iz) continue;
    quant.push([ix, iz]);
  }
  while (quant.length >= 2 && quant[0][0] === quant[quant.length - 1][0] && quant[0][1] === quant[quant.length - 1][1]) {
    quant.pop();
  }
  if (quant.length < 3) return [];
  if (Math.abs(signedAreaM2(quant)) < 0.5) return [];

  const out = [quant[0][0], quant[0][1]];
  let px = quant[0][0];
  let pz = quant[0][1];
  for (let i = 1; i < quant.length; i++) {
    const [ix, iz] = quant[i];
    out.push(ix - px, iz - pz);
    px = ix;
    pz = iz;
  }
  return out;
}

function decodeRing(encoded, scale = SCALE_M) {
  const out = [];
  let x = 0;
  let z = 0;
  for (let i = 0; i < encoded.length; i += 2) {
    x += encoded[i];
    z += encoded[i + 1];
    out.push([x * scale, z * scale]);
  }
  return out;
}

function pointInRing(x, z, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0];
    const zi = ring[i][1];
    const xj = ring[j][0];
    const zj = ring[j][1];
    if ((zi > z) !== (zj > z) && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

/** Minimal ZIP reader (handles stored + deflate entries via Central Directory, zero dependencies). */
function readZipEntries(buf) {
  // Locate End of Central Directory (EOCD) signature 0x06054b50 from the end of the file.
  let eocdOffset = -1;
  const minOffset = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) throw new Error('Invalid ZIP archive: EOCD not found');

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  const entries = new Map();
  let off = cdOffset;
  for (let i = 0; i < totalEntries; i++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) throw new Error('Invalid ZIP central directory entry');
    const method = buf.readUInt16LE(off + 10);
    const compSize = buf.readUInt32LE(off + 20);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localHeaderOff = buf.readUInt32LE(off + 42);
    const name = buf.subarray(off + 46, off + 46 + nameLen).toString('utf8');
    off += 46 + nameLen + extraLen + commentLen;

    const localNameLen = buf.readUInt16LE(localHeaderOff + 26);
    const localExtraLen = buf.readUInt16LE(localHeaderOff + 28);
    const dataStart = localHeaderOff + 30 + localNameLen + localExtraLen;
    const rawSlice = buf.subarray(dataStart, dataStart + compSize);
    let data;
    if (method === 0) {
      data = Buffer.from(rawSlice);
    } else if (method === 8) {
      data = zlib.inflateRawSync(rawSlice);
    } else {
      throw new Error(`Unsupported ZIP compression method ${method} for ${name}`);
    }
    entries.set(name, data);
  }
  return entries;
}

/** Parse ESRI DBF records using Shift_JIS (CP932) encoding for MLIT W09 attribute names. */
function parseDbfRecords(dbfBuf) {
  const numRecords = dbfBuf.readUInt32LE(4);
  const headerLen = dbfBuf.readUInt16LE(8);
  const recordLen = dbfBuf.readUInt16LE(10);
  const fields = [];
  let off = 32;
  while (dbfBuf[off] !== 0x0d && off < headerLen) {
    const rawName = dbfBuf.subarray(off, off + 11);
    const nul = rawName.indexOf(0);
    const name = rawName.subarray(0, nul < 0 ? 11 : nul).toString('ascii');
    const len = dbfBuf[off + 16];
    fields.push({ name, len });
    off += 32;
  }
  const sjis = new TextDecoder('shift_jis');
  const rows = [];
  for (let i = 0; i < numRecords; i++) {
    const start = headerLen + i * recordLen;
    let pos = start + 1;
    const row = {};
    for (const f of fields) {
      const slice = dbfBuf.subarray(pos, pos + f.len);
      pos += f.len;
      row[f.name] = sjis.decode(slice).replace(/\0/g, '').trim();
    }
    rows.push(row);
  }
  return rows;
}

/** Parse ESRI Shapefile Polygon (type 5) geometries indexed by 0-based record index. */
function parseShpPolygons(shpBuf) {
  const records = [];
  let off = 100;
  while (off + 8 <= shpBuf.length) {
    const contentLenWords = shpBuf.readUInt32BE(off + 4);
    const contentStart = off + 8;
    const contentBytes = contentLenWords * 2;
    const shapeType = shpBuf.readInt32LE(contentStart);
    const rings = [];
    if (shapeType === 5) {
      const numParts = shpBuf.readInt32LE(contentStart + 36);
      const numPoints = shpBuf.readInt32LE(contentStart + 40);
      const partsOff = contentStart + 44;
      const pointsOff = partsOff + numParts * 4;
      const partStarts = [];
      for (let p = 0; p < numParts; p++) partStarts.push(shpBuf.readInt32LE(partsOff + p * 4));
      for (let p = 0; p < numParts; p++) {
        const startIdx = partStarts[p];
        const endIdx = p + 1 < numParts ? partStarts[p + 1] : numPoints;
        const ring = [];
        for (let idx = startIdx; idx < endIdx; idx++) {
          const ptOff = pointsOff + idx * 16;
          const lon = shpBuf.readDoubleLE(ptOff);
          const lat = shpBuf.readDoubleLE(ptOff + 8);
          ring.push([lon, lat]);
        }
        if (ring.length >= 3) rings.push(ring);
      }
    }
    records.push(rings);
    off = contentStart + contentBytes;
  }
  return records;
}

async function fetchBufferWithCache(url, cacheDir, cacheName) {
  const cachePath = cacheDir ? path.join(cacheDir, cacheName) : null;
  if (cachePath && fs.existsSync(cachePath)) {
    return fs.readFileSync(cachePath);
  }
  const res = await fetch(url, {
    headers: { 'User-Agent': 'KUAS-Photography-Club-Minimap-Builder/1.0' },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (cachePath) {
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(cachePath, buf);
  }
  return buf;
}

async function loadPrefecturesGeoJson(cacheDir) {
  let lastErr = null;
  for (let i = 0; i < PREF_GEOJSON_SOURCES.length; i++) {
    const url = PREF_GEOJSON_SOURCES[i];
    try {
      const buf = await fetchBufferWithCache(url, cacheDir, `prefectures-src-${i}.geojson`);
      const fc = JSON.parse(buf.toString('utf8'));
      if (Array.isArray(fc.features) && fc.features.length >= 47) {
        console.log(`Loaded 47-prefecture GeoJSON from ${url} (${buf.length} bytes)`);
        return fc;
      }
    } catch (err) {
      lastErr = err;
      console.warn(`Warning: source ${url} failed (${err.message}); trying fallback...`);
    }
  }
  throw new Error(`Failed to fetch 47-prefecture GeoJSON from all sources: ${lastErr?.message}`);
}

function resolvePrefMeta(props) {
  if (!props) return null;
  const jaRaw = props.N03_001 ?? props.nam_ja ?? props.name_ja ?? props.pref_name;
  if (typeof jaRaw === 'string' && PREF_BY_JA.has(jaRaw.trim())) {
    return PREF_BY_JA.get(jaRaw.trim());
  }
  const idRaw = props.id ?? props.pref ?? props.code;
  if (idRaw !== undefined && idRaw !== null) {
    const code = String(idRaw).padStart(2, '0');
    if (PREF_BY_CODE.has(code)) return PREF_BY_CODE.get(code);
  }
  return null;
}

function extractPolygonsFromFeature(feature) {
  const geom = feature.geometry;
  if (!geom) return [];
  if (geom.type === 'Polygon') return [geom.coordinates];
  if (geom.type === 'MultiPolygon') return geom.coordinates;
  return [];
}

function buildPrefectures(fc) {
  /** @type {Map<string, Array<{ local: number[][], lonLat: number[][], area: number }>>} */
  const byCode = new Map(PREFECTURES.map(([code]) => [code, []]));

  for (const feat of fc.features) {
    const meta = resolvePrefMeta(feat.properties);
    if (!meta) continue;
    const polys = extractPolygonsFromFeature(feat);
    for (const poly of polys) {
      const outer = poly[0];
      if (!outer || outer.length < 3) continue;
      const local = outer.map(([lon, lat]) => toLocal(lat, lon));
      const area = Math.abs(signedAreaM2(local));
      byCode.get(meta.code).push({ local, lonLat: outer, area });
    }
  }

  const out = [];
  for (const [code, ja, en] of PREFECTURES) {
    const parts = byCode.get(code) ?? [];
    parts.sort((a, b) => b.area - a.area);
    if (parts.length === 0) {
      throw new Error(`Missing geometry for prefecture ${code} (${ja})`);
    }
    const rings = [];
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      const keep = i === 0 || part.area >= MIN_ISLET_AREA_M2 || isKeyIsland(part.lonLat);
      if (!keep) continue;
      // Preserve smaller named islands cleanly with a proportionally tighter tolerance.
      const tol = part.area < 40_000_000 ? Math.min(PREF_SIMPLIFY_TOL_M, 500) : PREF_SIMPLIFY_TOL_M;
      const simplified = simplifyClosedRing(part.local, tol);
      const encoded = encodeRing(simplified, SCALE_M);
      if (encoded.length >= 6) {
        rings.push(encoded);
      } else if (i === 0) {
        const fallback = encodeRing(part.local, SCALE_M);
        if (fallback.length >= 6) rings.push(fallback);
      }
    }
    if (rings.length === 0) {
      throw new Error(`Prefecture ${code} (${ja}) produced zero rings after simplification`);
    }
    out.push({ code, ja, en, rings });
  }
  return out;
}

async function buildMajorLakes(cacheDir) {
  const zipBuf = await fetchBufferWithCache(MLIT_W09_LAKES_URL, cacheDir, 'W09-05_GML.zip');
  const entries = readZipEntries(zipBuf);
  const dbf = entries.get('W09-05-g_Lake.dbf');
  const shp = entries.get('W09-05-g_Lake.shp');
  if (!dbf || !shp) throw new Error('W09-05_GML.zip missing W09-05-g_Lake.{dbf,shp}');

  const rows = parseDbfRecords(dbf);
  const shapes = parseShpPolygons(shp);
  if (rows.length !== shapes.length) {
    throw new Error(`W09 DBF/SHP record count mismatch: ${rows.length} vs ${shapes.length}`);
  }

  const lakeRings = [];
  const foundKeys = [];
  for (const target of TARGET_LAKES) {
    const idx = rows.findIndex((r) => (r.W09_001 ?? '').includes(target.match));
    if (idx < 0) {
      throw new Error(`MLIT W09 missing target lake: ${target.key} (${target.match})`);
    }
    const rawRings = shapes[idx];
    if (!rawRings || rawRings.length === 0) {
      throw new Error(`MLIT W09 lake ${target.key} has empty geometry`);
    }
    const projected = rawRings
      .map((ring) => {
        const local = ring.map(([lon, lat]) => toLocal(lat, lon));
        return { local, area: Math.abs(signedAreaM2(local)) };
      })
      .sort((a, b) => b.area - a.area);

    // Keep exterior ring plus sizable islands (>= 1 km²) so evenodd fill leaves lake islands dry.
    let added = 0;
    for (let i = 0; i < projected.length; i++) {
      if (i > 0 && projected[i].area < 1_000_000) continue;
      const simplified = simplifyClosedRing(projected[i].local, target.tolM);
      const encoded = encodeRing(simplified, SCALE_M);
      if (encoded.length >= 6) {
        lakeRings.push(encoded);
        added++;
      }
    }
    if (added === 0) {
      const fallback = encodeRing(projected[0].local, SCALE_M);
      if (fallback.length >= 6) {
        lakeRings.push(fallback);
        added++;
      }
    }
    if (added === 0) throw new Error(`Target lake ${target.key} produced zero rings`);
    foundKeys.push(target.key);
  }
  console.log(`Extracted ${foundKeys.length} major lakes (${lakeRings.length} rings) from MLIT W09: ${foundKeys.join(', ')}`);
  return lakeRings;
}

function computeAllBounds(prefectures) {
  let minX = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxZ = -Infinity;
  for (const pref of prefectures) {
    for (const r of pref.rings) {
      let x = 0;
      let z = 0;
      for (let i = 0; i < r.length; i += 2) {
        x += r[i];
        z += r[i + 1];
        const mx = x * SCALE_M;
        const mz = z * SCALE_M;
        if (mx < minX) minX = mx;
        if (mx > maxX) maxX = mx;
        if (mz < minZ) minZ = mz;
        if (mz > maxZ) maxZ = mz;
      }
    }
  }
  return [minX, minZ, maxX, maxZ];
}

function verifyNationwideLookups(prefectures) {
  const decoded = prefectures.map((p) => ({
    code: p.code,
    ja: p.ja,
    rings: p.rings.map((r) => decodeRing(r, SCALE_M)),
  }));
  const checks = [
    ['Tokyo Skytree', 35.710063, 139.8107, ['13']],
    ['Shibuya', 35.659482, 139.700559, ['13']],
    ['Yokohama', 35.454954, 139.631386, ['14']],
    ['Mt. Fuji / Lake Kawaguchi', 35.5225, 138.746, ['19']],
    ['Mt. Fuji summit', 35.360626, 138.727363, ['19', '22']],
    ['Nagoya Castle', 35.185587, 136.899092, ['23']],
    ['Kyoto Tower', 34.9875572, 135.7593223, ['26']],
    ['Osaka Castle', 34.687373, 135.525856, ['27']],
    ['Sapporo Odori', 43.061108, 141.35638, ['01']],
    ['Sendai City', 38.260132, 140.882438, ['04']],
    ['Miyajima', 34.295972, 132.319822, ['34']],
    ['Hiroshima Airport', 34.436111, 132.919444, ['34']],
    ['Fukuoka Tower', 33.593282, 130.351513, ['40']],
    ['Fukuoka Airport', 33.585942, 130.450686, ['40']],
    ['Naha Shuri Castle', 26.217014, 127.71952, ['47']],
  ];
  for (const [label, lat, lon, expectedCodes] of checks) {
    const [x, z] = toLocal(lat, lon);
    const hit = decoded.find((p) => p.rings.some((ring) => pointInRing(x, z, ring)));
    if (!hit || !expectedCodes.includes(hit.code)) {
      throw new Error(
        `Lookup verification failed for ${label} (${lat}, ${lon}): expected ${expectedCodes.join('/')}, got ${hit ? `${hit.code} (${hit.ja})` : 'none'}`,
      );
    }
  }
}

async function main() {
  const cacheIdx = process.argv.indexOf('--cache');
  const cacheDir = cacheIdx >= 0 && process.argv[cacheIdx + 1] ? path.resolve(process.argv[cacheIdx + 1]) : null;

  const fc = await loadPrefecturesGeoJson(cacheDir);
  const prefectures = buildPrefectures(fc);
  const lakes = await buildMajorLakes(cacheDir);

  verifyNationwideLookups(prefectures);

  const bounds = computeAllBounds(prefectures);
  const payload = {
    version: 2,
    scale: SCALE_M,
    bounds,
    prefectures,
    municipalities: [],
    water: {
      lakes,
      rivers: [],
    },
  };

  const jsonText = JSON.stringify(payload);
  fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
  fs.writeFileSync(OUT_FILE, jsonText, 'utf8');

  const rawBytes = Buffer.byteLength(jsonText, 'utf8');
  const gzBytes = zlib.gzipSync(Buffer.from(jsonText, 'utf8'), { level: 9 }).byteLength;
  const totalRings = prefectures.reduce((s, p) => s + p.rings.length, 0);
  const totalVerts = prefectures.reduce((s, p) => s + p.rings.reduce((rs, r) => rs + r.length / 2, 0), 0);
  console.log(
    `Wrote ${path.relative(ROOT, OUT_FILE)}: ${rawBytes} bytes raw (${(rawBytes / 1024).toFixed(1)} KB), ` +
      `${gzBytes} bytes gzip (${(gzBytes / 1024).toFixed(1)} KB) | ` +
      `${prefectures.length} prefectures (${totalRings} rings, ${totalVerts} verts), ` +
      `${lakes.length} lake rings | bounds=${JSON.stringify(bounds)}`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
