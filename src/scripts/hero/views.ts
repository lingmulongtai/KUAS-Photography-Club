import { MAP_PLACES } from '../../data/kansai-outings.ts';
import { PLACES, toLocal } from './geo.ts';
import type { OrbitSite } from './landmark-orbit.ts';
import { KYOTO_TOWER_LOCATION, SPOTS, type SpotId } from '../../data/spots.ts';

const RAD = Math.PI / 180;

/** A place to look at Kyoto from. `ref` is where the ground height is taken; the eye floats `above` it. */
export interface ViewDef {
  ja: string;
  en: string;
  eye: { x: number; z: number };
  ref: { x: number; z: number };
  above: number;
  bearing: number;
  /** Centre a close landmark more tightly as the horizontal field narrows. */
  focusBearing?: number;
  /** Left and right scenic bearings, in degrees relative to the opening composition. */
  sweep?: readonly [number, number];
  /** Object-centred camera instead of turning at a fixed observation point. */
  orbit?: OrbitSite;
  pitch: number;
}

const ahead = (p: { x: number; z: number }, bearing: number, m: number) => ({
  x: p.x + Math.sin(bearing * RAD) * m,
  z: p.z - Math.cos(bearing * RAD) * m,
});

const KIYOMIZU = toLocal(34.9946668, 135.7849382); // 清水寺 本堂舞台
const DAIMONJI = toLocal(35.0230738, 135.804312); // 大文字山 火床
const INARI_EAST = toLocal(34.96358,135.79023); // Aerial view from the Yamashina side of Mt. Inari.
const TOWER = toLocal(KYOTO_TOWER_LOCATION.lat, KYOTO_TOWER_LOCATION.lon);
const SENKOJI = toLocal(35.0157751, 135.6655983); // OSM node/4323065493: 大悲閣千光寺
const ATAGO_RIDGE = toLocal(35.052699, 135.655073); // On the eastern flank, above the Katsura valley.
const KINKAKU = toLocal(35.0395092, 135.7284548); // OSM way/403406106: 舎利殿の建物
const KAMEOKA_RIDGE=toLocal(34.98660,135.55685); // Above the terrace slope, framing the campus beside the wooded ridge.
const CONFLUENCE=toLocal(34.873831,135.676099); // Look upstream over the three rivers towards Kyoto.
const HIKONE=toLocal(35.27645,136.25184); // 彦根城 天守 (public/kansai/landmarks/index.json hikone-keep)
const YOGO=toLocal(35.52405,136.19357); // 余呉湖（鏡湖・滋賀県長浜市）
const HIEI=toLocal(35.0616,135.8414); // 比叡山 山頂付近（京都・びわ湖を一望）
const TODAIJI=toLocal(34.6889931,135.83987322); // 東大寺 大仏殿 (public/kansai/landmarks/index.json todaiji)
const KASUGA=toLocal(34.6815749,135.8485364); // 春日大社 本殿 (public/kansai/landmarks/index.json kasuga-honden-1)
const HEIJO_PALACE=toLocal(34.69120,135.79425); // 平城宮跡（第一次大極殿・大極門・朱雀門・遣唐使船・東院庭園）
const KIX=toLocal(34.4347,135.2440); // 関西国際空港 第1ターミナル・滑走路
const ITAMI=toLocal(34.7868,135.4408); // 大阪国際空港（伊丹空港）ターミナル・32L/32R
const KOBE_AIRPORT=toLocal(34.6335,135.2242); // 神戸空港 ターミナル・滑走路
const ABENO_HARUKAS=toLocal(34.646181,135.513396); // あべのハルカス (300 m)
const UMEDA_SKY=toLocal(34.705244,135.490177); // 梅田スカイビル (173 m)
const TSUTENKAKU=toLocal(34.652540,135.506305); // 通天閣 (108 m)
const OSAKA_STATION=toLocal(34.70240,135.49595); // 大阪駅・梅田（大阪ステーションシティ・HEP FIVE・うめきた）
const USJ=toLocal(34.66580,135.43230); // ユニバーサル・スタジオ・ジャパン (USJ)

// Nationwide scenic landmarks across Japan (WGS84 surveyed coordinates projected to hero local metres).
const TOKYO_SKYTREE=toLocal(35.710063,139.810700); // 東京スカイツリー (634 m)
const TOKYO_TOWER=toLocal(35.658581,139.745433); // 東京タワー (333 m)
const TOKYO_STATION=toLocal(35.681236,139.767125); // 東京駅 丸の内駅舎
const SHINJUKU_TOCHO=toLocal(35.689500,139.691700); // 新宿・東京都庁第一本庁舎 (243 m)
const SHIBUYA=toLocal(35.659482,139.700559); // 渋谷・スクランブル交差点
const ASAKUSA=toLocal(35.713000,139.796600); // 浅草・浅草寺 雷門・五重塔
const RAINBOW_BRIDGE=toLocal(35.636564,139.763150); // お台場・レインボーブリッジ
const HANEDA=toLocal(35.549393,139.779839); // 羽田空港 (HND)
const NARITA=toLocal(35.771987,140.392850); // 成田国際空港 (NRT)
const YOKOHAMA=toLocal(35.454954,139.631386); // 横浜みなとみらい（ランドマークタワー）
const KAMAKURA_DAIBUTSU=toLocal(35.316700,139.535730); // 鎌倉大仏・高徳院
const ENOSHIMA=toLocal(35.299700,139.478500); // 江の島シーキャンドル（湘南・富士山望）
const NIKKO_TOSHOGU=toLocal(36.758060,139.598890); // 日光東照宮・陽明門
export const FUJI_SUMMIT = toLocal(35.360626, 138.727363);
const CHUREITO = toLocal(35.5013, 138.8014);
const CHUREITO_FUJI_VIEW = ahead(CHUREITO, 34, 28);

function bearingTo(from: ViewDef['eye'], to: ViewDef['eye']) {
  return (Math.atan2(to.x - from.x, from.z - to.z) / RAD + 360) % 360;
}

// Back away from the subject along the summit sightline so the two stay aligned.
function fujiView(lat: number, lon: number, distance: number, above: number, pitch: number, sweep: number) {
  const subject = toLocal(lat, lon);
  const eye = ahead(subject, bearingTo(subject, FUJI_SUMMIT) + 180, distance);
  return { eye, ref: eye, above, pitch, bearing: bearingTo(eye, FUJI_SUMMIT), sweep: [-sweep, sweep] as const };
}

const SHIRAKAWAGO=toLocal(36.257800,136.906200); // 白川郷・合掌造り集落
const KAMIKOCHI=toLocal(36.248500,137.637800); // 上高地・河童橋（穂高連峰望）
const TAKAYAMA=toLocal(36.142200,137.259700); // 飛騨高山・中橋と古い町並み
const MATSUMOTO_CASTLE=toLocal(36.238700,137.968900); // 松本城（烏城）
const KANAZAWA=toLocal(36.562100,136.662600); // 金沢・兼六園・石川門
const NAGOYA_CASTLE=toLocal(35.185587,136.899092); // 名古屋城 天守
const ISE_JINGU=toLocal(34.455000,136.725800); // 伊勢神宮・宇治橋大鳥居
const NACHI_FALLS=toLocal(33.675300,135.887600); // 那智の滝・青岸渡寺三重塔
const CENTRAIR=toLocal(34.858414,136.805408); // 中部国際空港セントレア (NGO)
const SAPPORO=toLocal(43.061108,141.356380); // 札幌・大通公園（さっぽろテレビ塔）
const OTARU_CANAL=toLocal(43.199400,141.001700); // 小樽運河
const BIEI_BLUE_POND=toLocal(43.493400,142.614000); // 美瑛・白金青い池
const NEW_CHITOSE=toLocal(42.775200,141.692283); // 新千歳空港 (CTS)
const HAKODATE=toLocal(41.759624,140.703687); // 函館山 展望台
const GORYOKAKU=toLocal(41.796800,140.756800); // 函館・五稜郭（星形要塞）
const SENDAI=toLocal(38.252800,140.856200); // 仙台城跡（青葉城・伊達政宗騎馬像）
const MATSUSHIMA=toLocal(38.368800,141.064100); // 松島・五大堂（日本三景）
const HIROSAKI_CASTLE=toLocal(40.607500,140.464000); // 弘前城・桜の堀（青森）
const GINZAN_ONSEN=toLocal(38.570100,140.530500); // 銀山温泉（山形）
const SENDAI_AIRPORT=toLocal(38.139722,140.916944); // 仙台空港 (SDJ)
const MIYAJIMA=toLocal(34.295972,132.319822); // 宮島・厳島神社
const HIROSHIMA_DOME=toLocal(34.395500,132.453600); // 広島・原爆ドーム
const KURASHIKI=toLocal(34.596300,133.771700); // 倉敷美観地区
const SETO_OHASHI=toLocal(34.391000,133.816500); // 瀬戸大橋（瀬戸内海）
const IZUMO_TAISHA=toLocal(35.401900,132.685500); // 出雲大社・神楽殿
const TSUNOSHIMA=toLocal(34.354700,130.892500); // 角島大橋（山口）
const MATSUYAMA=toLocal(33.852000,132.786400); // 道後温泉本館・松山（四国）
const HIROSHIMA_AIRPORT=toLocal(34.436111,132.919444); // 広島空港 (HIJ)
const FUKUOKA=toLocal(33.593282,130.351513); // 福岡タワー・博多湾 (234 m)
const FUKUOKA_AIRPORT=toLocal(33.585942,130.450686); // 福岡空港 (FUK)
const KUMAMOTO_CASTLE=toLocal(32.806190,130.705830); // 熊本城 天守閣
const TAKACHIHO_GORGE=toLocal(32.701100,131.300500); // 高千穂峡・真名井の滝（宮崎）
const SAKURAJIMA_VIEW=toLocal(31.591500,130.562500); // 鹿児島ウォーターフロント（桜島展望）
const SAKURAJIMA_SUMMIT=toLocal(31.585000,130.657000); // 桜島 御岳
const NAHA=toLocal(26.217014,127.719517); // 那覇・首里城
const CAPE_MANZAMO=toLocal(26.505000,127.849000); // 沖縄・万座毛
const NAHA_AIRPORT=toLocal(26.195814,127.645869); // 那覇空港 (OKA)

