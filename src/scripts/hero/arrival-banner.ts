import { findRegionAt, NAMED_PLACES, type MinimapData, type NamedPlace } from './place-name.ts';

export const ARRIVAL_BANNER_STORAGE_KEY = 'kuas-arrival-banner-v1';

export interface AreaCaption {
  readonly ja: string;
  readonly en: string;
}

export interface AreaSample {
  readonly key: string;
  readonly code: string;
  readonly kind: 'municipality' | 'prefecture' | 'spot';
  readonly primaryJa: string;
  readonly primaryEn: string;
  readonly secondaryJa: string;
  readonly secondaryEn: string;
  readonly captionJa: string;
  readonly captionEn: string;
}

/**
 * Curated KUAS Photography Club scenic captions keyed by JIS municipality/prefecture code.
 * Unlisted municipalities cleanly omit the subtitle line rather than showing generic filler.
 */
export const AREA_CAPTIONS: Readonly<Record<string, AreaCaption>> = {
  // Kyoto City — all 11 wards
  '26101': { ja: '金閣と北山の静かな尾根', en: 'Kinkaku-ji & the quiet Kitayama ridge' },
  '26102': { ja: '京都御苑と西陣の古い町家', en: 'Imperial Park & Nishijin townhouses' },
  '26103': { ja: '鴨川デルタから比叡の麓へ', en: 'Kamogawa Delta to the foot of Mt. Hiei' },
  '26104': { ja: '二条城と碁盤の目の町並み', en: 'Nijo Castle & Kyoto central grid' },
  '26105': { ja: '五重塔と石畳の坂道が連なる東山', en: 'Pagodas & hillside lanes of Higashiyama' },
  '26106': { ja: '京都駅と京都タワーが迎える玄関口', en: 'Kyoto Station & Kyoto Tower gateway' },
  '26107': { ja: '東寺の五重塔と南へ開ける盆地', en: 'To-ji Pagoda & the southern basin' },
  '26108': { ja: '太秦の学び舎と嵐山・嵯峨野の渓谷', en: 'Uzumasa campus, Arashiyama & Sagano' },
  '26109': { ja: '千本鳥居と水運が育んだ酒蔵の街', en: 'Fushimi Inari & historic canal breweries' },
  '26110': { ja: '疎水が巡る東の玄関・山科盆地', en: 'Lake Biwa Canal & Yamashina basin' },
  '26111': { ja: '桂川と西山・竹林が続く丘陵', en: 'Katsura River & Nishiyama bamboo hills' },

  // Kyoto Prefecture cities & coastal towns
  '26202': { ja: '赤れんがと深い入江の舞鶴湾', en: 'Red-brick docks & Maizuru Bay' },
  '26204': { ja: '宇治川と茶畑・鳳凰堂の古都', en: 'Uji River, tea hills & Byodoin' },
  '26205': { ja: '松並木が海を分ける天橋立の宮津', en: 'Amanohashidate sandbar & Miyazu Bay' },
  '26206': { ja: '朝霧に包まれる保津川と亀岡盆地', en: 'Hozu River & morning mist of Kameoka' },
  '26208': { ja: '竹林の道が続く西山の向日', en: 'Bamboo trails along western Muko' },
  '26209': { ja: '西山の麓に広がる長岡京', en: 'Foothills & temples of Nagaokakyo' },
  '26210': { ja: '三川合流と男山の麓・八幡', en: 'Three-river confluence & Mt. Otokoyama' },
  '26212': { ja: '日本海の断崖と砂浜が続く京丹後', en: 'Sea of Japan cliffs & Kyotango coast' },
  '26213': { ja: '茅葺きの里と由良川源流の南丹', en: 'Miyama thatch roofs & Nantan valleys' },
  '26463': { ja: '海に寄り添う舟屋群の伊根湾', en: 'Funaya boathouses along Ine Bay' },

  // Key Kansai municipalities
  '25201': { ja: '琵琶湖畔と比叡の東麓・大津', en: 'Lake Biwa shore & eastern Mt. Hiei' },
  '25202': { ja: '湖東の白亜の天守・彦根', en: 'Lake Biwa shore & Hikone Castle' },
  '25204': { ja: '水郷の堀割が巡る近江八幡', en: 'Historic canals of Omihachiman' },
  '25206': { ja: '東海道と中山道が交わる草津', en: 'Lakeside crossroads of Kusatsu' },
  '25207': { ja: '琵琶湖大橋と菜の花の湖岸・守山', en: 'Lake Biwa Bridge & Moriyama shore' },
  '27109': { ja: '通天閣と高層街が望む天王寺', en: 'Tennoji skyline & historic precincts' },
  '27127': { ja: '梅田の摩天楼と淀川の玄関口', en: 'Umeda skyscrapers & Yodo River' },
  '27128': { ja: '大阪城と水都の運河が巡る中央区', en: 'Osaka Castle & the city canals' },
  '28102': { ja: '摩耶山と六甲の稜線を仰ぐ灘', en: 'Mt. Maya & Rokko ridge above Nada' },
  '28110': { ja: '港町の灯りと異人館の神戸中央', en: 'Kobe harbor lights & Kitano slopes' },
  '28201': { ja: '白鷺城がそびえる播磨の姫路', en: 'White Heron Castle of Himeji' },
  '28207': { ja: '大阪国際空港と千里川の空・伊丹', en: 'Itami Airport & Senrigawa flight path' },
  '29201': { ja: '若草山と大仏殿の古都・奈良', en: 'Wakakusa Hill & ancient Nara' },
  '29209': { ja: '大阪と奈良を隔てる生駒の稜線', en: 'Ikoma ridge between Osaka and Nara' },

  // Major nationwide prefectures
  '01': { ja: '雄大な大地と北の水平線', en: 'Wide northern plains & horizons' },
  '04': { ja: '杜の都と松島の島影', en: 'City of Trees & Matsushima Bay' },
  '12': { ja: '東京湾東岸と房総の海岸線', en: 'Eastern Tokyo Bay & Boso coast' },
  '13': { ja: '湾岸と高層街が連なる首都・東京', en: 'Tokyo Bay & metropolitan skyline' },
  '14': { ja: '横浜港と相模湾を望む神奈川', en: 'Yokohama harbor & Sagami Bay' },
  '17': { ja: '兼六園と能登へ延びる石川', en: 'Kanazawa gardens & Noto Peninsula' },
  '19': { ja: '富士五湖と南アルプスの山梨', en: 'Fuji Five Lakes & Southern Alps' },
  '20': { ja: '北・中央アルプスを擁する信州', en: 'Alpine peaks of Nagano' },
  '22': { ja: '富士の稜線と駿河湾の静岡', en: 'Mt. Fuji ridge & Suruga Bay' },
  '23': { ja: '濃尾平野と伊勢湾を望む愛知', en: 'Nobi Plain & Ise Bay' },
  '25': { ja: '日本最大の湖・琵琶湖を抱く滋賀', en: 'Shiga & the shores of Lake Biwa' },
  '26': { ja: '山紫水明の古都と日本海を結ぶ京都', en: 'Ancient capital to the Sea of Japan' },
  '27': { ja: '水都と大阪湾に開ける大阪', en: 'City of canals & Osaka Bay' },
  '28': { ja: '六甲の海から日本海へ続く兵庫', en: 'Rokko coast to the Sea of Japan' },
  '29': { ja: '大和三山と古社寺の奈良', en: 'Yamato hills & ancient temples' },
  '30': { ja: '紀伊の深い山並みと黒潮の海', en: 'Kii mountains & Pacific coast' },
  '34': { ja: '瀬戸内の多島美と厳島の広島', en: 'Seto Inland Sea & Miyajima' },
  '40': { ja: '玄界灘と博多湾に開ける福岡', en: 'Hakata Bay & Genkai Sea' },
  '47': { ja: 'サンゴ礁と青い空が広がる沖縄', en: 'Coral reefs & subtropical skies' },
};

