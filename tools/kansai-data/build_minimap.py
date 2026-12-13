"""Generate compact minimap outlines and water polygons in hero local metres.

Outputs ``public/kansai/minimap.json`` (<= 260 KB raw JSON) with two levels of
detail (coarse for region overview, fine for <= 40 km local zoom) for the
homepage 3D hero minimap and current-place lookup.

Data sources (all real survey / official geodata):
- Five prefecture outlines: ``public/kansai/prefectures.json`` (built from MLIT
  National Land Numerical Information N03-20260101 by ``build_boundaries.py``).
- Municipal & ward boundaries (215 municipalities across Shiga, Kyoto, Osaka,
  Hyogo and Nara): MLIT National Land Numerical Information N03-20260101
  ``https://nlftp.mlit.go.jp/ksj/gml/data/N03/N03-2026/N03-20260101_{25..29}_GML.zip``.
  Pass ``--archives <dir>`` to read locally cached zips; otherwise downloads
  automatically.
- Lake Biwa & Seta/Uji/upper Yodo rivers: ``public/kyoto/kansai/biwa-water.bin``
  (GSI vector tile shorelines + MLIT W09, built by ``tools/kyoto-data/build_biwa_water.py``).
- Osaka rivers (Yodo, Kanzaki, Okawa, Ajigawa, Kizu, Yamato, Muko):
  ``public/kyoto/kansai/osaka-water.bin``.
- Lake Yogo: ``src/scripts/hero/yogo-shoreline.ts`` (GSI z15 vector shoreline).
- Kyoto basin rivers (Kamo, Takano, Katsura, Hozu, Uji, Kizu):
  ``public/kyoto/lines.bin`` and ``public/kyoto/lines-*.bin`` (GSI vector tiles).

Projection: identical to ``toLocal`` in ``src/scripts/hero/geo.ts`` (local
metres tangent at Shijo-Karasuma, +x east, +z south). Requires ``shapely`` and
``numpy``.
"""
from __future__ import annotations

import argparse
import gzip
import io
import json
import re
import struct
import zipfile
from pathlib import Path
from urllib.request import urlopen

import numpy as np
from shapely import coverage_simplify, make_valid, transform, union_all
from shapely.geometry import MultiPolygon, Polygon, shape

ROOT = Path(__file__).resolve().parents[2]
PUBLIC_KANSAI = ROOT / "public/kansai"
PUBLIC_KYOTO = ROOT / "public/kyoto"
OUT_FILE = PUBLIC_KANSAI / "minimap.json"

N03_SOURCE = "https://nlftp.mlit.go.jp/ksj/gml/data/N03/N03-2026/"
PREF_CODES = ("25", "26", "27", "28", "29")

# Must match src/scripts/hero/geo.ts verbatim.
ORIGIN_LAT = 35.0036
ORIGIN_LON = 135.7595
M_PER_DEG_LON = 91284.17129262601
M_PER_DEG_LAT = 110940.6404266756

PREFECTURES: dict[str, tuple[str, str]] = {
    "25": ("滋賀県", "Shiga"),
    "26": ("京都府", "Kyoto"),
    "27": ("大阪府", "Osaka"),
    "28": ("兵庫県", "Hyogo"),
    "29": ("奈良県", "Nara"),
}