/** Kansai 5-prefecture bounding box in hero local metres: [minX, minZ, maxX, maxZ]. */
export const KANSAI_BOUNDS: readonly [number, number, number, number] = [-137600, -86200, 63600, 127000];

export const EXTRA_LANDMARKS = [
  { id: 'hikone', ja: '彦根城', en: 'Hikone Castle', lat: 35.27645, lon: 136.25184 },
  { id: 'yogo', ja: '余呉湖', en: 'Lake Yogo', lat: 35.52405, lon: 136.19357 },
  { id: 'hiei', ja: '比叡山', en: 'Mt. Hiei', lat: 35.0616, lon: 135.8414 },
  { id: 'todaiji', ja: '東大寺', en: 'Todai-ji', lat: 34.6889931, lon: 135.83987322 },
  { id: 'kasuga', ja: '春日大社', en: 'Kasuga Taisha', lat: 34.6815749, lon: 135.8485364 },
  { id: 'heijoPalace', ja: '平城宮跡', en: 'Heijo Palace Site', lat: 34.69120, lon: 135.79425 },
  { id: 'kix', ja: '関西国際空港', en: 'Kansai International Airport', lat: 34.4347, lon: 135.2440 },
  { id: 'itami', ja: '伊丹空港（大阪国際空港）', en: 'Itami Airport (Osaka Intl)', lat: 34.7868, lon: 135.4408 },
  { id: 'kobeAirport', ja: '神戸空港', en: 'Kobe Airport', lat: 34.6335, lon: 135.2242 },
  { id: 'osakaStation', ja: '大阪駅・梅田', en: 'Osaka Station · Umeda', lat: 34.70240, lon: 135.49595 },
  { id: 'usj', ja: 'ユニバーサル・スタジオ・ジャパン', en: 'Universal Studios Japan', lat: 34.66580, lon: 135.43230 },
  { id: 'abenoHarukas', ja: 'あべのハルカス', en: 'Abeno Harukas', lat: 34.646181, lon: 135.513396 },
  { id: 'umedaSky', ja: '梅田スカイビル', en: 'Umeda Sky Building', lat: 34.705244, lon: 135.490177 },
  { id: 'tsutenkaku', ja: '通天閣', en: 'Tsutenkaku', lat: 34.652540, lon: 135.506305 },
] as const;

export type NationwideRegionId = 'kanto' | 'chubu' | 'hokkaido' | 'tohoku' | 'chugoku' | 'kyushu';

/** Curated nationwide Japanese landmarks outside Kansai with region & prefecture metadata. */
export const NATIONWIDE_LANDMARKS = [
  // Kanto
  { id: 'tokyoSkytree', ja: '東京スカイツリー', en: 'Tokyo Skytree', lat: 35.710063, lon: 139.810700, region: 'kanto', pref: '13', nationwide: true },
  { id: 'tokyoTower', ja: '東京タワー', en: 'Tokyo Tower', lat: 35.658581, lon: 139.745433, region: 'kanto', pref: '13', nationwide: true },
  { id: 'tokyoStation', ja: '東京駅 丸の内駅舎', en: 'Tokyo Station · Marunouchi', lat: 35.681236, lon: 139.767125, region: 'kanto', pref: '13', nationwide: true },
  { id: 'shinjukuTocho', ja: '新宿・東京都庁', en: 'Shinjuku · Tokyo Metro Gov', lat: 35.689500, lon: 139.691700, region: 'kanto', pref: '13', nationwide: true },
  { id: 'shibuya', ja: '渋谷・スクランブル', en: 'Shibuya Scramble', lat: 35.659482, lon: 139.700559, region: 'kanto', pref: '13', nationwide: true },
  { id: 'asakusa', ja: '浅草・浅草寺 雷門', en: 'Asakusa · Senso-ji & Kaminarimon', lat: 35.713000, lon: 139.796600, region: 'kanto', pref: '13', nationwide: true },
  { id: 'rainbowBridge', ja: 'お台場・レインボーブリッジ', en: 'Odaiba · Rainbow Bridge', lat: 35.636564, lon: 139.763150, region: 'kanto', pref: '13', nationwide: true },
  { id: 'haneda', ja: '羽田空港', en: 'Haneda Airport', lat: 35.549393, lon: 139.779839, region: 'kanto', pref: '13', nationwide: true },
  { id: 'narita', ja: '成田国際空港', en: 'Narita International Airport', lat: 35.771987, lon: 140.392850, region: 'kanto', pref: '12', nationwide: true },
  { id: 'yokohama', ja: '横浜みなとみらい', en: 'Yokohama Minato Mirai', lat: 35.454954, lon: 139.631386, region: 'kanto', pref: '14', nationwide: true },
  { id: 'kamakuraDaibutsu', ja: '鎌倉大仏・高徳院', en: 'Kamakura · Great Buddha', lat: 35.316700, lon: 139.535730, region: 'kanto', pref: '14', nationwide: true },
  { id: 'enoshima', ja: '江の島シーキャンドル', en: 'Enoshima Sea Candle · Mt. Fuji', lat: 35.299700, lon: 139.478500, region: 'kanto', pref: '14', nationwide: true },
  { id: 'nikkoToshogu', ja: '日光東照宮・陽明門', en: 'Nikko Toshogu · Yomeimon Gate', lat: 36.758060, lon: 139.598890, region: 'kanto', pref: '09', nationwide: true },
  // Chubu
  // The 3D mountain label stays on the summit. The atlas uses the observation deck.
  { id: 'mtFuji', ja: '富士山・忠霊塔（新倉山）', en: 'Mt. Fuji · Chureito Pagoda', lat: 35.360626, lon: 138.727363, region: 'chubu', pref: '19', nationwide: true },
  { id: 'kawaguchikoLawson', ja: '河口湖駅前ローソン・富士山', en: 'Kawaguchiko Lawson · Mt. Fuji', lat: 35.4988, lon: 138.7689, region: 'chubu', pref: '19', nationwide: true },
  { id: 'fujiHoncho', ja: '富士本町通り・富士山ストリート', en: 'Fuji Honcho Street · Mt. Fuji', lat: 35.1615, lon: 138.6762, region: 'chubu', pref: '22', nationwide: true },
  { id: 'hakoneTorii', ja: '箱根神社・平和の鳥居（芦ノ湖）', en: 'Hakone Heiwa-no-Torii · Lake Ashi', lat: 35.2028, lon: 139.0222, region: 'chubu', pref: '14', nationwide: true },
  { id: 'fujiBenifuji', ja: '本栖湖・紅富士（逆さ富士）', en: 'Lake Motosu · Red Mt. Fuji', lat: 35.4755, lon: 138.5735, region: 'chubu', pref: '19', nationwide: true },
  { id: 'fujiShinkansen', ja: '富士山 × 東海道新幹線', en: 'Mt. Fuji · Tokaido Shinkansen', lat: 35.1456, lon: 138.7274, region: 'chubu', pref: '22', nationwide: true },
  { id: 'fujiUnkai', ja: '富士山・朝焼け雲海', en: 'Mt. Fuji · Sea of Clouds', lat: 35.3450, lon: 138.9550, region: 'chubu', pref: '22', nationwide: true },
  { id: 'shirakawago', ja: '白川郷・合掌造り集落', en: 'Shirakawa-go Gassho Village', lat: 36.257800, lon: 136.906200, region: 'chubu', pref: '21', nationwide: true },
  { id: 'kamikochi', ja: '上高地・河童橋', en: 'Kamikochi · Kappa Bridge', lat: 36.248500, lon: 137.637800, region: 'chubu', pref: '20', nationwide: true },
  { id: 'takayama', ja: '飛騨高山・中橋と古い町並み', en: 'Hida Takayama · Sanmachi & Nakabashi', lat: 36.142200, lon: 137.259700, region: 'chubu', pref: '21', nationwide: true },
  { id: 'matsumotoCastle', ja: '松本城', en: 'Matsumoto Castle', lat: 36.238700, lon: 137.968900, region: 'chubu', pref: '20', nationwide: true },
  { id: 'kanazawa', ja: '金沢・兼六園', en: 'Kanazawa · Kenrokuen', lat: 36.562100, lon: 136.662600, region: 'chubu', pref: '17', nationwide: true },
  { id: 'nagoyaCastle', ja: '名古屋城', en: 'Nagoya Castle', lat: 35.185587, lon: 136.899092, region: 'chubu', pref: '23', nationwide: true },
  { id: 'iseJingu', ja: '伊勢神宮・宇治橋', en: 'Ise Jingu · Uji Bridge', lat: 34.455000, lon: 136.725800, region: 'chubu', pref: '24', nationwide: true },
  { id: 'nachiFalls', ja: '那智の滝・青岸渡寺三重塔', en: 'Nachi Falls & Seiganto-ji Pagoda', lat: 33.675300, lon: 135.887600, region: 'chubu', pref: '30', nationwide: true },
  { id: 'centrair', ja: '中部国際空港セントレア', en: 'Chubu Centrair Intl Airport', lat: 34.858414, lon: 136.805408, region: 'chubu', pref: '23', nationwide: true },
  // Hokkaido
  { id: 'sapporo', ja: '札幌・大通公園', en: 'Sapporo · Odori Park', lat: 43.061108, lon: 141.356380, region: 'hokkaido', pref: '01', nationwide: true },
  { id: 'otaruCanal', ja: '小樽運河', en: 'Otaru Canal', lat: 43.199400, lon: 141.001700, region: 'hokkaido', pref: '01', nationwide: true },
  { id: 'bieiBluePond', ja: '美瑛・白金青い池', en: 'Shirogane Blue Pond · Biei', lat: 43.493400, lon: 142.614000, region: 'hokkaido', pref: '01', nationwide: true },
  { id: 'newChitose', ja: '新千歳空港', en: 'New Chitose Airport', lat: 42.775200, lon: 141.692283, region: 'hokkaido', pref: '01', nationwide: true },
  { id: 'hakodate', ja: '函館山', en: 'Mt. Hakodate', lat: 41.759624, lon: 140.703687, region: 'hokkaido', pref: '01', nationwide: true },
  { id: 'goryokaku', ja: '函館・五稜郭', en: 'Hakodate · Goryokaku Star Fort', lat: 41.796800, lon: 140.756800, region: 'hokkaido', pref: '01', nationwide: true },
  // Tohoku
  { id: 'sendai', ja: '仙台・青葉城跡（伊達政宗）', en: 'Sendai · Aoba Castle & Date Masamune', lat: 38.252800, lon: 140.856200, region: 'tohoku', pref: '04', nationwide: true },
  { id: 'matsushima', ja: '松島・五大堂', en: 'Matsushima · Godaido', lat: 38.368800, lon: 141.064100, region: 'tohoku', pref: '04', nationwide: true },
  { id: 'hirosakiCastle', ja: '弘前城・桜の堀', en: 'Hirosaki Castle · Sakura Moat', lat: 40.607500, lon: 140.464000, region: 'tohoku', pref: '02', nationwide: true },
  { id: 'ginzanOnsen', ja: '銀山温泉', en: 'Ginzan Onsen · Yamagata', lat: 38.570100, lon: 140.530500, region: 'tohoku', pref: '06', nationwide: true },
  { id: 'sendaiAirport', ja: '仙台空港', en: 'Sendai Airport', lat: 38.139722, lon: 140.916944, region: 'tohoku', pref: '04', nationwide: true },
  // Chugoku & Shikoku
  { id: 'miyajima', ja: '宮島・厳島神社', en: 'Miyajima · Itsukushima Shrine', lat: 34.295972, lon: 132.319822, region: 'chugoku', pref: '34', nationwide: true },
  { id: 'hiroshimaDome', ja: '広島・原爆ドーム', en: 'Hiroshima Peace Memorial Dome', lat: 34.395500, lon: 132.453600, region: 'chugoku', pref: '34', nationwide: true },
  { id: 'kurashiki', ja: '倉敷美観地区', en: 'Kurashiki Bikan Quarter', lat: 34.596300, lon: 133.771700, region: 'chugoku', pref: '33', nationwide: true },
  { id: 'setoOhashi', ja: '瀬戸大橋', en: 'Seto Ohashi Great Bridge', lat: 34.391000, lon: 133.816500, region: 'chugoku', pref: '33', nationwide: true },
  { id: 'izumoTaisha', ja: '出雲大社・神楽殿', en: 'Izumo Taisha · Kaguraden', lat: 35.401900, lon: 132.685500, region: 'chugoku', pref: '32', nationwide: true },
  { id: 'tsunoshima', ja: '角島大橋', en: 'Tsunoshima Bridge · Yamaguchi', lat: 34.354700, lon: 130.892500, region: 'chugoku', pref: '35', nationwide: true },
  { id: 'matsuyama', ja: '道後温泉本館・松山', en: 'Dogo Onsen · Matsuyama', lat: 33.852000, lon: 132.786400, region: 'chugoku', pref: '38', nationwide: true },
  { id: 'hiroshimaAirport', ja: '広島空港', en: 'Hiroshima Airport', lat: 34.436111, lon: 132.919444, region: 'chugoku', pref: '34', nationwide: true },
  // Kyushu / Okinawa
  { id: 'fukuoka', ja: '福岡タワー・博多湾', en: 'Fukuoka Tower · Hakata Bay', lat: 33.593282, lon: 130.351513, region: 'kyushu', pref: '40', nationwide: true },
  { id: 'fukuokaAirport', ja: '福岡空港', en: 'Fukuoka Airport', lat: 33.585942, lon: 130.450686, region: 'kyushu', pref: '40', nationwide: true },
  { id: 'kumamotoCastle', ja: '熊本城 天守閣', en: 'Kumamoto Castle', lat: 32.806190, lon: 130.705830, region: 'kyushu', pref: '43', nationwide: true },
  { id: 'takachihoGorge', ja: '高千穂峡・真名井の滝', en: 'Takachiho Gorge · Manai Falls', lat: 32.701100, lon: 131.300500, region: 'kyushu', pref: '45', nationwide: true },
  { id: 'sakurajima', ja: '鹿児島・桜島', en: 'Kagoshima · Sakurajima', lat: 31.585000, lon: 130.657000, region: 'kyushu', pref: '46', nationwide: true },
  { id: 'naha', ja: '那覇・首里城', en: 'Naha · Shuri Castle', lat: 26.217014, lon: 127.719517, region: 'kyushu', pref: '47', nationwide: true },
  { id: 'capeManzamo', ja: '沖縄・万座毛', en: 'Cape Manzamo · Okinawa', lat: 26.505000, lon: 127.849000, region: 'kyushu', pref: '47', nationwide: true },
  { id: 'nahaAirport', ja: '那覇空港', en: 'Naha Airport', lat: 26.195814, lon: 127.645869, region: 'kyushu', pref: '47', nationwide: true },
] as const;

