#!/usr/bin/env node
/**
 * Generate public/japan/skyline-cores.json containing:
 *  - ~55 surveyed Japanese metropolitan CBD height envelopes for deterministic
 *    GSI experimental_bvmap z16 building height inference.
 *  - ~185 real surveyed Japanese skyscrapers (outside Kansai core, where static
 *    PLATEAU/GSI models already render, and excluding bespoke landmarks rendered
 *    by nationwide-landmarks.ts so nothing ever double-renders).
 *
 * Run: node tools/japan-data/build_skyline_cores.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');
const OUT_PATH = path.join(REPO_ROOT, 'public/japan/skyline-cores.json');

// Matches src/scripts/hero/geo.ts (Shijo-Karasuma tangent plane) and Kansai static core bounds.
const ORIGIN_LAT = 35.0036;
const ORIGIN_LON = 135.7595;
const M_PER_DEG_LON = 91284.17129262601;
const M_PER_DEG_LAT = 110940.6404266756;
const KANSAI_BOX = [-137600, -86200, 63600, 127000];

// All 16 bespoke landmark footprints handled by nationwide-landmarks.ts (never emit generic boxes here).
const BESPOKE_LANDMARK_EXCLUSIONS = [
  { id: 'tokyo-skytree', lat: 35.710063, lon: 139.8107, radiusM: 130 },
  { id: 'tokyo-tower', lat: 35.658581, lon: 139.745433, radiusM: 90 },
  { id: 'rainbow-bridge', lat: 35.636564, lon: 139.763144, radiusM: 90 },
  { id: 'yokohama-landmark', lat: 35.454954, lon: 139.631386, radiusM: 90 },
  { id: 'nagoya-castle', lat: 35.185588, lon: 136.899064, radiusM: 70 },
  { id: 'sapporo-tv-tower', lat: 43.061096, lon: 141.356432, radiusM: 60 },
  { id: 'sendai-trust-tower', lat: 38.256556, lon: 140.876417, radiusM: 70 },
  { id: 'itsukushima-torii', lat: 34.297789, lon: 132.318075, radiusM: 40 },
  { id: 'fukuoka-tower', lat: 33.593282, lon: 130.35151, radiusM: 80 },
  { id: 'shuri-castle', lat: 26.217014, lon: 127.719517, radiusM: 65 },
  { id: 'shibuya-scramble', lat: 35.6595, lon: 139.7004, radiusM: 82 },
  { id: 'cosmo-clock-21', lat: 35.4553, lon: 139.6368, radiusM: 65 },
  { id: 'fuji-tv-odaiba', lat: 35.627, lon: 139.7745, radiusM: 90 },
  { id: 'goryokaku-tower', lat: 41.7946, lon: 140.7539, radiusM: 45 },
  { id: 'itsukushima-shrine', lat: 34.296, lon: 132.3198, radiusM: 55 },
  { id: 'chureito-pagoda', lat: 35.5013, lon: 138.8014, radiusM: 35 },
];

/** Compact tuple: [id, lat, lon, radiusM, coreH, midH] */
const RAW_CBDS = [
  // Greater Tokyo
  ['tokyo-shinjuku', 35.6896, 139.6917, 1900, 210, 52],
  ['tokyo-marunouchi', 35.6812, 139.7649, 1600, 195, 50],
  ['tokyo-otemachi', 35.687, 139.7662, 1350, 200, 50],
  ['tokyo-nihonbashi-yaesu', 35.6815, 139.7735, 1450, 185, 48],
  ['tokyo-toranomon-azabudai', 35.6645, 139.746, 1650, 225, 50],
  ['tokyo-roppongi', 35.6628, 139.7314, 1450, 195, 46],
  ['tokyo-akasaka-tameike', 35.6725, 139.7385, 1300, 175, 46],
  ['tokyo-shiodome-shimbashi', 35.6642, 139.7605, 1350, 190, 48],
  ['tokyo-ginza-kyobashi', 35.6718, 139.7668, 1200, 130, 45],
  ['tokyo-shibuya', 35.658, 139.7016, 1650, 190, 48],
  ['tokyo-shinagawa-konan', 35.6285, 139.7405, 1750, 165, 46],
  ['tokyo-osaki-gotanda', 35.62, 139.7285, 1350, 145, 44],
  ['tokyo-ikebukuro', 35.7295, 139.713, 1650, 185, 46],
  ['tokyo-toyosu-harumi', 35.654, 139.7845, 2100, 180, 45],
  ['tokyo-odaiba-ariake', 35.629, 139.7785, 2200, 125, 38],
  ['tokyo-kinshicho-oshiage', 35.7025, 139.8135, 1500, 125, 38],
  ['tokyo-ueno-akihabara', 35.7045, 139.774, 1500, 135, 42],
  ['tokyo-nakano', 35.7075, 139.6655, 1200, 120, 36],
  ['tokyo-tachikawa', 35.6983, 139.4137, 1300, 105, 34],

  // Kanagawa / Saitama / Chiba
  ['yokohama-minatomirai', 35.455, 139.632, 1950, 195, 46],
  ['yokohama-station', 35.4658, 139.6225, 1550, 155, 44],
  ['kawasaki-station', 35.5314, 139.6969, 1450, 145, 42],
  ['kawasaki-musashikosugi', 35.5764, 139.6596, 1250, 185, 44],
  ['saitama-shintoshin', 35.894, 139.6335, 1500, 155, 40],
  ['saitama-omiya', 35.9062, 139.624, 1400, 115, 36],
  ['chiba-makuhari', 35.6485, 140.0418, 1900, 160, 40],
  ['chiba-station', 35.6131, 140.1135, 1400, 120, 36],

  // Chubu / Hokuriku / Koshinetsu
  ['nagoya-meieki', 35.1709, 136.8815, 1850, 210, 48],
  ['nagoya-sakae', 35.1695, 136.9068, 1650, 165, 44],
  ['nagoya-kanayama', 35.143, 136.9009, 1200, 110, 36],
  ['shizuoka-station', 34.9717, 138.3891, 1350, 115, 34],
  ['hamamatsu-station', 34.7037, 137.7347, 1350, 150, 36],
  ['niigata-bandai', 37.9162, 139.0598, 1500, 120, 34],
  ['kanazawa-station', 36.5781, 136.648, 1400, 105, 32],
  ['nagano-station', 36.6431, 138.1886, 1250, 82, 28],

  // Hokkaido / Tohoku
  ['sapporo-station', 43.0686, 141.3508, 1650, 155, 42],
  ['sapporo-odori-susukino', 43.0585, 141.3536, 1600, 125, 40],
  ['hakodate-station', 41.7737, 140.7264, 1200, 75, 26],
  ['asahikawa-station', 43.7627, 142.3586, 1200, 78, 28],
  ['sendai-station', 38.2601, 140.8824, 1650, 155, 40],
  ['sendai-ichibancho', 38.2625, 140.871, 1400, 125, 38],

  // Chugoku / Shikoku
  ['okayama-station', 34.6664, 133.9185, 1500, 125, 36],
  ['hiroshima-station', 34.3977, 132.4754, 1550, 165, 40],
  ['hiroshima-kamiyacho', 34.3953, 132.4568, 1600, 150, 40],
  ['takamatsu-sunport', 34.351, 134.0468, 1400, 125, 34],
  ['matsuyama-okaido', 33.8392, 132.7657, 1400, 95, 32],

  // Kyushu / Okinawa
  ['fukuoka-hakata', 33.5902, 130.4207, 1600, 115, 42],
  ['fukuoka-tenjin', 33.5914, 130.3989, 1550, 115, 42],
  ['fukuoka-momochi', 33.593, 130.3515, 1550, 145, 38],
  ['fukuoka-island-city', 33.662, 130.415, 1200, 150, 38],
  ['kitakyushu-kokura', 33.8867, 130.8825, 1500, 135, 36],
  ['kumamoto-station', 32.7902, 130.6889, 1400, 115, 34],
  ['nagasaki-station', 32.7525, 129.8705, 1300, 105, 32],
  ['kagoshima-chuo', 31.5837, 130.5413, 1400, 105, 32],
  ['naha-omoromachi', 26.2238, 127.6948, 1400, 110, 34],
  ['naha-kokusaidori', 26.2155, 127.6845, 1400, 95, 32],

  // Kansai fallback envelopes (tiles inside kansaiBox are skipped when static Kansai is active)
  ['kansai-osaka-umeda-fallback', 34.7025, 135.4959, 1900, 190, 48],
  ['kansai-osaka-namba-fallback', 34.6655, 135.5015, 1700, 170, 44],
  ['kansai-kobe-sannomiya-fallback', 34.6937, 135.1955, 1700, 160, 44],
];