# Verified English names for all 215 municipalities in MLIT N03-20260101 (codes 25–29).
# Kyoto City wards omit the city prefix (e.g. "中京区" / "Nakagyo Ward") because the hero
# is Kyoto-centric; Osaka, Sakai and Kobe wards include the city to disambiguate shared
# ward names (Kita, Nishi, Minami, Chuo).
MUNICIPALITY_NAMES: dict[str, tuple[str, str]] = {
    # Shiga (25)
    "25201": ("大津市", "Otsu"),
    "25202": ("彦根市", "Hikone"),
    "25203": ("長浜市", "Nagahama"),
    "25204": ("近江八幡市", "Omihachiman"),
    "25206": ("草津市", "Kusatsu"),
    "25207": ("守山市", "Moriyama"),
    "25208": ("栗東市", "Ritto"),
    "25209": ("甲賀市", "Koka"),
    "25210": ("野洲市", "Yasu"),
    "25211": ("湖南市", "Konan"),
    "25212": ("高島市", "Takashima"),
    "25213": ("東近江市", "Higashiomi"),
    "25214": ("米原市", "Maibara"),
    "25383": ("日野町", "Hino"),
    "25384": ("竜王町", "Ryuo"),
    "25425": ("愛荘町", "Aisho"),
    "25441": ("豊郷町", "Toyosato"),
    "25442": ("甲良町", "Kora"),
    "25443": ("多賀町", "Taga"),
    # Kyoto (26)
    "26101": ("北区", "Kita Ward"),
    "26102": ("上京区", "Kamigyo Ward"),
    "26103": ("左京区", "Sakyo Ward"),
    "26104": ("中京区", "Nakagyo Ward"),
    "26105": ("東山区", "Higashiyama Ward"),
    "26106": ("下京区", "Shimogyo Ward"),
    "26107": ("南区", "Minami Ward"),
    "26108": ("右京区", "Ukyo Ward"),
    "26109": ("伏見区", "Fushimi Ward"),
    "26110": ("山科区", "Yamashina Ward"),
    "26111": ("西京区", "Nishikyo Ward"),
    "26201": ("福知山市", "Fukuchiyama"),
    "26202": ("舞鶴市", "Maizuru"),
    "26203": ("綾部市", "Ayabe"),
    "26204": ("宇治市", "Uji"),
    "26205": ("宮津市", "Miyazu"),
    "26206": ("亀岡市", "Kameoka"),
    "26207": ("城陽市", "Joyo"),
    "26208": ("向日市", "Muko"),
    "26209": ("長岡京市", "Nagaokakyo"),
    "26210": ("八幡市", "Yawata"),
    "26211": ("京田辺市", "Kyotanabe"),
    "26212": ("京丹後市", "Kyotango"),
    "26213": ("南丹市", "Nantan"),
    "26214": ("木津川市", "Kizugawa"),
    "26303": ("大山崎町", "Oyamazaki"),
    "26322": ("久御山町", "Kumiyama"),
    "26343": ("井手町", "Ide"),
    "26344": ("宇治田原町", "Ujitawara"),
    "26364": ("笠置町", "Kasagi"),
    "26365": ("和束町", "Wazuka"),
    "26366": ("精華町", "Seika"),
    "26367": ("南山城村", "Minamiyamashiro"),
    "26407": ("京丹波町", "Kyotamba"),
    "26463": ("伊根町", "Ine"),
    "26465": ("与謝野町", "Yosano"),
    # Osaka (27)
    "27102": ("大阪市都島区", "Miyakojima Ward, Osaka"),
    "27103": ("大阪市福島区", "Fukushima Ward, Osaka"),
    "27104": ("大阪市此花区", "Konohana Ward, Osaka"),
    "27106": ("大阪市西区", "Nishi Ward, Osaka"),
    "27107": ("大阪市港区", "Minato Ward, Osaka"),
    "27108": ("大阪市大正区", "Taisho Ward, Osaka"),
    "27109": ("大阪市天王寺区", "Tennoji Ward, Osaka"),
    "27111": ("大阪市浪速区", "Naniwa Ward, Osaka"),
    "27113": ("大阪市西淀川区", "Nishiyodogawa Ward, Osaka"),
    "27114": ("大阪市東淀川区", "Higashiyodogawa Ward, Osaka"),
    "27115": ("大阪市東成区", "Higashinari Ward, Osaka"),
    "27116": ("大阪市生野区", "Ikuno Ward, Osaka"),
    "27117": ("大阪市旭区", "Asahi Ward, Osaka"),
    "27118": ("大阪市城東区", "Joto Ward, Osaka"),
    "27119": ("大阪市阿倍野区", "Abeno Ward, Osaka"),
    "27120": ("大阪市住吉区", "Sumiyoshi Ward, Osaka"),
    "27121": ("大阪市東住吉区", "Higashisumiyoshi Ward, Osaka"),
    "27122": ("大阪市西成区", "Nishinari Ward, Osaka"),
    "27123": ("大阪市淀川区", "Yodogawa Ward, Osaka"),
    "27124": ("大阪市鶴見区", "Tsurumi Ward, Osaka"),
    "27125": ("大阪市住之江区", "Suminoe Ward, Osaka"),
    "27126": ("大阪市平野区", "Hirano Ward, Osaka"),
    "27127": ("大阪市北区", "Kita Ward, Osaka"),
    "27128": ("大阪市中央区", "Chuo Ward, Osaka"),
    "27141": ("堺市堺区", "Sakai Ward, Sakai"),
    "27142": ("堺市中区", "Naka Ward, Sakai"),
    "27143": ("堺市東区", "Higashi Ward, Sakai"),
    "27144": ("堺市西区", "Nishi Ward, Sakai"),
    "27145": ("堺市南区", "Minami Ward, Sakai"),
    "27146": ("堺市北区", "Kita Ward, Sakai"),
    "27147": ("堺市美原区", "Mihara Ward, Sakai"),
    "27202": ("岸和田市", "Kishiwada"),
    "27203": ("豊中市", "Toyonaka"),
    "27204": ("池田市", "Ikeda"),
    "27205": ("吹田市", "Suita"),
    "27206": ("泉大津市", "Izumiotsu"),
    "27207": ("高槻市", "Takatsuki"),
    "27208": ("貝塚市", "Kaizuka"),
    "27209": ("守口市", "Moriguchi"),
    "27210": ("枚方市", "Hirakata"),
    "27211": ("茨木市", "Ibaraki"),
    "27212": ("八尾市", "Yao"),
    "27213": ("泉佐野市", "Izumisano"),
    "27214": ("富田林市", "Tondabayashi"),
    "27215": ("寝屋川市", "Neyagawa"),
    "27216": ("河内長野市", "Kawachinagano"),
    "27217": ("松原市", "Matsubara"),
    "27218": ("大東市", "Daito"),
    "27219": ("和泉市", "Izumi"),
    "27220": ("箕面市", "Minoh"),
    "27221": ("柏原市", "Kashiwara"),
    "27222": ("羽曳野市", "Habikino"),
    "27223": ("門真市", "Kadoma"),
    "27224": ("摂津市", "Settsu"),
    "27225": ("高石市", "Takaishi"),
    "27226": ("藤井寺市", "Fujiidera"),
    "27227": ("東大阪市", "Higashiosaka"),
    "27228": ("泉南市", "Sennan"),
    "27229": ("四條畷市", "Shijonawate"),
    "27230": ("交野市", "Katano"),
    "27231": ("大阪狭山市", "Osakasayama"),
    "27232": ("阪南市", "Hannan"),
    "27301": ("島本町", "Shimamoto"),
    "27321": ("豊能町", "Toyono"),
    "27322": ("能勢町", "Nose"),
    "27341": ("忠岡町", "Tadaoka"),
    "27361": ("熊取町", "Kumatori"),
    "27362": ("田尻町", "Tajiri"),
    "27366": ("岬町", "Misaki"),
    "27381": ("太子町", "Taishi"),
    "27382": ("河南町", "Kanan"),
    "27383": ("千早赤阪村", "Chihayaakasaka"),
    # Hyogo (28)
    "28101": ("神戸市東灘区", "Higashinada Ward, Kobe"),
    "28102": ("神戸市灘区", "Nada Ward, Kobe"),
    "28105": ("神戸市兵庫区", "Hyogo Ward, Kobe"),
    "28106": ("神戸市長田区", "Nagata Ward, Kobe"),
    "28107": ("神戸市須磨区", "Suma Ward, Kobe"),
    "28108": ("神戸市垂水区", "Tarumi Ward, Kobe"),
    "28109": ("神戸市北区", "Kita Ward, Kobe"),
    "28110": ("神戸市中央区", "Chuo Ward, Kobe"),
    "28111": ("神戸市西区", "Nishi Ward, Kobe"),
    "28201": ("姫路市", "Himeji"),
    "28202": ("尼崎市", "Amagasaki"),
    "28203": ("明石市", "Akashi"),
    "28204": ("西宮市", "Nishinomiya"),
    "28205": ("洲本市", "Sumoto"),
    "28206": ("芦屋市", "Ashiya"),
    "28207": ("伊丹市", "Itami"),
    "28208": ("相生市", "Aioi"),
    "28209": ("豊岡市", "Toyooka"),
    "28210": ("加古川市", "Kakogawa"),
    "28212": ("赤穂市", "Ako"),
    "28213": ("西脇市", "Nishiwaki"),
    "28214": ("宝塚市", "Takarazuka"),
    "28215": ("三木市", "Miki"),
    "28216": ("高砂市", "Takasago"),
    "28217": ("川西市", "Kawanishi"),
    "28218": ("小野市", "Ono"),
    "28219": ("三田市", "Sanda"),
    "28220": ("加西市", "Kasai"),
    "28221": ("丹波篠山市", "Tamba-Sasayama"),
    "28222": ("養父市", "Yabu"),
    "28223": ("丹波市", "Tamba"),
    "28224": ("南あわじ市", "Minamiawaji"),
    "28225": ("朝来市", "Asago"),
    "28226": ("淡路市", "Awaji"),
    "28227": ("宍粟市", "Shiso"),
    "28228": ("加東市", "Kato"),
    "28229": ("たつの市", "Tatsuno"),
    "28301": ("猪名川町", "Inagawa"),
    "28365": ("多可町", "Taka"),
    "28381": ("稲美町", "Inami"),
    "28382": ("播磨町", "Harima"),
    "28442": ("市川町", "Ichikawa"),
    "28443": ("福崎町", "Fukusaki"),
    "28446": ("神河町", "Kamikawa"),
    "28464": ("太子町", "Taishi"),
    "28481": ("上郡町", "Kamigori"),
    "28501": ("佐用町", "Sayo"),
    "28585": ("香美町", "Kami"),
    "28586": ("新温泉町", "Shin'onsen"),
    # Nara (29)
    "29201": ("奈良市", "Nara"),
    "29202": ("大和高田市", "Yamatotakada"),
    "29203": ("大和郡山市", "Yamatokoriyama"),
    "29204": ("天理市", "Tenri"),
    "29205": ("橿原市", "Kashihara"),
    "29206": ("桜井市", "Sakurai"),
    "29207": ("五條市", "Gojo"),
    "29208": ("御所市", "Gose"),
    "29209": ("生駒市", "Ikoma"),
    "29210": ("香芝市", "Kashiba"),
    "29211": ("葛城市", "Katsuragi"),
    "29212": ("宇陀市", "Uda"),
    "29322": ("山添村", "Yamazoe"),
    "29342": ("平群町", "Heguri"),
    "29343": ("三郷町", "Sango"),
    "29344": ("斑鳩町", "Ikaruga"),
    "29345": ("安堵町", "Ando"),
    "29361": ("川西町", "Kawanishi"),
    "29362": ("三宅町", "Miyake"),
    "29363": ("田原本町", "Tawaramoto"),
    "29385": ("曽爾村", "Soni"),
    "29386": ("御杖村", "Mitsue"),
    "29401": ("高取町", "Takatori"),
    "29402": ("明日香村", "Asuka"),
    "29424": ("上牧町", "Kanmaki"),
    "29425": ("王寺町", "Oji"),
    "29426": ("広陵町", "Koryo"),
    "29427": ("河合町", "Kawai"),
    "29441": ("吉野町", "Yoshino"),
    "29442": ("大淀町", "Oyodo"),
    "29443": ("下市町", "Shimoichi"),
    "29444": ("黒滝村", "Kurotaki"),
    "29446": ("天川村", "Tenkawa"),
    "29447": ("野迫川村", "Nosegawa"),
    "29449": ("十津川村", "Totsukawa"),
    "29450": ("下北山村", "Shimokitayama"),
    "29451": ("上北山村", "Kamikitayama"),
    "29452": ("川上村", "Kawakami"),
    "29453": ("東吉野村", "Higashiyoshino"),
}