/** Frame the named structure or area using the same centre as its map pin. */
function spotOrbit(id: SpotId, distance: number, above: number, bearing: number, targetHeight: number): ViewDef {
  const spot=SPOTS.find(s=>s.id===id)!;
  const center=toLocal(spot.lat,spot.lon);
  return {ja:spot.ja,en:spot.en,eye:ahead(center,bearing,distance),ref:center,above,
    bearing:(bearing+180)%360,pitch:-15,orbit:{center,targetHeight}};
}

// The same coordinate frame lets both the spot picker and free flight reach these places.
const represented = new Set(['kiyomizu','byodoin','philosopher','gyoen','arashiyama']);
export const REGIONAL_PLACES = MAP_PLACES.filter(p=>!represented.has(p.id));
type RegionalView = `region-${typeof MAP_PLACES[number]['id']}`;
const regionalViews=Object.fromEntries(REGIONAL_PLACES.map(p=>{
  const center=toLocal(p.lat,p.lon);
  const pitch='pitch' in p?p.pitch:-21;
  const targetHeight='targetHeight' in p?p.targetHeight:8;
  const distance=p.range*Math.cos(pitch*RAD);
  const eye=ahead(center,p.heading+180,distance);
  const view:ViewDef={ja:p.ja,en:p.en,ref:center,eye,bearing:p.heading,pitch,
    above:targetHeight-p.range*Math.sin(pitch*RAD),orbit:{center,targetHeight}};
  return ['region-'+p.id,view];
})) as Record<RegionalView,ViewDef>;