const VALID_ARCHS = new Set(['box', 'setback', 'twin', 'spire', 'sail', 'crown']);

/**
 * Compact tuple: [id, lat, lon, w, d, h, yaw, style, beacon, arch?]
 * style: 'glass' | 'stone' | 'dark' | 'residential'
 * arch:  'box' | 'setback' | 'twin' | 'spire' | 'sail' | 'crown' (optional; omits default 'box'/'setback' when omitted)
 */
const RAW_TOWERS = [
  // --- Tokyo: Toranomon / Azabudai / Roppongi / Akasaka / Minato ---
  ['azabudai-mori-jp', 35.6606, 139.7408, 56, 52, 325, 12, 'glass', true, 'crown'],
  ['azabudai-res-b', 35.6619, 139.7393, 44, 42, 263, 10, 'residential', true, 'setback'],
  ['azabudai-res-a', 35.6611, 139.7426, 42, 40, 237, 12, 'residential', true, 'setback'],
  ['toranomon-hills-station', 35.6673, 139.7484, 54, 48, 266, 15, 'glass', true, 'crown'],
  ['toranomon-hills-mori', 35.6669, 139.7497, 52, 46, 255, 15, 'glass', true, 'crown'],
  ['toranomon-hills-res', 35.6656, 139.7494, 40, 38, 222, 15, 'residential', true, 'setback'],
  ['toranomon-hills-biz', 35.6679, 139.7501, 56, 48, 185, 15, 'glass', true, 'box'],
  ['midtown-tower', 35.6658, 139.7311, 56, 48, 248, 8, 'glass', true, 'crown'],
  ['roppongi-hills-mori', 35.6604, 139.7292, 68, 68, 238, 0, 'dark', true, 'crown'],
  ['roppongi-grand-tower', 35.6645, 139.7377, 48, 44, 231, 18, 'glass', true, 'setback'],
  ['izumi-garden-tower', 35.6643, 139.7399, 50, 44, 216, 18, 'glass', true, 'box'],
  ['akasaka-trust-tower', 35.6708, 139.7418, 54, 48, 210, 12, 'glass', true, 'setback'],
  ['ark-hills-sengokuyama', 35.6634, 139.7423, 46, 42, 207, 14, 'stone', true, 'setback'],
  ['akasaka-intercity-air', 35.6701, 139.7438, 58, 44, 205, 14, 'glass', true, 'box'],
  ['world-trade-center-south', 35.6548, 139.7568, 54, 44, 197, 18, 'glass', true, 'box'],
  ['blue-front-shibaura-s', 35.6512, 139.7586, 60, 48, 235, 22, 'glass', true, 'crown'],
  ['atago-green-hills-mori', 35.6626, 139.7495, 44, 42, 187, 15, 'dark', true, 'crown'],
  ['atago-green-hills-forest', 35.6615, 139.7499, 36, 36, 157, 15, 'residential', true, 'setback'],
  ['kamiyacho-trust-tower', 35.6641, 139.7458, 52, 44, 180, 14, 'glass', true, 'box'],
  ['nec-super-tower', 35.6494, 139.7483, 62, 42, 180, 16, 'dark', true, 'setback'],
  ['akasaka-biz-tower', 35.6728, 139.7364, 54, 46, 179, 8, 'glass', true, 'box'],
  ['roppongi-hills-res-b', 35.6591, 139.731, 34, 34, 159, 6, 'residential', true],
  ['roppongi-hills-res-c', 35.6594, 139.7319, 34, 34, 159, 6, 'residential', true],
  ['prudential-tower', 35.6782, 139.7385, 42, 38, 158, 10, 'stone', true, 'crown'],
  ['shibaura-island-grove', 35.6406, 139.7513, 38, 38, 169, 25, 'residential', true],
  ['shibaura-island-air', 35.6431, 139.7525, 38, 38, 170, 25, 'residential', true],

  // --- Tokyo: Shinjuku ---
  ['tokyo-metro-gov-1', 35.6895, 139.6917, 74, 46, 243, 3, 'stone', true, 'twin'],
  ['tokyo-metro-gov-2', 35.6881, 139.6922, 62, 44, 163, 3, 'stone', true, 'setback'],
  ['ntt-docomo-yoyogi', 35.6844, 139.7033, 52, 48, 240, 6, 'stone', true, 'spire'],
  ['shinjuku-park-tower', 35.6856, 139.6908, 76, 42, 235, 3, 'stone', true, 'twin'],
  ['tokyo-opera-city', 35.6832, 139.6872, 54, 52, 234, 12, 'stone', true, 'spire'],
  ['tokyu-kabukicho-tower', 35.6958, 139.7005, 44, 42, 225, 4, 'glass', true, 'setback'],
  ['shinjuku-mitsui', 35.6914, 139.6941, 58, 44, 225, 3, 'dark', true, 'box'],
  ['shinjuku-center', 35.6914, 139.6954, 54, 44, 223, 3, 'dark', true, 'setback'],
  ['shinjuku-sumitomo', 35.6914, 139.6925, 58, 52, 210, 3, 'stone', true, 'setback'],
  ['shinjuku-nomura', 35.6932, 139.6952, 46, 44, 209, 3, 'stone', true, 'crown'],
  ['mode-gakuen-cocoon', 35.6915, 139.6969, 44, 40, 204, 3, 'dark', true, 'spire'],
  ['sompo-japan-shinjuku', 35.6928, 139.6964, 50, 38, 200, 3, 'dark', true, 'sail'],
  ['shinjuku-grand-tower', 35.696, 139.6904, 52, 46, 195, 3, 'glass', true, 'setback'],
  ['tomihisa-cross', 35.6931, 139.7138, 38, 38, 191, 5, 'residential', true],
  ['shinjuku-i-land-tower', 35.6934, 139.693, 52, 44, 189, 3, 'stone', true, 'box'],
  ['shinjuku-oak-tower', 35.6949, 139.6905, 48, 42, 184, 3, 'glass', true, 'box'],
  ['keio-plaza-main', 35.6897, 139.6943, 66, 28, 178, 3, 'stone', true, 'setback'],
  ['keio-plaza-south', 35.6889, 139.6943, 52, 26, 139, 3, 'stone', true, 'box'],
  ['shinjuku-front-tower', 35.6961, 139.6893, 46, 40, 167, 3, 'glass', true],
  ['kddi-building-shinjuku', 35.6877, 139.6944, 52, 34, 164, 3, 'stone', true, 'crown'],
  ['shinjuku-ns-building', 35.6878, 139.6932, 62, 58, 134, 3, 'stone', true, 'box'],
  ['shinjuku-l-tower', 35.692, 139.6978, 48, 36, 122, 3, 'glass', true],

  // --- Tokyo: Marunouchi / Otemachi / Yaesu / Nihonbashi ---
  ['tokyo-midtown-yaesu', 35.6793, 139.7695, 58, 48, 240, 15, 'glass', true, 'crown'],
  ['tokiwabashi-tower', 35.6849, 139.7697, 56, 48, 212, 15, 'glass', true, 'setback'],
  ['grantokyo-north', 35.6825, 139.7686, 54, 42, 205, 15, 'glass', true, 'setback'],
  ['grantokyo-south', 35.6798, 139.7676, 52, 42, 205, 15, 'glass', true, 'setback'],
  ['otemachi-one-tower', 35.6876, 139.7634, 62, 48, 200, 12, 'glass', true, 'box'],
  ['otemachi-tower', 35.6861, 139.7654, 52, 48, 200, 14, 'glass', true, 'crown'],
  ['jp-tower-marunouchi', 35.6796, 139.7649, 58, 52, 200, 14, 'glass', true, 'box'],
  ['yomiuri-shimbun-hq', 35.6872, 139.7647, 54, 44, 200, 14, 'glass', true, 'setback'],
  ['shin-marunouchi', 35.6826, 139.7644, 60, 52, 198, 14, 'stone', true, 'crown'],
  ['nihonbashi-mitsui-tower', 35.6868, 139.7731, 52, 46, 195, 14, 'stone', true, 'crown'],
  ['marunouchi-building', 35.6812, 139.7639, 60, 52, 180, 14, 'stone', true, 'setback'],
  ['tokyo-nihombashi-tower', 35.6824, 139.7745, 52, 46, 180, 15, 'glass', true, 'box'],
  ['marunouchi-trust-main', 35.6836, 139.7689, 52, 44, 178, 15, 'glass', true],
  ['otemachi-place-west', 35.6875, 139.7682, 58, 46, 178, 15, 'glass', true, 'box'],
  ['otemachi-fin-city-s', 35.6881, 139.7657, 52, 44, 177, 14, 'glass', true],
  ['marunouchi-park', 35.6788, 139.762, 62, 50, 170, 14, 'stone', true, 'setback'],
  ['kyobashi-edogrand', 35.6768, 139.77, 52, 44, 170, 15, 'glass', true],
  ['otemachi-grand-cube', 35.6888, 139.7655, 50, 44, 168, 14, 'glass', true],
  ['otemachi-place-east', 35.6871, 139.7692, 52, 44, 163, 15, 'glass', true],
  ['otemachi-fin-city-n', 35.6889, 139.7662, 50, 42, 154, 14, 'glass', true],
  ['otemachi-park-building', 35.6856, 139.7634, 54, 46, 150, 14, 'stone', true],
  ['tokyo-square-garden', 35.6754, 139.7703, 56, 46, 125, 15, 'glass', true],

  // --- Tokyo: Shiodome / Shibuya / Shinagawa / Ikebukuro / Waterfront ---
  ['shibuya-scramble-sq', 35.6584, 139.7022, 54, 46, 230, 12, 'glass', true, 'crown'],
  ['shiodome-city-center', 35.6656, 139.7618, 58, 42, 216, 22, 'glass', true, 'sail'],
  ['dentsu-shiodome', 35.6644, 139.7625, 64, 38, 213, 22, 'dark', true, 'sail'],
  ['acty-shiodome', 35.6611, 139.7591, 40, 40, 190, 22, 'residential', true],
  ['shiodome-media-tower', 35.6634, 139.7598, 48, 42, 173, 22, 'glass', true, 'crown'],
  ['tokyo-shiodome-bldg', 35.6626, 139.7611, 56, 44, 173, 22, 'stone', true, 'box'],
  ['cerulean-tower', 35.6563, 139.6994, 48, 44, 184, 10, 'stone', true, 'setback'],
  ['shibuya-hikarie', 35.659, 139.7035, 58, 46, 182, 12, 'glass', true, 'setback'],
  ['shibuya-stream', 35.6571, 139.7029, 52, 42, 180, 12, 'glass', true, 'box'],
  ['shibuya-sakura-stage', 35.6564, 139.7016, 52, 44, 179, 12, 'glass', true, 'setback'],
  ['shinagawa-season-terrace', 35.6321, 139.7445, 72, 44, 156, 14, 'glass', true, 'box'],
  ['shinagawa-grand-central', 35.6274, 139.7407, 54, 44, 148, 12, 'glass', true],
  ['shinagawa-intercity-a', 35.6263, 139.7405, 50, 42, 145, 12, 'stone', true],
  ['shinagawa-intercity-b', 35.6253, 139.7405, 50, 42, 144, 12, 'stone', true],
  ['shinagawa-intercity-c', 35.6243, 139.7405, 50, 42, 144, 12, 'stone', true],
  ['osaki-thinkpark-tower', 35.6194, 139.7273, 56, 44, 141, 8, 'glass', true],
  ['ntt-docomo-shinagawa', 35.6305, 139.7438, 46, 42, 140, 14, 'dark', true, 'spire'],
  ['sunshine-60', 35.7295, 139.7181, 64, 38, 240, 20, 'stone', true, 'crown'],
  ['brillia-tower-ikebukuro', 35.7263, 139.7166, 48, 44, 189, 18, 'residential', true, 'setback'],
  ['hareza-tower-ikebukuro', 35.7311, 139.7155, 50, 42, 158, 18, 'glass', true],
  ['park-tower-kachidoki-s', 35.6565, 139.7765, 48, 46, 195, 32, 'residential', true],
  ['harumi-triton-x', 35.6569, 139.7824, 52, 46, 195, 35, 'stone', true, 'crown'],
  ['park-city-toyosu-a', 35.6561, 139.7918, 42, 42, 180, 35, 'residential', true],
  ['kachidoki-the-tower', 35.6544, 139.7751, 46, 46, 179, 32, 'residential', true],
  ['toyosu-bayside-cross', 35.6552, 139.7955, 56, 46, 178, 35, 'glass', true],
  ['harumi-triton-y', 35.6563, 139.7836, 48, 44, 175, 35, 'stone', true],
  ['park-tower-kachidoki-m', 35.6579, 139.7775, 46, 44, 165, 32, 'residential', true],
  ['harumi-triton-z', 35.6557, 139.7848, 46, 42, 155, 35, 'stone', true],
  ['futako-tamagawa-rise-e', 35.6114, 139.6295, 40, 40, 151, 15, 'residential', true],
  // fuji-tv-odaiba omitted: rendered as a bespoke Option-B voxel landmark by nationwide-landmarks.ts
  ['brillia-mare-ariake', 35.6355, 139.7885, 44, 42, 119, 35, 'residential', false],
  ['kinshicho-arca-east', 35.6981, 139.8141, 48, 40, 108, 0, 'stone', false],
  ['nakano-central-park-s', 35.7077, 139.6626, 68, 42, 100, 0, 'glass', false],

  // --- Yokohama / Kawasaki / Saitama / Chiba (Yokohama Landmark omitted: bespoke) ---
  ['the-tower-yokohama-kitanaka', 35.4508, 139.6363, 44, 44, 200, 38, 'residential', true, 'crown'],
  ['yokohama-queens-a', 35.4563, 139.6331, 48, 42, 172, 38, 'stone', true, 'setback'],
  ['yokohama-dia-building', 35.4666, 139.6261, 50, 40, 158, 22, 'glass', true],
  ['yokohama-mitsui-bldg', 35.4606, 139.6264, 52, 42, 152, 35, 'glass', true],
  ['yokohama-grand-intercon', 35.4576, 139.6373, 56, 30, 140, 38, 'stone', true, 'sail'],
  ['yokohama-portside-tower', 35.4675, 139.6305, 40, 40, 140, 28, 'residential', true],
  ['yokohama-queens-b', 35.4569, 139.6339, 44, 40, 138, 38, 'stone', true, 'setback'],
  ['yokohama-apa-bay-tower', 35.4526, 139.6369, 48, 36, 135, 38, 'dark', true],
  ['yokohama-gate-tower', 35.4622, 139.6258, 48, 42, 110, 35, 'glass', false],
  ['yokohama-queens-c', 35.4575, 139.6348, 42, 38, 109, 38, 'stone', false],
  ['musashikosugi-mid-sky', 35.5754, 139.6606, 40, 40, 204, 12, 'residential', true],
  ['city-tower-musashikosugi', 35.5736, 139.6615, 42, 40, 185, 12, 'residential', true],
  ['musashikosugi-station-forest', 35.5758, 139.6591, 38, 38, 163, 12, 'residential', true],
  ['proud-tower-musashikosugi', 35.5781, 139.6584, 38, 38, 159, 12, 'residential', true],
  ['muza-kawasaki-central', 35.5322, 139.6948, 52, 42, 131, 32, 'glass', true],
  ['kawasaki-solid-square', 35.5356, 139.6978, 56, 44, 105, 32, 'glass', false, 'twin'],
  ['saitama-land-axis-tower', 35.8935, 139.6322, 52, 42, 168, 12, 'glass', true, 'setback'],
  ['saitama-meiji-yasuda', 35.8949, 139.6327, 50, 42, 168, 12, 'stone', true],
  ['omiya-sonic-city', 35.9056, 139.6197, 52, 42, 137, 15, 'stone', true],
  ['makuhari-apa-resort', 35.6438, 140.0369, 46, 36, 181, 35, 'stone', true, 'setback'],
  ['makuhari-wbg-east', 35.6502, 140.0422, 46, 42, 158, 35, 'glass', true],
  ['makuhari-wbg-west', 35.6494, 140.0412, 46, 42, 158, 35, 'glass', true],
  ['chiba-port-tower', 35.5999, 140.0975, 24, 24, 125, 25, 'glass', true, 'spire'],
  ['makuhari-techno-garden', 35.6512, 140.045, 44, 38, 106, 35, 'stone', false],

  // --- Nagoya / Chubu / Hokuriku ---
  ['nagoya-midland-square', 35.1704, 136.8851, 56, 48, 247, 5, 'glass', true, 'crown'],
  ['nagoya-jr-central-office', 35.1714, 136.8825, 48, 46, 245, 5, 'stone', true, 'setback'],
  ['nagoya-jr-central-hotel', 35.1704, 136.8826, 46, 44, 226, 5, 'stone', true, 'setback'],
  ['nagoya-jr-gate-tower', 35.1726, 136.8824, 54, 46, 220, 5, 'glass', true, 'crown'],
  ['nagoya-landmark-sakae', 35.1684, 136.9061, 54, 48, 212, 0, 'glass', true, 'crown'],
  ['nagoya-jp-tower', 35.1739, 136.8823, 56, 46, 196, 5, 'glass', true],
  ['nagoya-lucent-tower', 35.1753, 136.8811, 52, 42, 180, 12, 'glass', true, 'sail'],
  ['nagoya-dai-nagoya', 35.1718, 136.8848, 56, 46, 175, 5, 'glass', true],
  ['nagoya-spiral-towers', 35.1682, 136.8857, 46, 44, 170, 8, 'dark', true, 'spire'],
  ['nagoya-global-gate-w', 35.1627, 136.8837, 50, 44, 170, 10, 'glass', true],
  ['nagoya-chunichi-sakae', 35.1689, 136.9094, 56, 46, 159, 0, 'stone', true],
  ['nagoya-kanayama-minami', 35.1424, 136.9006, 44, 40, 135, 0, 'stone', true],
  ['nagoya-nadya-park', 35.1645, 136.9067, 50, 42, 114, 0, 'stone', false],
  ['hamamatsu-act-tower', 34.7056, 137.7366, 52, 34, 213, 15, 'stone', true, 'setback'],
  ['niigata-toki-messe', 37.9248, 139.0604, 48, 36, 141, 35, 'glass', true, 'sail'],
  ['kanazawa-hotel-nikko', 36.5772, 136.6492, 42, 34, 130, 22, 'stone', true],
  ['shizuoka-aoi-tower', 34.9726, 138.3879, 44, 38, 125, 25, 'glass', true],
  ['niigata-next21', 37.9209, 139.0429, 44, 38, 125, 32, 'stone', true, 'crown'],

  // --- Sapporo / Sendai (Sapporo TV Tower & Sendai Trust Tower omitted: bespoke) ---
  ['sapporo-one-station', 43.0695, 141.3534, 42, 40, 175, 10, 'residential', true, 'setback'],
  ['sapporo-jr-tower', 43.0686, 141.352, 54, 46, 173, 10, 'stone', true, 'crown'],
  ['sapporo-dgrafort', 43.0706, 141.3547, 38, 38, 143, 10, 'residential', true],
  ['sapporo-city-tower-odori', 43.0609, 141.3596, 38, 36, 140, 10, 'residential', true],
  ['sapporo-sosei-square', 43.063, 141.3563, 56, 46, 124, 10, 'glass', true],
  ['sapporo-nakajima-park', 43.0468, 141.3562, 36, 34, 115, 10, 'stone', false],
  ['sendai-ss30', 38.2572, 140.8789, 52, 34, 172, 15, 'stone', true, 'spire'],
  ['sendai-aer', 38.2624, 140.8813, 52, 42, 146, 15, 'glass', true, 'setback'],
  ['sendai-first-tower', 38.2602, 140.8742, 44, 38, 100, 15, 'glass', false],
  ['sendai-lions-hirose', 38.2634, 140.8705, 36, 36, 114, 15, 'residential', false],
  ['sendai-city-tower-kakyoin', 38.2649, 140.8803, 36, 34, 104, 15, 'residential', false],
  ['sendai-mark-one', 38.2608, 140.8794, 46, 38, 98, 15, 'glass', false],

  // --- Okayama / Hiroshima / Takamatsu / Matsuyama ---
  ['hiroshima-city-tower', 34.3965, 132.4765, 44, 42, 197, 8, 'residential', true, 'crown'],
  ['hiroshima-hitoto-tower', 34.3806, 132.4567, 42, 42, 178, 5, 'residential', true],
  ['hiroshima-gran-cross', 34.3963, 132.4783, 40, 38, 166, 8, 'residential', true],
  ['hiroshima-urban-view', 34.3976, 132.4631, 44, 42, 166, 5, 'stone', true, 'setback'],
  ['hiroshima-rihga-royal', 34.3968, 132.4564, 46, 34, 150, 4, 'stone', true, 'crown'],
  ['hiroshima-ntt-credo', 34.3962, 132.4573, 52, 42, 150, 4, 'glass', true],
  ['takamatsu-symbol-tower', 34.3522, 134.0468, 50, 40, 151, 15, 'glass', true, 'crown'],
  ['okayama-grace-tower', 34.6635, 133.9195, 38, 36, 109, 0, 'residential', false],
  ['okayama-creed-station', 34.6677, 133.9182, 44, 38, 95, 0, 'stone', false],
  ['takamatsu-marugame-green', 34.3446, 134.0491, 42, 36, 85, 8, 'stone', false],
  ['matsuyama-city-tower', 33.8359, 132.7634, 36, 34, 78, 5, 'residential', false],
  ['matsuyama-okaido-hotel', 33.8404, 132.7695, 42, 32, 72, 5, 'stone', false],

  // --- Fukuoka / Kitakyushu / Kumamoto / Nagasaki / Kagoshima / Naha (Fukuoka Tower omitted: bespoke) ---
  ['fukuoka-island-city-marks', 33.6626, 130.4158, 40, 40, 152, 12, 'residential', true],
  ['fukuoka-teriha-eye-tower', 33.6609, 130.4178, 38, 38, 150, 12, 'residential', true],
  ['kokura-dc-tower', 33.8825, 130.8768, 38, 36, 146, 15, 'residential', true],
  ['fukuoka-hilton-sea-hawk', 33.5955, 130.3588, 62, 28, 143, 28, 'glass', true, 'sail'],
  ['kokura-rihga-royal', 33.8884, 130.8842, 44, 34, 132, 18, 'stone', true],
  ['kumamoto-the-tower', 32.7907, 130.6901, 38, 38, 123, 8, 'residential', true],
  ['fukuoka-momochi-m-tower', 33.5919, 130.3547, 46, 38, 108, 12, 'glass', false],
  ['naha-ryux-west', 26.2248, 127.6946, 36, 36, 105, 18, 'residential', false],
  ['naha-ryux-east', 26.2244, 127.6956, 36, 36, 105, 18, 'residential', false],
  ['kagoshima-lika-1920', 31.5844, 130.5435, 44, 38, 99, 15, 'glass', false],
  ['fukuoka-one-fukuoka', 33.5906, 130.3992, 62, 52, 97, 12, 'glass', false],
  ['naha-omoromachi-tower', 26.2225, 127.6932, 36, 34, 95, 18, 'residential', false],
  ['fukuoka-tenjin-biz-center', 33.5917, 130.3992, 54, 46, 89, 12, 'glass', false],
  ['nagasaki-amu-tower', 32.7524, 129.8712, 46, 36, 85, 22, 'glass', false],
  ['kumamoto-sakuramachi', 32.8005, 130.7042, 56, 44, 75, 5, 'stone', false],
  ['fukuoka-hakata-riverain', 33.5947, 130.4055, 58, 46, 65, 12, 'stone', false],
  ['fukuoka-acros', 33.5916, 130.4027, 68, 46, 60, 12, 'stone', false, 'setback'],
  ['fukuoka-jr-hakata-city', 33.5897, 130.4207, 78, 48, 60, 22, 'stone', false],
];