def lonlat_to_local(coords: np.ndarray) -> np.ndarray:
    lon = coords[:, 0]
    lat = coords[:, 1]
    return np.column_stack(((lon - ORIGIN_LON) * M_PER_DEG_LON, -(lat - ORIGIN_LAT) * M_PER_DEG_LAT))


def iter_polygons(geom):
    if geom is None or geom.is_empty:
        return
    if geom.geom_type == "Polygon":
        yield geom
    elif hasattr(geom, "geoms"):
        for part in geom.geoms:
            yield from iter_polygons(part)


def filter_parts(geom, min_area: float):
    kept = [p for p in iter_polygons(geom) if p.area >= min_area]
    if not kept:
        return Polygon()
    return kept[0] if len(kept) == 1 else MultiPolygon(kept)


SCALE_M = 50  # Metres per integer coordinate unit for coarse region overview.
FINE_SCALE_M = 25  # Metres per integer coordinate unit for fine local view (<= 40 km span).
COARSE_BOUNDARY_TOL_M = 700.0
FINE_BOUNDARY_TOL_M = 165.0
COARSE_RIVER_TOL_M = 95.0
FINE_RIVER_TOL_M = 60.0
COARSE_BIWA_TOL_M = 260.0
FINE_BIWA_TOL_M = 80.0
COARSE_YOGO_TOL_M = 140.0
FINE_YOGO_TOL_M = 50.0