/** The viewpoints. Coordinates from OpenStreetMap; heights from the elevation data. */
export const VIEWS = {
  ...regionalViews,
  /** From just in front of the Shogunzuka stage, so the temple grounds stay out of frame. */
  shogunzuka: { ja: '将軍塚', en: 'Shogunzuka', eye: ahead(PLACES.shogunzuka, 265, 120), ref: PLACES.shogunzuka, above: 44, bearing: 265, sweep: [-18, 18], pitch: -5 },
  inariRidge: { ja:'稲荷山・京都一望', en:'Mt. Inari / Kyoto panorama', eye:INARI_EAST, ref:INARI_EAST, above:612, bearing:314.7, sweep: [-15, 17], pitch:-9.3 },
  /** The stage of Kiyomizu-dera, over the Otowa valley toward Kyoto Tower. */
  kiyomizu: { ja: '清水の舞台', en: 'Kiyomizu Stage', eye: ahead(KIYOMIZU, 130, 110), ref: KIYOMIZU, above: 48, bearing: 303, orbit: {center:KIYOMIZU,targetHeight:16}, pitch: -13 },
  /** Across the firebed towards the western skyline, with Kiyomizu on the left. */
  daimonji: { ja: '大文字山', en: 'Mt. Daimonji', eye: ahead(DAIMONJI, 80, 1704), ref: DAIMONJI, above: 834, bearing: 250.74, sweep: [-17, 12], pitch: -8.55 },
  daimonjiFirebed: spotOrbit('daimonji',430,150,270,0),
  /** An exterior composition: the whole tower against the northern city and mountains. */
  tower: { ja: '京都タワー', en: 'Kyoto Tower', eye: ahead(TOWER, 180, 260), ref: TOWER, above: 112, bearing: 350, orbit: {center:TOWER,targetHeight:70}, pitch: -9 },
  arashiyama: { ja: '嵐山・大悲閣', en: 'Arashiyama', eye: ahead(SENKOJI, 82, 20), ref: SENKOJI, above: 105, bearing: 100, sweep: [-8, 12], pitch: -7 },
  atago: { ja: '愛宕山', en: 'Mt. Atago', eye: ATAGO_RIDGE, ref: ATAGO_RIDGE, above: 542, bearing: 127.05, sweep: [-19, 19], pitch: -5.36 },
  atagoSummit: spotOrbit('atago',850,430,135,12),
  kinkaku: { ja: '金閣寺', en: 'Golden Pavilion', eye: ahead(KINKAKU, 220, 105), ref: KINKAKU, above: 27, bearing: 40, orbit: {center:KINKAKU,targetHeight:6}, pitch: -10 },
  station: spotOrbit('station',520,280,0,25),
  toji: spotOrbit('toji',300,180,180,22),
  yasaka: spotOrbit('yasaka',140,78,220,23),
  gion: spotOrbit('gion',260,150,210,6),
  kawaramachi: spotOrbit('kawaramachi',400,230,200,25),
  sanjo: spotOrbit('sanjo',180,120,180,8),
  gojo: spotOrbit('gojo',180,120,180,8),
  kamo: spotOrbit('kamo',380,230,180,4),
  nijo: spotOrbit('nijo',600,350,180,15),
  // OSM way/554905814: 紫宸殿; way/374564926: 龍安寺方丈.
  gosho: spotOrbit('gosho',450,270,180,8),
  heian: spotOrbit('heian',300,195,180,8),
  ryoanji: spotOrbit('ryoanji',110,65,180,7),
  togetsukyo: spotOrbit('arashiyama',330,160,180,8),
  kameoka:spotOrbit('kameoka',820,540,240,15),
  kameokaTerrace:{ja:'かめおか霧のテラス',en:'Kameoka Kiri Terrace',eye:KAMEOKA_RIDGE,ref:KAMEOKA_RIDGE,above:152,bearing:346.79, sweep: [-10, 12],pitch:-7.42},
  tennozan:{ja:'天王山',en:'Mt. Tennozan',eye:CONFLUENCE,ref:CONFLUENCE,above:894,bearing:22.14, sweep: [-16, 17],pitch:-8.34},
  sonobe:spotOrbit('sonobe',1100,650,180,8),
  yamashina:spotOrbit('yamashina',1000,650,180,8),
  fushimi:spotOrbit('fushimi',1100,650,180,8),
  inari:spotOrbit('inari',330,170,240,10),
  byodoin:spotOrbit('byodoin',200,95,95,7),
  philosopher:spotOrbit('philosopher',280,185,240,4),
  hikone:{ja:'彦根城',en:'Hikone Castle',eye:ahead(HIKONE,225,360),ref:HIKONE,above:125,bearing:45,pitch:-17,orbit:{center:HIKONE,targetHeight:22}},
  yogo:{ja:'余呉湖',en:'Lake Yogo',eye:ahead(YOGO,175,1550),ref:YOGO,above:380,bearing:355,pitch:-13,orbit:{center:YOGO,targetHeight:4}},
  hiei:{ja:'比叡山',en:'Mt. Hiei',eye:ahead(HIEI,110,900),ref:HIEI,above:320,bearing:290,pitch:-16,orbit:{center:HIEI,targetHeight:12}},
  todaiji:{ja:'東大寺',en:'Todai-ji',eye:ahead(TODAIJI,185,340),ref:TODAIJI,above:120,bearing:5,pitch:-16,orbit:{center:TODAIJI,targetHeight:28}},
  kasuga:{ja:'春日大社',en:'Kasuga Taisha',eye:ahead(KASUGA,240,260),ref:KASUGA,above:95,bearing:60,pitch:-17,orbit:{center:KASUGA,targetHeight:10}},
  heijoPalace:{ja:'平城宮跡',en:'Heijo Palace Site',eye:ahead(HEIJO_PALACE,152,620),ref:HEIJO_PALACE,above:165,bearing:332,pitch:-14,orbit:{center:HEIJO_PALACE,targetHeight:18}},
  kix:{ja:'関西国際空港',en:'Kansai International Airport',eye:ahead(KIX,145,2150),ref:KIX,above:480,bearing:325,pitch:-13,orbit:{center:KIX,targetHeight:24}},
  itami:{ja:'伊丹空港（大阪国際空港）',en:'Itami Airport',eye:ahead(ITAMI,140,1650),ref:ITAMI,above:340,bearing:320,pitch:-12,orbit:{center:ITAMI,targetHeight:18}},
  kobeAirport:{ja:'神戸空港',en:'Kobe Airport',eye:ahead(KOBE_AIRPORT,165,1650),ref:KOBE_AIRPORT,above:340,bearing:345,pitch:-12,orbit:{center:KOBE_AIRPORT,targetHeight:18}},
  osakaStation:{ja:'大阪駅・梅田',en:'Osaka Station · Umeda',eye:ahead(OSAKA_STATION,118,820),ref:OSAKA_STATION,above:290,bearing:298,pitch:-16,orbit:{center:OSAKA_STATION,targetHeight:62}},
  usj:{ja:'ユニバーサル・スタジオ・ジャパン',en:'Universal Studios Japan',eye:ahead(USJ,148,700),ref:USJ,above:245,bearing:328,pitch:-17,orbit:{center:USJ,targetHeight:24}},
  abenoHarukas:{ja:'あべのハルカス',en:'Abeno Harukas',eye:ahead(ABENO_HARUKAS,220,760),ref:ABENO_HARUKAS,above:250,bearing:40,pitch:-10,orbit:{center:ABENO_HARUKAS,targetHeight:150}},
  umedaSky:{ja:'梅田スカイビル',en:'Umeda Sky Building',eye:ahead(UMEDA_SKY,188,480),ref:UMEDA_SKY,above:185,bearing:8,pitch:-10,orbit:{center:UMEDA_SKY,targetHeight:95}},
  tsutenkaku:{ja:'通天閣',en:'Tsutenkaku',eye:ahead(TSUTENKAKU,200,320),ref:TSUTENKAKU,above:105,bearing:20,pitch:-11,orbit:{center:TSUTENKAKU,targetHeight:58}},
  // Nationwide Japan viewpoints (Kanto, Chubu, Hokkaido, Tohoku, Chugoku & Shikoku, Kyushu & Okinawa)
  tokyoSkytree:{ja:'東京スカイツリー',en:'Tokyo Skytree',eye:ahead(TOKYO_SKYTREE,222,1620),ref:TOKYO_SKYTREE,above:435,bearing:42,pitch:-9,orbit:{center:TOKYO_SKYTREE,targetHeight:300}},
  tokyoTower:{ja:'東京タワー',en:'Tokyo Tower',eye:ahead(TOKYO_TOWER,210,720),ref:TOKYO_TOWER,above:230,bearing:30,pitch:-10,orbit:{center:TOKYO_TOWER,targetHeight:150}},
  /** Iconic frontal-oblique Gyoko-dori approach framing Marunouchi's red-brick facade and twin octagonal domes. */
  tokyoStation:{ja:'東京駅 丸の内駅舎',en:'Tokyo Station · Marunouchi',eye:ahead(TOKYO_STATION,284,84),ref:TOKYO_STATION,above:25,bearing:104,pitch:-9,orbit:{center:TOKYO_STATION,targetHeight:18}},
  /** Open Shinjuku Central Park vantage looking ENE across Kenzo Tange's full 243 m twin towers into the Nishi-Shinjuku skyscraper canyon. */
  shinjukuTocho:{ja:'新宿・東京都庁',en:'Shinjuku · Tokyo Metro Gov',eye:ahead(SHINJUKU_TOCHO,244,520),ref:SHINJUKU_TOCHO,above:124,bearing:64,pitch:1.5,orbit:{center:SHINJUKU_TOCHO,targetHeight:132}},
  /** Close ESE perch directly over the crossing framing all 5 crosswalks, animated pedestrians, QFRONT video screen & SHIBUYA 109. */
  shibuya:{ja:'渋谷・スクランブル',en:'Shibuya Scramble',eye:ahead(SHIBUYA,94,132),ref:SHIBUYA,above:56,bearing:274,pitch:-22,orbit:{center:SHIBUYA,targetHeight:16}},
  /** Clear temple approach framing Kaminarimon, Five-Story Pagoda & Hondo with the full 634 m Tokyo Skytree spire on the right. */
  asakusa:{ja:'浅草・浅草寺 雷門',en:'Asakusa · Senso-ji & Kaminarimon',eye:ahead(ASAKUSA,264,148),ref:ASAKUSA,above:44,bearing:84,pitch:-7,orbit:{center:ASAKUSA,targetHeight:16}},
  /** Oblique Tokyo Bay approach across Rainbow Bridge framing Odaiba's Fuji TV Sphere behind the span. */
  rainbowBridge:{ja:'お台場・レインボーブリッジ',en:'Odaiba · Rainbow Bridge',eye:ahead(RAINBOW_BRIDGE,332,1420),ref:RAINBOW_BRIDGE,above:260,bearing:152,pitch:-8,orbit:{center:RAINBOW_BRIDGE,targetHeight:65}},
  haneda:{ja:'羽田空港',en:'Haneda Airport',eye:ahead(HANEDA,140,2200),ref:HANEDA,above:480,bearing:320,pitch:-12,orbit:{center:HANEDA,targetHeight:24}},
  narita:{ja:'成田国際空港',en:'Narita International Airport',eye:ahead(NARITA,150,2200),ref:NARITA,above:480,bearing:330,pitch:-12,orbit:{center:NARITA,targetHeight:24}},
  /** Harbor approach framing Yokohama Landmark Tower, rotating Cosmo Clock 21, InterContinental sail & Red Brick Warehouses. */
  yokohama:{ja:'横浜みなとみらい',en:'Yokohama Minato Mirai',eye:ahead(YOKOHAMA,106,1280),ref:YOKOHAMA,above:265,bearing:286,pitch:-9,orbit:{center:YOKOHAMA,targetHeight:95}},
  /** Intimate Kotoku-in courtyard vantage looking up at the verdigris-bronze Great Buddha framed by pines & sakura. */
  kamakuraDaibutsu:{ja:'鎌倉大仏・高徳院',en:'Kamakura · Great Buddha',eye:ahead(KAMAKURA_DAIBUTSU,196,40),ref:KAMAKURA_DAIBUTSU,above:14.5,bearing:16,pitch:-11,orbit:{center:KAMAKURA_DAIBUTSU,targetHeight:7}},
  /** Sunset Shonan approach framing Enoshima Sea Candle lighthouse in the foreground with Mt. Fuji rising across Sagami Bay. */
  enoshima:{ja:'江の島シーキャンドル',en:'Enoshima Sea Candle · Mt. Fuji',eye:ahead(ENOSHIMA,95.7,168),ref:ENOSHIMA,above:56,bearing:275.7,pitch:-6,orbit:{center:ENOSHIMA,targetHeight:28}},
  /** Pilgrimage stairway approach framing Yomeimon Gate, vermilion Kairo cloisters & Five-Story Pagoda amidst ancient cedars. */
  nikkoToshogu:{ja:'日光東照宮・陽明門',en:'Nikko Toshogu · Yomeimon Gate',eye:ahead(NIKKO_TOSHOGU,168,72),ref:NIKKO_TOSHOGU,above:24,bearing:348,pitch:-12,orbit:{center:NIKKO_TOSHOGU,targetHeight:11}},
  // Split the opening frame between the summit on the left and the pagoda on the right.
  mtFuji: {
    ja: '富士山・忠霊塔（新倉山）', en: 'Mt. Fuji · Chureito Pagoda',
    eye: CHUREITO_FUJI_VIEW, ref: CHUREITO_FUJI_VIEW, above: 7.5, pitch: 0.5, sweep: [-16, 16],
    bearing: bearingTo(CHUREITO_FUJI_VIEW, FUJI_SUMMIT) * 0.62 + bearingTo(CHUREITO_FUJI_VIEW, CHUREITO) * 0.38,
  },
  kawaguchikoLawson: { ja: '河口湖駅前ローソン・富士山', en: 'Kawaguchiko Lawson · Mt. Fuji', ...fujiView(35.4988, 138.7689, 36, 2.9, 5.5, 14) },
  fujiHoncho: { ja: '富士本町通り・富士山ストリート', en: 'Fuji Honcho Street · Mt. Fuji', ...fujiView(35.1615, 138.6762, 44, 4.2, 4.5, 10) },
  hakoneTorii: { ja: '箱根神社・平和の鳥居（芦ノ湖）', en: 'Hakone Heiwa-no-Torii · Lake Ashi', ...fujiView(35.2028, 139.0222, 40, 2.8, 0.2, 15) },
  fujiBenifuji: { ja: '本栖湖・紅富士（逆さ富士）', en: 'Lake Motosu · Red Mt. Fuji', ...fujiView(35.4755, 138.5735, 0, 14, 2.0, 18) },
  fujiShinkansen: { ja: '富士山 × 東海道新幹線', en: 'Mt. Fuji · Tokaido Shinkansen', ...fujiView(35.1456, 138.7274, 42, 3.8, 3.0, 15), bearing: 0 },
  fujiUnkai: { ja: '富士山・朝焼け雲海', en: 'Mt. Fuji · Sea of Clouds', ...fujiView(35.3450, 138.9550, 0, 1360, 0.4, 20) },
  shirakawago:{ja:'白川郷・合掌造り集落',en:'Shirakawa-go Gassho Village',eye:ahead(SHIRAKAWAGO,198,86),ref:SHIRAKAWAGO,above:26,bearing:18,pitch:-14,orbit:{center:SHIRAKAWAGO,targetHeight:6}},
  /** Iconic riverside alpine framing across emerald Azusa River & Kappa Bridge up toward the 3,190 m Hotaka Peaks. */
  kamikochi:{ja:'上高地・河童橋',en:'Kamikochi · Kappa Bridge',eye:ahead(KAMIKOCHI,192,32),ref:KAMIKOCHI,above:9,bearing:12,pitch:7,orbit:{center:KAMIKOCHI,targetHeight:16}},
  /** River-level Miyagawa vantage framing vermilion Nakabashi Bridge & dark-cedar Edo Sanmachi merchant rows. */
  takayama:{ja:'飛騨高山・中橋と古い町並み',en:'Hida Takayama · Sanmachi & Nakabashi',eye:ahead(TAKAYAMA,188,41),ref:TAKAYAMA,above:11.5,bearing:8,pitch:-9,orbit:{center:TAKAYAMA,targetHeight:5}},
  matsumotoCastle:{ja:'松本城',en:'Matsumoto Castle',eye:ahead(MATSUMOTO_CASTLE,198,92),ref:MATSUMOTO_CASTLE,above:24,bearing:18,pitch:-9,orbit:{center:MATSUMOTO_CASTLE,targetHeight:14}},
  kanazawa:{ja:'金沢・兼六園',en:'Kanazawa · Kenrokuen',eye:ahead(KANAZAWA,174,68),ref:KANAZAWA,above:20,bearing:354,pitch:-13,orbit:{center:KANAZAWA,targetHeight:6}},
  nagoyaCastle:{ja:'名古屋城',en:'Nagoya Castle',eye:ahead(NAGOYA_CASTLE,208,225),ref:NAGOYA_CASTLE,above:78,bearing:28,pitch:-15,orbit:{center:NAGOYA_CASTLE,targetHeight:24}},
  /** Sunrise approach framing Uji Bridge's pale hinoki Grand Torii and arched timber span into Naiku's cedar hills. */
  iseJingu:{ja:'伊勢神宮・宇治橋',en:'Ise Jingu · Uji Bridge',eye:ahead(ISE_JINGU,248,76),ref:ISE_JINGU,above:18,bearing:68,pitch:-10,orbit:{center:ISE_JINGU,targetHeight:6}},
  /** Iconic postcard framing with vermilion Seiganto-ji 3-Story Pagoda on the left and plunging 133 m Nachi Falls on the right. */
  nachiFalls:{ja:'那智の滝・青岸渡寺三重塔',en:'Nachi Falls & Seiganto-ji Pagoda',eye:ahead(NACHI_FALLS,205,168),ref:NACHI_FALLS,above:68,bearing:25,pitch:2.5,orbit:{center:NACHI_FALLS,targetHeight:66}},
  centrair:{ja:'中部国際空港セントレア',en:'Chubu Centrair Intl Airport',eye:ahead(CENTRAIR,145,2100),ref:CENTRAIR,above:450,bearing:325,pitch:-12,orbit:{center:CENTRAIR,targetHeight:22}},
  /** Straight down Sapporo's wide open Odori Park centerline (tilted 14.5° ENE) directly toward Sapporo TV Tower. */
  sapporo:{ja:'札幌・大通公園',en:'Sapporo · Odori Park',eye:ahead(SAPPORO,255.5,420),ref:SAPPORO,above:96,bearing:75.5,pitch:-8,orbit:{center:SAPPORO,targetHeight:56}},
  /** Classic Asakusabashi Bridge twilight view looking NNW down Otaru Canal's stone warehouses and Victorian gas lamps. */
  otaruCanal:{ja:'小樽運河',en:'Otaru Canal',eye:ahead(OTARU_CANAL,148,66),ref:OTARU_CANAL,above:18,bearing:328,pitch:-12,orbit:{center:OTARU_CANAL,targetHeight:5}},
  /** Lakeside boardwalk composition looking SE across Shirogane Blue Pond's turquoise water & pale birch snags toward Mt. Tokachi. */
  bieiBluePond:{ja:'美瑛・白金青い池',en:'Shirogane Blue Pond · Biei',eye:ahead(BIEI_BLUE_POND,318,46),ref:BIEI_BLUE_POND,above:11.5,bearing:138,pitch:-8,orbit:{center:BIEI_BLUE_POND,targetHeight:5}},
  newChitose:{ja:'新千歳空港',en:'New Chitose Airport',eye:ahead(NEW_CHITOSE,145,2200),ref:NEW_CHITOSE,above:460,bearing:325,pitch:-12,orbit:{center:NEW_CHITOSE,targetHeight:22}},
  /** Observatory panorama from Mt. Hakodate looking across Hakodate's hourglass isthmus toward Goryokaku Tower. */
  hakodate:{ja:'函館山',en:'Mt. Hakodate',eye:HAKODATE,ref:HAKODATE,above:85,bearing:47,sweep:[-18,18],pitch:-8},
  /** Tower-side elevated vantage showcasing Goryokaku's 5-pointed cherry-lined star fort, moat & Bugyosho hall. */
  goryokaku:{ja:'函館・五稜郭',en:'Hakodate · Goryokaku Star Fort',eye:ahead(GORYOKAKU,222,330),ref:GORYOKAKU,above:148,bearing:42,pitch:-23,orbit:{center:GORYOKAKU,targetHeight:10}},
  /** Heroic 3/4 side profile of Date Masamune & Aoba Castle ramparts overlooking Hirose River & Sendai's skyline. */
  sendai:{ja:'仙台・青葉城跡（伊達政宗）',en:'Sendai · Aoba Castle & Date Masamune',eye:ahead(SENDAI,218,56),ref:SENDAI,above:22,bearing:38,pitch:-8,orbit:{center:SENDAI,targetHeight:11}},
  /** Coastal promenade vantage looking SE across twin vermilion Sukashi-bashi bridges to Godaido Hall & Matsushima Bay. */
  matsushima:{ja:'松島・五大堂',en:'Matsushima · Godaido',eye:ahead(MATSUSHIMA,310,48),ref:MATSUSHIMA,above:14,bearing:130,pitch:-10,orbit:{center:MATSUSHIMA,targetHeight:6}},
  /** Classic cherry-blossom framing across vermilion Gejo-bashi bridge & sakura moat up to Hirosaki's 3-tier white keep. */
  hirosakiCastle:{ja:'弘前城・桜の堀',en:'Hirosaki Castle · Sakura Moat',eye:ahead(HIROSAKI_CASTLE,166,54),ref:HIROSAKI_CASTLE,above:15,bearing:346,pitch:-8,orbit:{center:HIROSAKI_CASTLE,targetHeight:10}},
  /** Iconic twilight bridge composition looking upstream ESE straight down Ginzan Onsen's glowing Taisho wooden ryokan canyon. */
  ginzanOnsen:{ja:'銀山温泉',en:'Ginzan Onsen · Yamagata',eye:ahead(GINZAN_ONSEN,288,52),ref:GINZAN_ONSEN,above:15,bearing:108,pitch:-11,orbit:{center:GINZAN_ONSEN,targetHeight:7}},
  sendaiAirport:{ja:'仙台空港',en:'Sendai Airport',eye:ahead(SENDAI_AIRPORT,155,1900),ref:SENDAI_AIRPORT,above:420,bearing:335,pitch:-12,orbit:{center:SENDAI_AIRPORT,targetHeight:20}},
  /** True sea-level vantage framing Itsukushima's 16.6 m Floating Torii dead-center over mirror water before the Shrine & Mt. Misen. */
  miyajima:{ja:'宮島・厳島神社',en:'Miyajima · Itsukushima Shrine',eye:ahead(MIYAJIMA,321,345),ref:ahead(MIYAJIMA,321,345),above:8.5,bearing:141,pitch:1.0,sweep:[-14,14]},
  hiroshimaDome:{ja:'広島・原爆ドーム',en:'Hiroshima Peace Memorial Dome',eye:ahead(HIROSHIMA_DOME,222,118),ref:HIROSHIMA_DOME,above:28,bearing:42,pitch:-10,orbit:{center:HIROSHIMA_DOME,targetHeight:11}},
  /** Riverside composition framing Naka-bashi stone arch bridge, white namako-kabe storehouses & weeping willows. */
  kurashiki:{ja:'倉敷美観地区',en:'Kurashiki Bikan Quarter',eye:ahead(KURASHIKI,166,50),ref:KURASHIKI,above:13.5,bearing:346,pitch:-11,orbit:{center:KURASHIKI,targetHeight:5}},
  /** Dramatic Washuzan overlook framing Seto Ohashi's twin 194 m suspension towers, double-deck truss & Seto Inland Sea sunset. */
  setoOhashi:{ja:'瀬戸大橋',en:'Seto Ohashi Great Bridge',eye:ahead(SETO_OHASHI,285,680),ref:SETO_OHASHI,above:165,bearing:105,pitch:-8,orbit:{center:SETO_OHASHI,targetHeight:82}},
  /** Grand approach showcasing Izumo Taisha Kaguraden's sweeping cypress-bark roof, crossed chigi & Great Shimenawa. */
  izumoTaisha:{ja:'出雲大社・神楽殿',en:'Izumo Taisha · Kaguraden',eye:ahead(IZUMO_TAISHA,196,64),ref:IZUMO_TAISHA,above:18,bearing:16,pitch:-10,orbit:{center:IZUMO_TAISHA,targetHeight:11}},
  /** Iconic Amagase headland overlook looking WNW straight down Tsunoshima Bridge across turquoise waters & Hatoshima Islet. */
  tsunoshima:{ja:'角島大橋',en:'Tsunoshima Bridge · Yamaguchi',eye:ahead(TSUNOSHIMA,122,385),ref:TSUNOSHIMA,above:50,bearing:302,pitch:-7,orbit:{center:TSUNOSHIMA,targetHeight:10}},
  matsuyama:{ja:'道後温泉本館・松山',en:'Dogo Onsen · Matsuyama',eye:ahead(MATSUYAMA,212,82),ref:MATSUYAMA,above:26,bearing:32,pitch:-12,orbit:{center:MATSUYAMA,targetHeight:11}},
  hiroshimaAirport:{ja:'広島空港',en:'Hiroshima Airport',eye:ahead(HIROSHIMA_AIRPORT,165,1950),ref:HIROSHIMA_AIRPORT,above:420,bearing:345,pitch:-12,orbit:{center:HIROSHIMA_AIRPORT,targetHeight:20}},
  fukuoka:{ja:'福岡タワー・博多湾',en:'Fukuoka Tower · Hakata Bay',eye:ahead(FUKUOKA,310,920),ref:FUKUOKA,above:235,bearing:130,pitch:-11,orbit:{center:FUKUOKA,targetHeight:95}},
  fukuokaAirport:{ja:'福岡空港',en:'Fukuoka Airport',eye:ahead(FUKUOKA_AIRPORT,175,1950),ref:FUKUOKA_AIRPORT,above:430,bearing:355,pitch:-12,orbit:{center:FUKUOKA_AIRPORT,targetHeight:22}},
  /** Dramatic 3/4 fortress angle showcasing Kumamoto Castle's curved basalt musha-gaeshi ramparts & twin black-and-white keeps. */
  kumamotoCastle:{ja:'熊本城 天守閣',en:'Kumamoto Castle',eye:ahead(KUMAMOTO_CASTLE,206,128),ref:KUMAMOTO_CASTLE,above:46,bearing:26,pitch:-13,orbit:{center:KUMAMOTO_CASTLE,targetHeight:22}},
  /** Gorge-floor perspective inside the columnar-basalt canyon looking NE across rowboats to animated 17 m Manai Falls & arched bridge. */
  takachihoGorge:{ja:'高千穂峡・真名井の滝',en:'Takachiho Gorge · Manai Falls',eye:ahead(TAKACHIHO_GORGE,207,24),ref:TAKACHIHO_GORGE,above:11.0,bearing:31,pitch:-4.5,sweep:[-10,10]},
  sakurajima:{ja:'鹿児島・桜島',en:'Kagoshima · Sakurajima',eye:SAKURAJIMA_VIEW,ref:SAKURAJIMA_VIEW,above:52,bearing:bearingTo(SAKURAJIMA_VIEW,SAKURAJIMA_SUMMIT),sweep:[-22,22],pitch:-1.2},
  naha:{ja:'那覇・首里城',en:'Naha · Shuri Castle',eye:ahead(NAHA,248,118),ref:NAHA,above:40,bearing:68,pitch:-14,orbit:{center:NAHA,targetHeight:10}},
  /** Sea-level sunset promenade silhouette looking WNW through Cape Manzamo's elephant-trunk coral arch over the East China Sea. */
  capeManzamo:{ja:'沖縄・万座毛',en:'Cape Manzamo · Okinawa',eye:ahead(CAPE_MANZAMO,105,64),ref:CAPE_MANZAMO,above:14,bearing:285,pitch:-4,orbit:{center:CAPE_MANZAMO,targetHeight:10}},
  nahaAirport:{ja:'那覇空港',en:'Naha Airport',eye:ahead(NAHA_AIRPORT,240,2100),ref:NAHA_AIRPORT,above:440,bearing:60,pitch:-12,orbit:{center:NAHA_AIRPORT,targetHeight:22}},
} satisfies Record<string, ViewDef>;