const EIGHT_DIRS: readonly (readonly [number, number])[] = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
  [0.70710678, 0.70710678],
  [-0.70710678, 0.70710678],
  [0.70710678, -0.70710678],
  [-0.70710678, -0.70710678],
];

export function loadArrivalBannerEnabled(): boolean {
  try {
    const raw = localStorage.getItem(ARRIVAL_BANNER_STORAGE_KEY);
    return raw !== '0' && raw !== 'off' && raw !== 'false';
  } catch {
    return true;
  }
}

export function saveArrivalBannerEnabled(enabled: boolean): void {
  try {
    if (enabled) localStorage.removeItem(ARRIVAL_BANNER_STORAGE_KEY);
    else localStorage.setItem(ARRIVAL_BANNER_STORAGE_KEY, '0');
  } catch {
    /* Storage is optional. */
  }
}

export interface AreaSampleOptions {
  readonly coastalRadiusM?: number;
  readonly bridgeRadiusM?: number;
  readonly spotFallbackRadiusM?: number;
  readonly places?: readonly NamedPlace[];
}

function lookupMunicipalitySample(x: number, z: number, data: MinimapData): AreaSample | null {
  const muniList = data.municipalities.length > 0 ? (data.fine?.municipalities ?? data.municipalities) : [];
  const muni = muniList.length > 0 ? findRegionAt(x, z, muniList) : null;
  if (!muni) return null;
  const pref = data.prefByCode.get(muni.pref) ?? null;
  const isKyotoWard = muni.code.startsWith('261');
  const secondaryJa = isKyotoWard ? '京都市' : pref ? pref.ja : '';
  const secondaryEn = isKyotoWard ? 'Kyoto City' : pref ? pref.en : '';
  const cap = AREA_CAPTIONS[muni.code];
  return {
    key: `muni:${muni.code}`,
    code: muni.code,
    kind: 'municipality',
    primaryJa: muni.ja,
    primaryEn: muni.en,
    secondaryJa,
    secondaryEn,
    captionJa: cap?.ja ?? '',
    captionEn: cap?.en ?? '',
  };
}