def encode_ring(coords, scale: int = SCALE_M) -> list[int]:
    """Quantize a linear ring to ``scale``-metre units and delta-encode ``[x0, z0, dx1, dz1, ...]``."""
    pts = list(coords)
    if len(pts) >= 2 and pts[0] == pts[-1]:
        pts = pts[:-1]
    quant: list[tuple[int, int]] = []
    for x, z in pts:
        ix = int(round(x / scale))
        iz = int(round(z / scale))
        if quant and quant[-1] == (ix, iz):
            continue
        quant.append((ix, iz))
    if len(quant) >= 2 and quant[0] == quant[-1]:
        quant.pop()
    if len(quant) < 3:
        return []
    out: list[int] = [quant[0][0], quant[0][1]]
    px, pz = quant[0]
    for ix, iz in quant[1:]:
        out.append(ix - px)
        out.append(iz - pz)
        px, pz = ix, iz
    return out


def decode_ring(ring: list[int], scale: int = SCALE_M) -> list[tuple[float, float]]:
    pts: list[tuple[float, float]] = []
    x = 0
    z = 0
    for i in range(0, len(ring), 2):
        x += ring[i]
        z += ring[i + 1]
        pts.append((x * scale, z * scale))
    return pts


def geom_to_rings(geom, min_area: float, scale: int = SCALE_M, include_holes: bool = False, min_hole_area: float = 150_000.0) -> list[list[int]]:
    rings: list[list[int]] = []
    for p in sorted(iter_polygons(geom), key=lambda g: g.area, reverse=True):
        if p.area < min_area:
            continue
        r = encode_ring(p.exterior.coords, scale)
        if not r:
            continue
        rings.append(r)
        if include_holes:
            for hole in p.interiors:
                if Polygon(hole).area >= min_hole_area:
                    hr = encode_ring(hole.coords, scale)
                    if hr:
                        rings.append(hr)
    return rings