export type HeroView = keyof typeof VIEWS;

/** Optional local minutes after midnight for the iconic light in each composition. */
export const VIEW_SUGGESTED_TIME_MIN: Partial<Record<HeroView, number>> = {
  fujiUnkai: 5 * 60 + 25,
  fujiBenifuji: 5 * 60 + 15,
  hakoneTorii: 7 * 60 + 30,
  shibuya: 20 * 60,
  tokyoTower: 19 * 60 + 30,
  tokyoStation: 18 * 60 + 30,
  shinjukuTocho: 15 * 60 + 30,
  yokohama: 19 * 60,
  rainbowBridge: 19 * 60 + 15,
  asakusa: 17 * 60 + 30,
  kamakuraDaibutsu: 16 * 60,
  enoshima: 17 * 60 + 45,
  nikkoToshogu: 15 * 60 + 30,
  shirakawago: 17 * 60 + 45,
  kamikochi: 8 * 60 + 30,
  takayama: 16 * 60 + 45,
  iseJingu: 6 * 60 + 45,
  nachiFalls: 8 * 60 + 30,
  hakodate: 20 * 60 + 30,
  sapporo: 19 * 60 + 30,
  otaruCanal: 17 * 60 + 45,
  bieiBluePond: 15 * 60 + 30,
  matsushima: 5 * 60 + 45,
  hirosakiCastle: 18 * 60 + 30,
  ginzanOnsen: 18 * 60 + 15,
  miyajima: 17 * 60 + 30,
  hiroshimaDome: 17 * 60 + 40,
  kurashiki: 18 * 60 + 15,
  setoOhashi: 17 * 60 + 50,
  izumoTaisha: 16 * 60 + 30,
  tsunoshima: 13 * 60 + 30,
  matsuyama: 19 * 60,
  kumamotoCastle: 19 * 60,
  takachihoGorge: 10 * 60 + 30,
  sakurajima: 17 * 60 + 15,
  capeManzamo: 18 * 60 + 10,
  'region-maya': 20 * 60,
};