function lookupPrefectureSample(x: number, z: number, data: MinimapData): AreaSample | null {
  const prefList = data.prefectures.length > 0 ? (data.fine?.prefectures ?? data.prefectures) : [];
  const pref = prefList.length > 0 ? findRegionAt(x, z, prefList) : null;
  if (!pref) return null;
  const cap = AREA_CAPTIONS[pref.code];
  return {
    key: `pref:${pref.code}`,
    code: pref.code,
    kind: 'prefecture',
    primaryJa: pref.ja,
    primaryEn: pref.en,
    secondaryJa: '日本',
    secondaryEn: 'Japan',
    captionJa: cap?.ja ?? '',
    captionEn: cap?.en ?? '',
  };
}

function lookupRegionSample(x: number, z: number, data: MinimapData): AreaSample | null {
  return lookupMunicipalitySample(x, z, data) ?? lookupPrefectureSample(x, z, data);
}

/**
 * Resolve the municipality or prefecture at `(x, z)` with 8-direction coastal/river seam fallback
 * so flying over bridges, rivers, or narrow bayside strips stays continuous without flickering.
 */
export function sampleAreaWithCoastalFallback(
  x: number,
  z: number,
  data: MinimapData | null,
  opts?: AreaSampleOptions,
): AreaSample | null {
  if (!data) return null;

  // 1. Direct municipality hit (highest precision)
  const directMuni = lookupMunicipalitySample(x, z, data);
  if (directMuni) return directMuni;

  // 2. Narrow river/ward-seam 8-direction municipality probe BEFORE falling back to coarse prefecture
  const coastalR = opts?.coastalRadiusM ?? 16;
  if (coastalR > 0 && data.municipalities.length > 0) {
    for (let i = 0; i < EIGHT_DIRS.length; i++) {
      const [dx, dz] = EIGHT_DIRS[i];
      const hit = lookupMunicipalitySample(x + dx * coastalR, z + dz * coastalR, data);
      if (hit) return hit;
    }
  }

  // 3. Direct prefecture hit (nationwide regions outside fine Kansai municipality layer)
  const directPref = lookupPrefectureSample(x, z, data);
  if (directPref) return directPref;

  // 4. Coastal / shoreline 8-direction probe (16 m then 96 m bridge/pier span)
  if (coastalR > 0) {
    for (let i = 0; i < EIGHT_DIRS.length; i++) {
      const [dx, dz] = EIGHT_DIRS[i];
      const hit = lookupPrefectureSample(x + dx * coastalR, z + dz * coastalR, data);
      if (hit) return hit;
    }
  }

  const bridgeR = opts?.bridgeRadiusM ?? 96;
  if (bridgeR > coastalR) {
    for (let i = 0; i < EIGHT_DIRS.length; i++) {
      const [dx, dz] = EIGHT_DIRS[i];
      const hit = lookupRegionSample(x + dx * bridgeR, z + dz * bridgeR, data);
      if (hit) return hit;
    }
  }

  const spotR = opts?.spotFallbackRadiusM ?? 1500;
  if (spotR > 0) {
    const places = opts?.places ?? NAMED_PLACES;
    const spotRSq = spotR * spotR;
    let best: NamedPlace | null = null;
    let bestD2 = spotRSq;
    for (let i = 0; i < places.length; i++) {
      const p = places[i];
      const dx = p.x - x;
      const dz = p.z - z;
      const d2 = dx * dx + dz * dz;
      if (d2 <= bestD2) {
        if (!best || d2 < bestD2 - 1e-6 || (Math.abs(d2 - bestD2) <= 1e-6 && p.rank < best.rank)) {
          best = p;
          bestD2 = d2;
        }
      }
    }
    if (best && best.pref) {
      const pref = data.prefByCode.get(best.pref);
      if (pref) {
        const cap = AREA_CAPTIONS[pref.code];
        return {
          key: `pref:${pref.code}`,
          code: pref.code,
          kind: 'prefecture',
          primaryJa: pref.ja,
          primaryEn: pref.en,
          secondaryJa: '日本',
          secondaryEn: 'Japan',
          captionJa: cap?.ja ?? '',
          captionEn: cap?.en ?? '',
        };
      }
    }
  }

  return null;
}