def rings_bbox(rings: list[list[int]], scale: int = SCALE_M) -> list[int]:
    xs: list[int] = []
    zs: list[int] = []
    for r in rings:
        x = 0
        z = 0
        for i in range(0, len(r), 2):
            x += r[i]
            z += r[i + 1]
            xs.append(x * scale)
            zs.append(z * scale)
    return [min(xs), min(zs), max(xs), max(zs)]


def load_n03_bytes(code: str, archives: Path | None) -> bytes:
    name = f"N03-20260101_{code}_GML.zip"
    if archives is not None:
        p = archives / name
        if p.exists():
            return p.read_bytes()
    with urlopen(N03_SOURCE + name, timeout=90) as resp:
        data = resp.read()
    if archives is not None:
        archives.mkdir(parents=True, exist_ok=True)
        (archives / name).write_bytes(data)
    return data


def build_boundaries(
    archives: Path | None,
) -> tuple[list[dict], list[dict], dict[str, list[list[int]]], dict[str, list[list[int]]]]:
    """Build coarse & fine prefecture and municipal outlines via topology-preserving simplification.

    Prefecture areas are cross-checked against ``public/kansai/prefectures.json`` (built from the
    same MLIT N03-20260101 dataset) so prefecture and municipal borders align pixel-for-pixel.
    """
    ref_fc = json.loads((PUBLIC_KANSAI / "prefectures.json").read_text(encoding="utf-8"))
    ref_areas: dict[str, float] = {}
    for feat in ref_fc["features"]:
        code = feat["properties"]["code"]
        ref_areas[code] = make_valid(transform(shape(feat["geometry"]), lonlat_to_local)).area

    grouped: dict[str, list] = {}
    for code in PREF_CODES:
        raw = load_n03_bytes(code, archives)
        with zipfile.ZipFile(io.BytesIO(raw)) as zf:
            (geojson_name,) = [n for n in zf.namelist() if n.lower().endswith(".geojson")]
            feats = json.loads(zf.read(geojson_name))["features"]
        for feat in feats:
            mcode = feat["properties"].get("N03_007")
            if not mcode:
                continue
            if mcode not in MUNICIPALITY_NAMES:
                raise KeyError(f"Missing English name mapping for N03_007={mcode}: {feat['properties']}")
            grouped.setdefault(mcode, []).append(make_valid(shape(feat["geometry"])))

    mcodes = sorted(grouped.keys())
    geoms = []
    for mcode in mcodes:
        merged = make_valid(union_all(grouped[mcode]))
        local = make_valid(transform(merged, lonlat_to_local))
        polys = sorted(iter_polygons(local), key=lambda p: p.area, reverse=True)
        kept = [p for i, p in enumerate(polys) if i == 0 or p.area >= 2_500_000.0]
        geoms.append(kept[0] if len(kept) == 1 else MultiPolygon(kept))

    # One shared coverage_simplify per LOD guarantees zero slivers or double lines between wards & prefectures.
    coarse_simplified = coverage_simplify(geoms, tolerance=COARSE_BOUNDARY_TOL_M)
    fine_simplified = coverage_simplify(geoms, tolerance=FINE_BOUNDARY_TOL_M)

    municipalities: list[dict] = []
    by_pref_coarse: dict[str, list] = {c: [] for c in PREF_CODES}
    for mcode, g in zip(mcodes, coarse_simplified):
        by_pref_coarse[mcode[:2]].append(g)
        ja, en = MUNICIPALITY_NAMES[mcode]
        rings = geom_to_rings(g, min_area=100_000.0, scale=SCALE_M)
        if not rings:
            rings = geom_to_rings(g, min_area=0.0, scale=SCALE_M)
        if not rings:
            continue
        municipalities.append({
            "code": mcode,
            "pref": mcode[:2],
            "ja": ja,
            "en": en,
            "rings": rings,
        })

    prefectures: list[dict] = []
    for code in PREF_CODES:
        pref_geom = make_valid(union_all(by_pref_coarse[code])).buffer(0)
        rel_err = abs(pref_geom.area - ref_areas[code]) / ref_areas[code]
        if rel_err > 0.03:
            raise AssertionError(f"Prefecture {code} coarse area drifted by {rel_err:.2%} vs prefectures.json")
        ja, en = PREFECTURES[code]
        rings = geom_to_rings(pref_geom, min_area=2_500_000.0, scale=SCALE_M)
        prefectures.append({
            "code": code,
            "ja": ja,
            "en": en,
            "rings": rings,
        })

    fine_municipalities: dict[str, list[list[int]]] = {}
    by_pref_fine: dict[str, list] = {c: [] for c in PREF_CODES}
    for mcode, g in zip(mcodes, fine_simplified):
        by_pref_fine[mcode[:2]].append(g)
        rings = geom_to_rings(g, min_area=100_000.0, scale=FINE_SCALE_M)
        if not rings:
            rings = geom_to_rings(g, min_area=0.0, scale=FINE_SCALE_M)
        if rings:
            fine_municipalities[mcode] = rings

    fine_prefectures: dict[str, list[list[int]]] = {}
    for code in PREF_CODES:
        pref_geom = make_valid(union_all(by_pref_fine[code])).buffer(0)
        rel_err = abs(pref_geom.area - ref_areas[code]) / ref_areas[code]
        if rel_err > 0.03:
            raise AssertionError(f"Prefecture {code} fine area drifted by {rel_err:.2%} vs prefectures.json")
        fine_prefectures[code] = geom_to_rings(pref_geom, min_area=2_500_000.0, scale=FINE_SCALE_M)

    return prefectures, municipalities, fine_prefectures, fine_municipalities