export type HeroDestination = 'campus' | HeroView;

export interface NationwideRegionMeta {
  key: NationwideRegionId;
  ja: string;
  en: string;
}

/** Localized JA/EN metadata for the 6 nationwide regions outside Kansai. */
export const NATIONWIDE_REGIONS: Readonly<Record<NationwideRegionId, NationwideRegionMeta>> = {
  kanto: { key: 'kanto', ja: '関東', en: 'Kanto' },
  chubu: { key: 'chubu', ja: '中部', en: 'Chubu' },
  hokkaido: { key: 'hokkaido', ja: '北海道', en: 'Hokkaido' },
  tohoku: { key: 'tohoku', ja: '東北', en: 'Tohoku' },
  chugoku: { key: 'chugoku', ja: '中国・四国', en: 'Chugoku & Shikoku' },
  kyushu: { key: 'kyushu', ja: '九州・沖縄', en: 'Kyushu & Okinawa' },
};

const NATIONWIDE_AIRPORT_VIEW_KEYS = new Set<HeroView>([
  'haneda',
  'narita',
  'centrair',
  'newChitose',
  'sendaiAirport',
  'hiroshimaAirport',
  'fukuokaAirport',
  'nahaAirport',
]);

/** Structured nationwide viewpoint marker metadata shared by the grouped spot picker and Japan Atlas minimap. */
export interface NationwideViewMarker {
  key: HeroView;
  nameJa: string;
  nameEn: string;
  lat: number;
  lon: number;
  x: number;
  z: number;
  regionKey: NationwideRegionId;
  regionJa: string;
  regionEn: string;
  pref: string;
  isAirport: boolean;
}