export interface ArrivalTrackerOptions {
  readonly throttleMs?: number;
  readonly moveDwellMs?: number;
  readonly slowDwellMs?: number;
  readonly moveSpeedThresholdMps?: number;
  readonly reentryCooldownMs?: number;
  readonly reentryMinDistM?: number;
  readonly teleportDistM?: number;
  readonly sampleOpts?: AreaSampleOptions;
}

export interface ArrivalSampleInput {
  readonly x: number;
  readonly z: number;
  readonly nowMs: number;
  readonly data: MinimapData | null;
  readonly areaLoading?: boolean;
  readonly suppressed?: boolean;
}

export interface ArrivalTracker {
  sample(input: ArrivalSampleInput): AreaSample | null;
  reset(preserveHistory?: boolean): void;
  getCurrent(): AreaSample | null;
}

interface ExitRecord {
  x: number;
  z: number;
  maxExcursionSq: number;
}

const MAX_EXIT_RECORDS = 12;

export function createArrivalTracker(opts?: ArrivalTrackerOptions): ArrivalTracker {
  const throttleMs = opts?.throttleMs ?? 160;
  const moveDwellMs = opts?.moveDwellMs ?? 450;
  const slowDwellMs = opts?.slowDwellMs ?? 2100;
  const moveSpeedThresholdMps = opts?.moveSpeedThresholdMps ?? 4;
  const reentryCooldownMs = opts?.reentryCooldownMs ?? 14_000;
  const reentryMinDistM = opts?.reentryMinDistM ?? 85;
  const reentryMinDistSq = reentryMinDistM * reentryMinDistM;
  const teleportDistM = opts?.teleportDistM ?? 3500;
  const teleportDistSq = teleportDistM * teleportDistM;
  const sampleOpts = opts?.sampleOpts;

  let current: AreaSample | null = null;
  let pending: { sample: AreaSample; sinceMs: number; enterX: number; enterZ: number } | null = null;
  let lastSampleMs = -Infinity;
  let lastX = NaN;
  let lastZ = NaN;
  let reseedNext = true;

  const lastAnnouncedMs = new Map<string, number>();
  const exitRecords = new Map<string, ExitRecord>();

  const recordExit = (key: string, x: number, z: number) => {
    exitRecords.delete(key);
    exitRecords.set(key, { x, z, maxExcursionSq: 0 });
    if (exitRecords.size > MAX_EXIT_RECORDS) {
      const oldestKey = exitRecords.keys().next().value;
      if (oldestKey !== undefined) exitRecords.delete(oldestKey);
    }
  };

  const updateExcursions = (x: number, z: number, activeKey: string, hitKey?: string) => {
    for (const [k, rec] of exitRecords) {
      if (k === activeKey || k === hitKey) continue;
      const dx = x - rec.x;
      const dz = z - rec.z;
      const d2 = dx * dx + dz * dz;
      if (d2 > rec.maxExcursionSq) rec.maxExcursionSq = d2;
    }
  };

  const silentSeed = (sample: AreaSample, x: number, z: number, nowMs: number) => {
    current = sample;
    pending = null;
    reseedNext = false;
    lastX = x;
    lastZ = z;
    lastSampleMs = nowMs;
    lastAnnouncedMs.set(sample.key, nowMs);
    exitRecords.delete(sample.key);
  };

  return {
    sample(input: ArrivalSampleInput): AreaSample | null {
      const { x, z, nowMs, data, areaLoading = false, suppressed = false } = input;
      if (!Number.isFinite(x) || !Number.isFinite(z) || !Number.isFinite(nowMs)) return null;

      if (areaLoading) {
        pending = null;
        reseedNext = true;
        lastX = NaN;
        lastZ = NaN;
        return null;
      }
      if (suppressed) {
        pending = null;
        reseedNext = true;
        lastX = NaN;
        lastZ = NaN;
        return null;
      }

      if (Number.isFinite(lastSampleMs) && nowMs < lastSampleMs) {
        lastSampleMs = nowMs;
        pending = null;
        return null;
      }

      if (nowMs - lastSampleMs < throttleMs) return null;

      // Clear partial boundary dwell after a long background-tab / off-screen pause (> 4 s gap).
      if (Number.isFinite(lastSampleMs) && nowMs - lastSampleMs > 4000) {
        pending = null;
      }

      const dtSec = Number.isFinite(lastSampleMs) ? Math.max(0.001, (nowMs - lastSampleMs) / 1000) : 0;
      const hasPrevPos = Number.isFinite(lastX) && Number.isFinite(lastZ);
      const stepDx = hasPrevPos ? x - lastX : 0;
      const stepDz = hasPrevPos ? z - lastZ : 0;
      const stepDistSq = stepDx * stepDx + stepDz * stepDz;
      const speedMps = hasPrevPos && dtSec > 0 ? Math.sqrt(stepDistSq) / dtSec : 0;

      lastSampleMs = nowMs;
      lastX = x;
      lastZ = z;

      // Detect teleport BEFORE `if (!hit)` so jumping over water or before Japan JSON merges still re-seeds silently.
      if (hasPrevPos && stepDistSq > teleportDistSq) {
        reseedNext = true;
        pending = null;
      }

      const hit = sampleAreaWithCoastalFallback(x, z, data, sampleOpts);
      if (!hit) {
        // Stay calm over wide open ocean/lakes; clear any partial boundary dwell.
        pending = null;
        if (current) updateExcursions(x, z, current.key);
        return null;
      }

      // Silent initial seed, post-loading re-seed, or instant teleport re-seed.
      if (reseedNext || !current) {
        silentSeed(hit, x, z, nowMs);
        return null;
      }

      updateExcursions(x, z, current.key, hit.key);

      if (hit.key === current.key) {
        pending = null;
        return null;
      }

      if (!pending || pending.sample.key !== hit.key) {
        pending = { sample: hit, sinceMs: nowMs, enterX: x, enterZ: z };
        return null;
      }
      pending.sample = hit;

      const requiredDwellMs = speedMps >= moveSpeedThresholdMps ? moveDwellMs : slowDwellMs;
      if (nowMs - pending.sinceMs < requiredDwellMs) {
        return null;
      }

      const prevKey = current.key;
      const exitX = pending.enterX;
      const exitZ = pending.enterZ;
      current = hit;
      pending = null;
      recordExit(prevKey, exitX, exitZ);
      updateExcursions(x, z, hit.key, hit.key);

      const prevAnnounced = lastAnnouncedMs.get(hit.key);
      const exitRec = exitRecords.get(hit.key);
      exitRecords.delete(hit.key);

      if (prevAnnounced !== undefined) {
        const cooledDown = nowMs - prevAnnounced >= reentryCooldownMs;
        const traveledFarEnough = !exitRec || exitRec.maxExcursionSq >= reentryMinDistSq;
        if (!cooledDown || !traveledFarEnough) {
          return null;
        }
      }

      lastAnnouncedMs.set(hit.key, nowMs);
      return hit;
    },

    reset(preserveHistory = false) {
      current = null;
      pending = null;
      lastSampleMs = -Infinity;
      lastX = NaN;
      lastZ = NaN;
      reseedNext = true;
      if (!preserveHistory) {
        lastAnnouncedMs.clear();
        exitRecords.clear();
      }
    },

    getCurrent() {
      return current;
    },
  };
}