def read_water_triangles(bin_path: Path, part_index: int) -> list[Polygon]:
    raw = gzip.decompress(bin_path.read_bytes())
    n0, n1 = struct.unpack_from("<II", raw, 0)
    count = n0 if part_index == 0 else n1
    offset = 8 if part_index == 0 else 8 + n0 * 8
    pts = np.frombuffer(raw, dtype="<f4", count=count * 2, offset=offset).reshape(-1, 3, 2)
    polys = []
    for tri in pts:
        # Filter degenerate triangles
        ax, ay = float(tri[0, 0]), float(tri[0, 1])
        bx, by = float(tri[1, 0]), float(tri[1, 1])
        cx, cy = float(tri[2, 0]), float(tri[2, 1])
        if abs((bx - ax) * (cy - ay) - (by - ay) * (cx - ax)) < 1.0:
            continue
        polys.append(Polygon([(ax, ay), (bx, by), (cx, cy)]))
    return polys


def read_lines_water(bin_path: Path, box: list[float], q: float, min_area: float = 8000.0) -> list[Polygon]:
    if not bin_path.exists():
        return []
    data = gzip.decompress(bin_path.read_bytes())
    (count,) = struct.unpack_from("<I", data)
    kinds = np.frombuffer(data, "B", count, 4)
    sizes = np.frombuffer(data, "<u2", count, 4 + 2 * count)
    start = np.r_[0, np.cumsum(sizes)]
    packed = np.frombuffer(data, "B", offset=4 + 4 * count).reshape(4, -1).astype(np.uint16)
    xy = np.column_stack(
        [
            (packed[i] | (packed[i + 1] << 8)).view(np.int16).astype(np.int64).cumsum() * q + box[j]
            for j, i in enumerate((0, 2))
        ]
    )
    polys = []
    for i in np.where(kinds == 2)[0].tolist():
        end = i + 1
        while end < count and kinds[end] == 3:
            end += 1
        coords = [xy[start[j] : start[j + 1]] for j in range(i, end)]
        if len(coords[0]) < 3:
            continue
        p = Polygon(coords[0], [c for c in coords[1:] if len(c) >= 3])
        if not p.is_valid:
            p = make_valid(p)
        if p.area >= min_area:
            polys.append(p)
    return polys