/** Nationwide viewpoints with WGS84 + hero-local coordinates and localized region labels. */
export const NATIONWIDE_VIEW_MARKERS: readonly NationwideViewMarker[] = NATIONWIDE_LANDMARKS.map((m) => {
  const key = m.id as HeroView;
  const local = toLocal(m.lat, m.lon);
  const regionMeta = NATIONWIDE_REGIONS[m.region];
  return {
    key,
    nameJa: VIEWS[key].ja,
    nameEn: VIEWS[key].en,
    lat: m.lat,
    lon: m.lon,
    x: local.x,
    z: local.z,
    regionKey: m.region,
    regionJa: regionMeta.ja,
    regionEn: regionMeta.en,
    pref: m.pref,
    isAirport: NATIONWIDE_AIRPORT_VIEW_KEYS.has(key),
  };
});

const NATIONWIDE_MARKER_BY_KEY = new Map<HeroView, NationwideViewMarker>(
  NATIONWIDE_VIEW_MARKERS.map((m) => [m.key, m]),
);

export type NationwideSpotGroup = {
  id: NationwideRegionId;
  regionKey: NationwideRegionId;
  ja: string;
  en: string;
  views: readonly HeroView[];
  markers: readonly NationwideViewMarker[];
};

const makeNationwideGroup = (
  regionKey: NationwideRegionId,
  views: readonly HeroView[],
): NationwideSpotGroup => {
  const meta = NATIONWIDE_REGIONS[regionKey];
  return {
    id: regionKey,
    regionKey,
    ja: meta.ja,
    en: meta.en,
    views,
    markers: views.map((k) => NATIONWIDE_MARKER_BY_KEY.get(k)!),
  };
};

/** Grouped nationwide viewpoints outside Kansai for structured spot-picker `<optgroup>` & Japan Atlas rendering. */
export const NATIONWIDE_VIEW_GROUPS: readonly NationwideSpotGroup[] = [
  makeNationwideGroup('kanto', ['tokyoSkytree', 'tokyoTower', 'tokyoStation', 'shinjukuTocho', 'shibuya', 'asakusa', 'rainbowBridge', 'haneda', 'narita', 'yokohama', 'kamakuraDaibutsu', 'enoshima', 'nikkoToshogu']),
  makeNationwideGroup('chubu', [
    'mtFuji', 'kawaguchikoLawson', 'fujiHoncho', 'hakoneTorii', 'fujiBenifuji', 'fujiShinkansen', 'fujiUnkai',
    'shirakawago', 'kamikochi', 'takayama', 'matsumotoCastle', 'kanazawa', 'nagoyaCastle', 'iseJingu', 'nachiFalls', 'centrair',
  ]),
  makeNationwideGroup('hokkaido', ['sapporo', 'otaruCanal', 'bieiBluePond', 'newChitose', 'hakodate', 'goryokaku']),
  makeNationwideGroup('tohoku', ['sendai', 'matsushima', 'hirosakiCastle', 'ginzanOnsen', 'sendaiAirport']),
  makeNationwideGroup('chugoku', ['miyajima', 'hiroshimaDome', 'kurashiki', 'setoOhashi', 'izumoTaisha', 'tsunoshima', 'matsuyama', 'hiroshimaAirport']),
  makeNationwideGroup('kyushu', ['fukuoka', 'fukuokaAirport', 'kumamotoCastle', 'takachihoGorge', 'sakurajima', 'naha', 'capeManzamo', 'nahaAirport']),
] as const;

export interface SpotPickerOption {
  value: string;
  ja: string;
  en: string;
  search: string;
}

export interface SpotPickerGroup {
  id: string;
  ja: string;
  en: string;
  options: readonly SpotPickerOption[];
}

const EXTRA_LANDMARK_PREF: Record<(typeof EXTRA_LANDMARKS)[number]['id'], '25' | '27' | '28' | '29'> = {
  hikone: '25',
  yogo: '25',
  hiei: '25',
  todaiji: '29',
  kasuga: '29',
  heijoPalace: '29',
  kix: '27',
  itami: '27',
  osakaStation: '27',
  usj: '27',
  abenoHarukas: '27',
  umedaSky: '27',
  tsutenkaku: '27',
  kobeAirport: '28',
};

const KANSAI_PREF_GROUPS: readonly { id: string; pref: '26' | '25' | '27' | '29' | '28'; ja: string; en: string }[] = [
  { id: 'kyoto', pref: '26', ja: '京都', en: 'Kyoto' },
  { id: 'shiga', pref: '25', ja: '滋賀・びわ湖', en: 'Shiga · Lake Biwa' },
  { id: 'osaka', pref: '27', ja: '大阪', en: 'Osaka' },
  { id: 'nara', pref: '29', ja: '奈良', en: 'Nara' },
  { id: 'hyogo', pref: '28', ja: '兵庫・神戸', en: 'Hyogo · Kobe' },
];

const buildSpotSearchHint = (ja: string, en: string, groupJa: string, groupEn: string, extra = ''): string =>
  [ja, en, groupJa, groupEn, extra].filter(Boolean).join(' ');