function toLocal(lat, lon) {
  return {
    x: (lon - ORIGIN_LON) * M_PER_DEG_LON,
    z: -(lat - ORIGIN_LAT) * M_PER_DEG_LAT,
  };
}

function insideKansai(lat, lon) {
  const { x, z } = toLocal(lat, lon);
  return x >= KANSAI_BOX[0] && x <= KANSAI_BOX[2] && z >= KANSAI_BOX[1] && z <= KANSAI_BOX[3];
}

function distMeters(lat1, lon1, lat2, lon2) {
  const cos = Math.cos(((lat1 + lat2) * 0.5 * Math.PI) / 180);
  const dx = (lon1 - lon2) * 111319.5 * cos;
  const dy = (lat1 - lat2) * 110946;
  return Math.hypot(dx, dy);
}

function validateAndBuild() {
  const seenCbd = new Set();
  const cbds = RAW_CBDS.map(([id, lat, lon, radiusM, coreH, midH]) => {
    if (seenCbd.has(id)) throw new Error(`Duplicate CBD id: ${id}`);
    seenCbd.add(id);
    if (lat < 24 || lat > 46 || lon < 122 || lon > 154) {
      throw new Error(`CBD out of Japan bounds: ${id}`);
    }
    return { id, lat, lon, radiusM, coreH, midH };
  });

  const seenTower = new Set();
  const towers = RAW_TOWERS.map(([id, lat, lon, w, d, h, yaw, style, beacon, arch]) => {
    if (seenTower.has(id)) throw new Error(`Duplicate tower id: ${id}`);
    seenTower.add(id);
    if (lat < 24 || lat > 46 || lon < 122 || lon > 154) {
      throw new Error(`Tower out of Japan bounds: ${id}`);
    }
    if (insideKansai(lat, lon)) {
      throw new Error(`Tower lies inside Kansai static core box: ${id}`);
    }
    for (const ex of BESPOKE_LANDMARK_EXCLUSIONS) {
      if (distMeters(lat, lon, ex.lat, ex.lon) < ex.radiusM) {
        throw new Error(`Tower ${id} overlaps bespoke landmark ${ex.id}`);
      }
    }
    if (!(w > 0 && d > 0 && h > 0)) {
      throw new Error(`Invalid tower dimensions for ${id}`);
    }
    if (arch !== undefined && !VALID_ARCHS.has(arch)) {
      throw new Error(`Invalid tower arch "${arch}" for ${id}`);
    }
    const entry = {
      id,
      lat,
      lon,
      w,
      d,
      h,
      yaw,
      style,
      beacon: Boolean(beacon),
    };
    if (arch !== undefined) entry.arch = arch;
    return entry;
  });

  return {
    version: 1,
    cbds,
    towers,
  };
}

const payload = validateAndBuild();
fs.mkdirSync(path.dirname(OUT_PATH), { recursive: true });
const json = JSON.stringify(payload);
fs.writeFileSync(OUT_PATH, json + '\n', 'utf8');
console.log(
  `Wrote ${path.relative(REPO_ROOT, OUT_PATH)}: ${payload.cbds.length} CBDs, ${payload.towers.length} towers, ${Buffer.byteLength(json, 'utf8')} bytes`,
);