def read_yogo_lake() -> Polygon:
    src = (ROOT / "src/scripts/hero/yogo-shoreline.ts").read_text(encoding="utf-8")
    m = re.search(r"LAKE_YOGO_OUTER:\s*readonly\s*number\[\]\s*=\s*\[(.*?)\];", src, re.S)
    if not m:
        return Polygon()
    nums = [float(v) for v in re.findall(r"-?\d+(?:\.\d+)?", m.group(1))]
    pts = [(nums[i], nums[i + 1]) for i in range(0, len(nums) - 1, 2)]
    return make_valid(Polygon(pts))


def build_water() -> tuple[dict, dict]:
    # 1. Lakes: Lake Biwa + Lake Yogo (keep Okishima island hole inside Biwa if sizable).
    biwa_tris = read_water_triangles(PUBLIC_KYOTO / "kansai/biwa-water.bin", 0)
    biwa_raw = make_valid(union_all(biwa_tris)).buffer(0)
    yogo_raw = read_yogo_lake()

    biwa_coarse = biwa_raw.simplify(COARSE_BIWA_TOL_M, preserve_topology=True)
    yogo_coarse = yogo_raw.simplify(COARSE_YOGO_TOL_M, preserve_topology=True)
    coarse_lake_rings = (
        geom_to_rings(biwa_coarse, min_area=2_000_000.0, scale=SCALE_M, include_holes=True, min_hole_area=800_000.0)
        + geom_to_rings(yogo_coarse, min_area=200_000.0, scale=SCALE_M)
    )

    biwa_fine = biwa_raw.simplify(FINE_BIWA_TOL_M, preserve_topology=True)
    yogo_fine = yogo_raw.simplify(FINE_YOGO_TOL_M, preserve_topology=True)
    fine_lake_rings = (
        geom_to_rings(biwa_fine, min_area=2_000_000.0, scale=FINE_SCALE_M, include_holes=True, min_hole_area=600_000.0)
        + geom_to_rings(yogo_fine, min_area=200_000.0, scale=FINE_SCALE_M)
    )

    # 2. Rivers: Seta/Uji/upper Yodo + major Osaka rivers + Kyoto basin rivers (Kamo/Katsura/Takano/Hozu/Uji/Kizu).
    river_parts: list[Polygon] = []
    seta_tris = read_water_triangles(PUBLIC_KYOTO / "kansai/biwa-water.bin", 1)
    if seta_tris:
        seta = make_valid(union_all(seta_tris)).buffer(0)
        river_parts.extend(p for p in iter_polygons(seta) if p.area >= 80_000.0)

    osaka_tris = read_water_triangles(PUBLIC_KYOTO / "kansai/osaka-water.bin", 1)
    if osaka_tris:
        # Erode hair-thin minor canals (< 44 m wide) so only major Osaka rivers (Yodo, Okawa,
        # Kanzaki, Ajigawa, Kizu, Yamato, Muko) remain cleanly legible with interior islands cut out.
        osaka = make_valid(union_all(osaka_tris)).buffer(0)
        osaka_major = osaka.buffer(-22.0).buffer(22.0)
        river_parts.extend(p for p in iter_polygons(osaka_major) if p.area >= 250_000.0)

    kyoto_water = read_lines_water(PUBLIC_KYOTO / "lines.bin", [-9000, -7000, 4600, 6200], 0.5, min_area=5_000.0)
    regions = json.loads((PUBLIC_KYOTO / "regions.json").read_text(encoding="utf-8"))["regions"]
    for reg in regions:
        if reg["id"] == "osaka":
            continue
        lines_meta = reg.get("lines")
        if not lines_meta:
            continue
        kyoto_water.extend(
            read_lines_water(PUBLIC_KYOTO / lines_meta["file"], lines_meta["box"], lines_meta["q"], min_area=12_000.0)
        )
    if kyoto_water:
        # Bridge narrow bridge-deck cuts (16 m) so Kamo, Takano & Katsura stay continuous,
        # then discard small ponds and short irrigation ditches.
        merged_kyoto = make_valid(union_all(kyoto_water)).buffer(16.0).buffer(-16.0)
        for p in iter_polygons(merged_kyoto):
            minx, minz, maxx, maxz = p.bounds
            span = max(maxx - minx, maxz - minz)
            if p.area >= 180_000.0 or (p.area >= 45_000.0 and span >= 1600.0):
                river_parts.append(p)

    # Keep interior holes (e.g. Nakanoshima & Osaka river islands) so evenodd fill leaves land islands dry.
    merged_rivers_raw = make_valid(union_all(river_parts)).buffer(0)
    coarse_rivers = merged_rivers_raw.simplify(COARSE_RIVER_TOL_M, preserve_topology=True)
    coarse_river_rings = geom_to_rings(
        coarse_rivers, min_area=45_000.0, scale=SCALE_M, include_holes=True, min_hole_area=120_000.0
    )

    fine_rivers = merged_rivers_raw.simplify(FINE_RIVER_TOL_M, preserve_topology=True)
    fine_river_rings = geom_to_rings(
        fine_rivers, min_area=45_000.0, scale=FINE_SCALE_M, include_holes=True, min_hole_area=100_000.0
    )

    return (
        {"lakes": coarse_lake_rings, "rivers": coarse_river_rings},
        {"lakes": fine_lake_rings, "rivers": fine_river_rings},
    )