const SPOT_SEARCH_ALIASES: Partial<Record<string, string>> = {
  kix: 'KIX 関空 Osaka',
  itami: 'ITM 伊丹 Osaka',
  kobeAirport: 'UKB 神戸空港 Kobe',
  haneda: 'HND 羽田 Tokyo 東京',
  narita: 'NRT 成田 Chiba Tokyo 東京',
  centrair: 'NGO セントレア 中部 Nagoya 名古屋',
  newChitose: 'CTS 新千歳 Sapporo 札幌',
  sendaiAirport: 'SDJ 仙台 Sendai',
  hiroshimaAirport: 'HIJ 広島 Hiroshima',
  fukuokaAirport: 'FUK 福岡 Fukuoka',
  nahaAirport: 'OKA 那覇 沖縄 Naha Okinawa',
  mtFuji: 'Fuji 富士 忠霊塔 新倉山浅間公園 五重塔 富士吉田 Chureito Arakurayama Fujiyoshida Yamanashi 山梨',
  kawaguchikoLawson: 'Lawson ローソン コンビニ 河口湖駅 Kawaguchiko Fuji 富士 山梨',
  fujiHoncho: '本町通り 富士市 富士駅 静岡 Honcho Street Fuji City Shizuoka',
  hakoneTorii: '富士山 鳥居 箱根 芦ノ湖 神奈川 Hakone Shrine Torii Ashinoko Fuji',
  fujiBenifuji: '本栖湖 紅富士 逆さ富士 千円札 1000円 Motosuko Benifuji reflection Fuji',
  fujiShinkansen: '新幹線 N700S 東海道 コスモス 静岡 Shinkansen bullet train cosmos Fuji',
  fujiUnkai: '雲海 朝焼け 御坂 甘利山 富士山 Unkai dawn sunrise Misaka Amari Fuji',
  shibuya: '渋谷駅 109 Scramble Hachiko ハチ公 渋谷 Tokyo 東京 Shibuya Station',
  tokyoStation: '東京駅 丸の内 赤レンガ 行幸通り Marunouchi Red Brick Tokyo Station',
  shinjukuTocho: '新宿 東京都庁 都庁 西新宿 超高層ビル 丹下健三 Shinjuku Tokyo Metropolitan Government Tocho Skyscrapers',
  asakusa: '浅草 浅草寺 雷門 仲見世 五重塔 Sensoji Kaminarimon Nakamise Tokyo 東京',
  yokohama: 'Cosmo Clock 21 赤レンガ インターコンチ みなとみらい Kanagawa 神奈川',
  kamakuraDaibutsu: '鎌倉 大仏 高徳院 湘南 神奈川 Kamakura Great Buddha Kotokuin Kanagawa',
  enoshima: '江の島 シーキャンドル 湘南 湘南の宝石 富士山 相模湾 藤沢 神奈川 Enoshima Sea Candle Shonan Fuji Kanagawa',
  nikkoToshogu: '日光 東照宮 陽明門 五重塔 栃木 世界遺産 Nikko Toshogu Yomeimon Tochigi UNESCO',
  rainbowBridge: 'Odaiba Fuji TV お台場 Tokyo 東京',
  shirakawago: '白川郷 合掌造り 荻町 岐阜 世界遺産 Shirakawa-go Gassho Gifu UNESCO',
  kamikochi: '上高地 河童橋 梓川 穂高連峰 北アルプス 長野 信州 Kamikochi Kappa Bridge Hotaka Alps Nagano',
  takayama: '飛騨高山 高山 古い町並み さんまち 中橋 宮川 岐阜 Hida Takayama Sanmachi Nakabashi Gifu',
  matsumotoCastle: '松本城 烏城 長野 信州 国宝 Matsumoto Crow Castle Nagano',
  kanazawa: '金沢 兼六園 琴柱灯籠 石川門 雪吊り 石川 Kenrokuen Kanazawa Ishikawa',
  iseJingu: '伊勢神宮 内宮 宇治橋 五十鈴川 鳥居 三重 Ise Jingu Naiku Uji Bridge Mie',
  nachiFalls: '那智の滝 熊野 那智大社 青岸渡寺 三重塔 和歌山 紀伊 世界遺産 Nachi Falls Kumano Seiganto-ji Wakayama UNESCO',
  otaruCanal: '小樽 運河 倉庫 ガス灯 北海道 Otaru Canal Warehouse Gas Lamp Hokkaido',
  bieiBluePond: '美瑛 青い池 白金青い池 北海道 旭川 Biei Shirogane Blue Pond Hokkaido',
  hakodate: 'Goryokaku 五稜郭 函館山 夜景 Hokkaido',
  goryokaku: '五稜郭 五稜郭タワー 函館 奉行所 桜 星形 Goryokaku Star Fort Hakodate Hokkaido',
  sendai: '仙台 青葉城 仙台城 伊達政宗 騎馬像 宮城 Aoba Castle Date Masamune Sendai Miyagi',
  matsushima: '松島 五大堂 透かし橋 日本三景 宮城 東北 Matsushima Godaido Nihon Sankei Miyagi Tohoku',
  hirosakiCastle: '弘前城 弘前公園 桜 花筏 下乗橋 青森 東北 Hirosaki Castle Sakura Moat Aomori Tohoku',
  ginzanOnsen: '銀山温泉 尾花沢 山形 大正ロマン 旅館 ガス灯 Ginzan Onsen Yamagata Tohoku',
  miyajima: 'Itsukushima 厳島 宮島 五重塔 日本三景 Hiroshima 広島',
  hiroshimaDome: '広島 原爆ドーム 平和記念公園 元安川 世界遺産 Hiroshima Atomic Bomb Dome Peace Park',
  kurashiki: '倉敷 美観地区 倉敷川 なまこ壁 白壁 岡山 Kurashiki Bikan Canal Okayama',
  setoOhashi: '瀬戸大橋 鷲羽山 児島 坂出 瀬戸内海 マリンライナー 岡山 香川 四国 Seto Ohashi Bridge Okayama Kagawa Shikoku',
  izumoTaisha: '出雲大社 神楽殿 しめ縄 大しめ縄 島根 縁結び Izumo Taisha Kaguraden Shimenawa Shimane',
  tsunoshima: '角島大橋 角島 下関 山口 エメラルド 海 絶景 Tsunoshima Bridge Yamaguchi',
  matsuyama: '松山 松山城 道後温泉 道後温泉本館 振鷺閣 愛媛 四国 Dogo Onsen Matsuyama Ehime Shikoku',
  kumamotoCastle: '熊本城 天守閣 武者返し 熊本 九州 Kumamoto Castle Kyushu',
  takachihoGorge: '高千穂峡 真名井の滝 柱状節理 宮崎 九州 絶景 Takachiho Gorge Manai Falls Miyazaki Kyushu',
  sakurajima: '鹿児島 桜島 錦江湾 火山 フェリー Kagoshima Sakurajima Volcano Kyushu',
  naha: 'Okinawa Shuri グスク 守礼門 沖縄 首里城',
  capeManzamo: '万座毛 象の鼻 恩納村 沖縄 珊瑚礁 夕日 Cape Manzamo Onna Okinawa Sunset',
};

/** Complete Kansai + Nationwide `<optgroup>` hierarchy ready for `#hero-spot` grouped & searchable dropdowns. */
export const HERO_SPOT_GROUPS: readonly SpotPickerGroup[] = [
  ...KANSAI_PREF_GROUPS.map((g): SpotPickerGroup => {
    const options: SpotPickerOption[] = [];
    if (g.pref === '26') {
      for (const spot of SPOTS) {
        options.push({
          value: spot.id,
          ja: spot.ja,
          en: spot.en,
          search: buildSpotSearchHint(spot.ja, spot.en, g.ja, g.en),
        });
      }
    }
    for (const p of REGIONAL_PLACES) {
      if (p.pref !== g.pref) continue;
      options.push({
        value: `region-${p.id}`,
        ja: p.ja,
        en: p.en,
        search: buildSpotSearchHint(p.ja, p.en, g.ja, g.en),
      });
    }
    for (const m of EXTRA_LANDMARKS) {
      if (EXTRA_LANDMARK_PREF[m.id] !== g.pref) continue;
      options.push({
        value: m.id,
        ja: m.ja,
        en: m.en,
        search: buildSpotSearchHint(m.ja, m.en, g.ja, g.en, SPOT_SEARCH_ALIASES[m.id] ?? ''),
      });
    }
    return { id: g.id, ja: g.ja, en: g.en, options };
  }),
  ...NATIONWIDE_VIEW_GROUPS.map((g): SpotPickerGroup => ({
    id: g.id,
    ja: g.ja,
    en: g.en,
    options: g.markers.map((m) => ({
      value: m.key,
      ja: m.nameJa,
      en: m.nameEn,
      search: buildSpotSearchHint(m.nameJa, m.nameEn, g.ja, g.en, SPOT_SEARCH_ALIASES[m.key] ?? ''),
    })),
  })),
];

/** Return true when `id` is a registered viewpoint outside the Kansai 5-prefecture box. */
export function isNationwideView(id: string): boolean {
  if (!Object.prototype.hasOwnProperty.call(VIEWS, id)) return false;
  const view: ViewDef = VIEWS[id as HeroView];
  const p = view.orbit?.center ?? view.ref;
  return (
    p.x < KANSAI_BOUNDS[0] ||
    p.x > KANSAI_BOUNDS[2] ||
    p.z < KANSAI_BOUNDS[1] ||
    p.z > KANSAI_BOUNDS[3]
  );
}
export const PANORAMA_VIEWS = ['shogunzuka','inariRidge','daimonji','arashiyama','atago','kameokaTerrace','tennozan'] as const satisfies readonly HeroView[];
export type PanoramaView = (typeof PANORAMA_VIEWS)[number];
const CLOUD_CLEARANCE=80;

/** Lower aerial views under a low deck. At Daimonji, keep the firebed in the same part of the frame. */
export function viewBelowClouds(id:HeroView, ground:number, cloudBase:number):ViewDef {
  const view=VIEWS[id];
  const above=cloudBase-CLOUD_CLEARANCE-ground;
  if(above>=view.above)return view;
  if(id==='atago'||id==='tennozan')return above>=CLOUD_CLEARANCE ? {...view,above} : view;
  if(id!=='daimonji')return view;
  const pinHeight=SPOTS.find(spot=>spot.id==='daimonji')!.above;
  if(above<=pinHeight)return view;
  const scale=(above-pinHeight)/(view.above-pinHeight);
  return {...view,above,eye:{
    x:view.ref.x+(view.eye.x-view.ref.x)*scale,
    z:view.ref.z+(view.eye.z-view.ref.z)*scale,
  }};
}

/** Select the actual opening eye before any view-centred geometry is prepared. */
export function openingPanorama(height:(x:number,z:number)=>number,cloudBase:number,previous:string|null,requested:string|null,random=Math.random):PanoramaView {
  const eligible=PANORAMA_VIEWS.filter(id=>{
    const v=VIEWS[id];
    const ground=height(v.ref.x,v.ref.z);
    return viewBelowClouds(id,ground,cloudBase).above<=cloudBase-CLOUD_CLEARANCE-ground;
  });
  // Previously shared Osaka panorama links now open the single Tennozan view.
  const linked=eligible.find(id=>id===(requested==='osakaSkyline'?'tennozan':requested));
  if(linked)return linked;
  const others=eligible.filter(id=>id!==(previous==='osakaSkyline'?'tennozan':previous));
  const choices=others.length?others:eligible;
  return choices[Math.floor(random()*choices.length)]??'shogunzuka';
}

/** Both inner controls of a cubic flight must clear the cloud deck too. */
export function flightLift(from:number,to:number,distance:number,cloudBase:number) {
  const lift=160+Math.min(distance*.06,420);
  if(Math.max(from,to)>=cloudBase)return lift;
  const ceiling=Math.max(from,to,cloudBase-CLOUD_CLEARANCE);
  return Math.min(lift,ceiling-(from*.7+to*.3),(ceiling-(from*.25+to*.75))/.7);
}

export function spotDestination(id: SpotId): HeroDestination {
  if (id==='kuas') return 'campus';
  if (id==='arashiyama') return 'togetsukyo';
  if (id==='atago') return 'atagoSummit';
  if (id==='daimonji') return 'daimonjiFirebed';
  return id;
}