def verify_sample_lookups(entries: list[tuple[str, list[list[int]]]], scale: int = SCALE_M) -> None:
    """Smoke-check simplified municipal polygons against known landmark coordinates."""
    from shapely.geometry import Point

    checks = [
        (34.9875572, 135.7593223, "26106"),  # Kyoto Tower -> Shimogyo Ward
        (35.0140076, 135.7485369, "26104"),  # Nijo Castle -> Nakagyo Ward
        (35.0099245, 135.7184382, "26108"),  # KUAS Uzumasa -> Ukyo Ward
        (34.9950586, 135.7838348, "26105"),  # Kiyomizu-dera -> Higashiyama Ward
        (34.687373, 135.525856, "27128"),    # Osaka Castle -> Chuo Ward, Osaka
        (34.6851, 135.8431, "29201"),        # Nara Park -> Nara
        (35.0169, 135.8713, "25201"),        # Otsu Port -> Otsu
    ]
    polys = [
        (code, [Polygon(decode_ring(r, scale)) for r in rings])
        for code, rings in entries
    ]
    for lat, lon, expected in checks:
        x = (lon - ORIGIN_LON) * M_PER_DEG_LON
        z = -(lat - ORIGIN_LAT) * M_PER_DEG_LAT
        pt = Point(x, z)
        found = next((code for code, ps in polys if any(p.covers(pt) for p in ps)), None)
        if found != expected:
            raise AssertionError(f"Lookup check failed (scale={scale}) for ({lat}, {lon}): expected {expected}, got {found}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--archives",
        type=Path,
        default=None,
        help="Optional directory to read/cache MLIT N03-20260101_*_GML.zip archives.",
    )
    args = parser.parse_args()

    prefectures, municipalities, fine_prefectures, fine_municipalities = build_boundaries(args.archives)
    water, fine_water = build_water()
    verify_sample_lookups([(m["code"], m["rings"]) for m in municipalities], scale=SCALE_M)
    verify_sample_lookups(list(fine_municipalities.items()), scale=FINE_SCALE_M)

    all_boxes = [rings_bbox(p["rings"], scale=SCALE_M) for p in prefectures]
    bounds = [
        min(b[0] for b in all_boxes),
        min(b[1] for b in all_boxes),
        max(b[2] for b in all_boxes),
        max(b[3] for b in all_boxes),
    ]

    payload = {
        "version": 2,
        "scale": SCALE_M,
        "bounds": bounds,
        "prefectures": prefectures,
        "municipalities": municipalities,
        "water": water,
        "fine": {
            "scale": FINE_SCALE_M,
            "prefectures": fine_prefectures,
            "municipalities": fine_municipalities,
            "water": fine_water,
        },
    }

    text = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
    OUT_FILE.parent.mkdir(parents=True, exist_ok=True)
    OUT_FILE.write_text(text, encoding="utf-8")

    raw_bytes = len(text.encode("utf-8"))
    gz_bytes = len(gzip.compress(text.encode("utf-8"), compresslevel=9))
    fine_bytes = len(json.dumps(payload["fine"], ensure_ascii=False, separators=(",", ":")).encode("utf-8"))
    print(
        f"Wrote {OUT_FILE.relative_to(ROOT)}: {raw_bytes} bytes raw ({gz_bytes} bytes gzip, fine={fine_bytes} bytes) | "
        f"{len(prefectures)} prefectures, {len(municipalities)} municipalities, "
        f"coarse water ({len(water['lakes'])} lakes, {len(water['rivers'])} rivers), "
        f"fine water ({len(fine_water['lakes'])} lakes, {len(fine_water['rivers'])} rivers)"
    )


if __name__ == "__main__":
    main()
