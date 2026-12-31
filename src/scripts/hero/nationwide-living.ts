/**
 * "Living Japan" — Ultra-light Nationwide Ambient Life Controller (4 Draw Calls Nationwide, +1 at Shibuya).
 *
 * Mounted inside `nationwideMetricGroup` so every subsystem automatically shares floating
 * origin `(origin.ox, origin.oz)` and latitude metric scaling `(sx, 1, sy)` with zero precision
 * loss from Okinawa (26°N) to Hokkaido (45°N), and stays completely dormant (0 draw calls,
 * 0 CPU work) inside Kansai.
 *
 * Batched/instanced draw calls:
 *  1. Flowing expressway & arterial headlights/taillights along loaded MVT road polylines
 *     within 3 km of the camera (+ guaranteed iconic arterials across major Japanese cities).
 *  2. Iconic Japanese rail corridors — N700S (Tokaido/Sanyo/Kyushu), E5 Hayabusa (Tohoku),
 *     JR Yamanote Line (Shibuya overpass), and Yurikamome automated transit (Rainbow Bridge),
 *     mounted only within 35 km of a corridor.
 *  3. Harbor ferries, bay ships & inland scenic vessels (Lake Ashi pirate ship at 724.5 m ASL,
 *     Sakurajima Kinko Bay ferries, Naha Tomari reef boats, Tokyo Bay, Yokohama, Miyajima,
 *     Hakata, and Hakodate) with V-shaped bow wakes and night navigation lights (within 35 km).
 *  4. Lightweight instanced nationwide 3D vegetation (1 draw call total, up to 4,200 trees):
 *     - 40 iconic Japanese parks, castle moats, valleys, groves & waterfronts nationwide
 *     - Procedural urban street & boulevard avenue trees extracted from already-loaded MVT roads
 *     - Procedural foothill, riverbank & rural woodland clusters around the viewer Japan-wide
 *     - Pop-free vertex distance taper + smooth birth scale-in, pure Early-Z opaque fragment shader,
 *       airport/sea/alpine-treeline exclusion, incremental DEM re-seating, and seasonal response.
 *  5. Shibuya Scramble animated pedestrian crowd (1 lightweight InstancedBufferGeometry draw call,
 *     strictly active ONLY within 1.2 km of Shibuya 35.6595, 139.7004; 0 draw calls elsewhere):
 *     - ~220 stylized voxel pedestrians (36 tris/person) crossing all 5 crosswalks (N/S/E/W +
 *       diagonal X) on a 24 s traffic-light cycle (13 s scramble GREEN / 11 s corner sidewalk wait)
 *       with rain-reactive Tokyo vinyl & colorful umbrellas.
 */

import * as THREE from 'three';
import { ENV_GLSL, SHADOW_GLSL, type Env } from './env.ts';
import { VALLEY_MIST_GLSL } from './valley-mist-glsl.ts';
import { M_PER_DEG_LAT, ORIGIN, toLocal } from './geo.ts';
import { SHADOW_LAYER } from './shadow.ts';
import { inAirportClearing } from './airports-data.ts';
import { NATIONWIDE_LANDMARK_SPECS } from './nationwide-landmarks.ts';
import { deterministicHash01 } from './nationwide-city-math.ts';
import type { LoadedRoadPathTile, RenderOriginLike } from './nationwide-city.ts';
import type { TrafficAudioProbe, TrainFleetSnapshot } from './hero-audio-context.ts';

export type SceneEnv = Env;

export type ShinkansenLivery = 'n700s' | 'e5' | 'yamanote' | 'yurikamome';
export type ParkBiome = 'broadleaf' | 'hokkaido-conifer' | 'honshu-cedar' | 'okinawa-palm';

export interface ShinkansenCorridorSpec {
  readonly id: string;
  readonly name: string;
  readonly livery: ShinkansenLivery;
  readonly speedMps: number;
  readonly carsPerTrain: number;
  /** Optional fixed deck elevation (m ASL) overriding groundAt (e.g. Yurikamome on Rainbow Bridge lower deck). */
  readonly fixedDeckY?: number;
  /** Optional parabolic midspan deck camber (m) added on top of `fixedDeckY` along the corridor. */
  readonly fixedDeckCamberM?: number;
  readonly waypoints: readonly (readonly [number, number])[];
}

export interface HarborLaneSpec {
  readonly id: string;
  readonly harbor: string;
  readonly speedMps: number;
  readonly shipScale: number;
  readonly hullType: number; // 0 = white/navy ferry, 1 = red/white ferry/pirate ship, 2 = bay freighter/cruise
  /** Optional water surface elevation in m ASL (defaults to 0 for sea ports; e.g. 724.5 for Lake Ashi). */
  readonly waterY?: number;
  readonly waypoints: readonly (readonly [number, number])[];
}

export interface NationwideParkSpec {
  readonly id: string;
  readonly name: string;
  readonly lat: number;
  readonly lon: number;
  readonly radiusM: number;
  readonly biome: ParkBiome;
  readonly treeCount: number;
  /** Fraction of trees blooming pink in spring (0..1). */
  readonly cherryShare: number;
  /** Extra autumn crimson/maple intensity (0..1). */
  readonly mapleBoost: number;
}

export interface GuaranteedRoadSpec {
  readonly id: string;
  readonly widthM: number;
  readonly speedMps: number;
  /** `[lat, lon, optionalFixedDeckY]` — fixedDeckY overrides groundAt (e.g. Rainbow Bridge over bay). */
  readonly waypoints: readonly (readonly [number, number, number?])[];
}

export interface NationwideLivingStats {
  trafficLights: number;
  shinkansenCars: number;
  ships: number;
  trees: number;
  activeDrawCalls: number;
}

export interface NationwideAudioSnapshot {
  readonly trafficProbe: TrafficAudioProbe;
  readonly trainFleet: TrainFleetSnapshot;
}

export interface NationwideLivingController {
  readonly group: THREE.Group;
  update(
    dt: number,
    camWorldX: number,
    camWorldZ: number,
    tier: number,
    inKansai: boolean,
    origin?: RenderOriginLike,
    reducedMotion?: boolean,
    fastFlight?: boolean,
    agl?: number,
  ): void;
  /**
   * Zero-GC spatial audio snapshot synchronized to the exact live rendered Shinkansen consists
   * and nationwide road vehicles. Returns `null` immediately with 0 iterations when `!enabled`.
   */
  sampleAudioSources(camWx: number, camWz: number, enabled: boolean): NationwideAudioSnapshot | null;
  getWarmupGroup(): THREE.Group;
  prepareShaders(renderer: THREE.WebGLRenderer, camera: THREE.Camera, targetScene?: THREE.Scene): Promise<void>;
  getStats(): NationwideLivingStats;
  dispose(): void;
}

export type NationwideLivingHandle = NationwideLivingController;

/* ---------- Surveyed Real-World Nationwide Corridors, Harbors, Roads & Parks ---------- */

export const SHINKANSEN_CORRIDORS: readonly ShinkansenCorridorSpec[] = Object.freeze([
  {
    id: 'tokaido-tokyo-yokohama',
    name: 'Tokaido Shinkansen (Tokyo–Shinagawa–Yokohama)',
    livery: 'n700s',
    speedMps: 62,
    carsPerTrain: 8,
    waypoints: [
      [35.6812, 139.7685],
      [35.6750, 139.7652],
      [35.6555, 139.7570],
      [35.6285, 139.7387],
      [35.6015, 139.7218],
      [35.5762, 139.6602],
      [35.5074, 139.6176],
      [35.4250, 139.5200],
    ],
  },
  {
    id: 'tokaido-fuji',
    name: 'Tokaido Shinkansen (Mt. Fuji / Shin-Fuji Foothills)',
    livery: 'n700s',
    speedMps: 74,
    carsPerTrain: 8,
    waypoints: [
      [35.1264, 138.9107],
      [35.1456, 138.8400],
      [35.1456, 138.7600],
      [35.1456, 138.7274],
      [35.1456, 138.6950],
      [35.1456, 138.6200],
      [35.1340, 138.6180],
      [35.0650, 138.5150],
      [34.9717, 138.3891],
    ],
  },
  {
    id: 'tokaido-nagoya',
    name: 'Tokaido Shinkansen (Nagoya)',
    livery: 'n700s',
    speedMps: 68,
    carsPerTrain: 8,
    waypoints: [
      [34.9690, 137.0608],
      [35.0680, 136.9420],
      [35.1060, 136.9210],
      [35.1430, 136.9005],
      [35.1709, 136.8815],
      [35.2140, 136.8420],
      [35.3157, 136.6855],
    ],
  },
  {
    id: 'sanyo-hiroshima',
    name: 'Sanyo Shinkansen (Hiroshima)',
    livery: 'n700s',
    speedMps: 70,
    carsPerTrain: 8,
    waypoints: [
      [34.4050, 132.6150],
      [34.3970, 132.5150],
      [34.3977, 132.4754],
      [34.4090, 132.4480],
      [34.3950, 132.3520],
    ],
  },
  {
    id: 'sanyo-kyushu-hakata',
    name: 'Sanyo/Kyushu Shinkansen (Hakata)',
    livery: 'n700s',
    speedMps: 68,
    carsPerTrain: 8,
    waypoints: [
      [33.8867, 130.8825],
      [33.7600, 130.5600],
      [33.5897, 130.4207],
      [33.5190, 130.4360],
      [33.3702, 130.4910],
    ],
  },
  {
    id: 'tohoku-tokyo-omiya',
    name: 'Tohoku Shinkansen (Tokyo–Ueno–Omiya)',
    livery: 'e5',
    speedMps: 62,
    carsPerTrain: 8,
    waypoints: [
      [35.6812, 139.7685],
      [35.7138, 139.7773],
      [35.7380, 139.7608],
      [35.7780, 139.7209],
      [35.8150, 139.6700],
      [35.8458, 139.6465],
      [35.9062, 139.6240],
    ],
  },
  {
    id: 'tohoku-sendai',
    name: 'Tohoku Shinkansen (Sendai)',
    livery: 'e5',
    speedMps: 74,
    carsPerTrain: 8,
    waypoints: [
      [38.0750, 140.7200],
      [38.1720, 140.8800],
      [38.2270, 140.8855],
      [38.2601, 140.8824],
      [38.3380, 140.9150],
      [38.4450, 140.9450],
    ],
  },
  // Iconic urban transit & commuter rail corridors (shared instanced rail draw call)
  {
    id: 'yurikamome-rainbow-bridge',
    name: 'Yurikamome (Shibaura–Rainbow Bridge–Odaiba)',
    livery: 'yurikamome',
    speedMps: 18,
    carsPerTrain: 6,
    // Rides strictly inside Rainbow Bridge's lower-deck transit corridor (54..57 m) between both anchorages (±370 m along yaw -0.46 rad)
    fixedDeckY: 54.4,
    fixedDeckCamberM: 3.0,
    waypoints: [
      [35.638045, 139.759477],
      [35.636564, 139.763144],
      [35.635083, 139.766811],
    ],
  },
  {
    id: 'jr-yamanote-shibuya',
    name: 'JR Yamanote Line (Ebisu–Shibuya–Harajuku)',
    livery: 'yamanote',
    speedMps: 20,
    carsPerTrain: 8,
    waypoints: [
      [35.6540, 139.7024],
      [35.6595, 139.7016],
      [35.6660, 139.7018],
    ],
  },
  // JR Seto-Ohashi Line Marine Liner gliding cleanly atop Seto Ohashi's lower rail deck top surface (59.4..63.8 m)
  {
    id: 'seto-ohashi-marine-liner',
    name: 'JR Marine Liner (Seto Ohashi Lower Deck)',
    livery: 'yurikamome',
    speedMps: 24,
    carsPerTrain: 6,
    fixedDeckY: 59.5,
    fixedDeckCamberM: 4.4,
    waypoints: [
      [34.394048, 133.815153],
      [34.391000, 133.816500],
      [34.387952, 133.817847],
    ],
  },
]);

export const HARBOR_LANES: readonly HarborLaneSpec[] = Object.freeze([
  // Tokyo Bay: Hinode/Takeshiba <-> Rainbow Bridge <-> Odaiba waterbus & outer bay freighter lane
  {
    id: 'tokyo-bay-waterbus',
    harbor: 'Tokyo Bay',
    speedMps: 7.5,
    shipScale: 1.0,
    hullType: 0,
    waypoints: [
      [35.6540, 139.7650],
      [35.6435, 139.7638],
      [35.6365, 139.7632],
      [35.6318, 139.7715],
      [35.6275, 139.7765],
    ],
  },
  {
    id: 'tokyo-bay-freight',
    harbor: 'Tokyo Bay',
    speedMps: 6.2,
    shipScale: 1.65,
    hullType: 2,
    waypoints: [
      [35.6220, 139.7660],
      [35.5980, 139.7890],
      [35.5620, 139.8110],
      [35.5200, 139.8210],
    ],
  },
  // Yokohama Port: Minato Mirai / Osanbashi / Bay Bridge
  {
    id: 'yokohama-seabass',
    harbor: 'Yokohama Port',
    speedMps: 7.0,
    shipScale: 0.95,
    hullType: 0,
    waypoints: [
      [35.4582, 139.6395],
      [35.4535, 139.6448],
      [35.4510, 139.6512],
      [35.4568, 139.6585],
    ],
  },
  {
    id: 'yokohama-bay-cruise',
    harbor: 'Yokohama Port',
    speedMps: 6.5,
    shipScale: 1.45,
    hullType: 1,
    waypoints: [
      [35.4515, 139.6485],
      [35.4548, 139.6660],
      [35.4560, 139.6890],
      [35.4420, 139.7080],
    ],
  },
  // Miyajima Ferry Channel: Miyajimaguchi <-> Miyajima (respecting Itsukushima Torii)
  {
    id: 'miyajima-ferry-outbound',
    harbor: 'Miyajima Ferry Channel',
    speedMps: 6.8,
    shipScale: 1.05,
    hullType: 1,
    waypoints: [
      [34.3118, 132.3036],
      [34.3072, 132.3110],
      [34.3030, 132.3182],
      [34.3005, 132.3230],
    ],
  },
  {
    id: 'miyajima-ferry-inbound',
    harbor: 'Miyajima Ferry Channel',
    speedMps: 6.6,
    shipScale: 1.0,
    hullType: 0,
    waypoints: [
      [34.3012, 132.3244],
      [34.3055, 132.3164],
      [34.3108, 132.3052],
    ],
  },
  // Hakata Bay: Bayside Place <-> Momochi / Nokonoshima
  {
    id: 'hakata-bay-nokonoshima',
    harbor: 'Hakata Bay',
    speedMps: 7.4,
    shipScale: 1.1,
    hullType: 0,
    waypoints: [
      [33.6050, 130.3990],
      [33.6118, 130.3660],
      [33.6160, 130.3260],
    ],
  },
  {
    id: 'hakata-bay-momochi',
    harbor: 'Hakata Bay',
    speedMps: 6.8,
    shipScale: 0.95,
    hullType: 1,
    waypoints: [
      [33.5978, 130.3515],
      [33.6055, 130.3760],
      [33.6068, 130.3988],
    ],
  },
  // Hakodate Harbor: Hakodate Bay <-> Tsugaru Strait
  {
    id: 'hakodate-harbor-strait',
    harbor: 'Hakodate Harbor',
    speedMps: 7.2,
    shipScale: 1.35,
    hullType: 1,
    waypoints: [
      [41.7710, 140.7180],
      [41.7780, 140.7030],
      [41.7850, 140.6800],
      [41.7650, 140.6650],
    ],
  },
  {
    id: 'hakodate-bay-cruise',
    harbor: 'Hakodate Harbor',
    speedMps: 6.0,
    shipScale: 0.95,
    hullType: 0,
    waypoints: [
      [41.7662, 140.7130],
      [41.7750, 140.7148],
      [41.7855, 140.7090],
    ],
  },
  // Lake Ashi (Hakone): iconic crimson Hakone Sightseeing Pirate Ship at 724.5 m caldera elevation
  {
    id: 'ashinoko-pirate-1',
    harbor: 'Lake Ashi',
    speedMps: 4.8,
    shipScale: 0.85,
    hullType: 1,
    waterY: 724.5,
    waypoints: [
      [35.2035, 139.0110],
      [35.2072, 139.0158],
      [35.2110, 139.0205],
    ],
  },
  // Kagoshima Kinko Bay: Sakurajima Ferry (Kagoshima Port <-> Sakurajima)
  {
    id: 'sakurajima-ferry-outbound',
    harbor: 'Kinko Bay',
    speedMps: 6.5,
    shipScale: 1.05,
    hullType: 0,
    waypoints: [
      [31.5930, 130.5680],
      [31.5905, 130.5850],
      [31.5880, 130.6020],
    ],
  },
  {
    id: 'sakurajima-ferry-inbound',
    harbor: 'Kinko Bay',
    speedMps: 6.3,
    shipScale: 1.0,
    hullType: 1,
    waypoints: [
      [31.5892, 130.6015],
      [31.5918, 130.5845],
      [31.5940, 130.5688],
    ],
  },
  // Naha Tomari Port: Kerama & Okinawa tropical reef excursion boats
  {
    id: 'naha-tomari-reef',
    harbor: 'Naha Tomari Port',
    speedMps: 8.2,
    shipScale: 0.9,
    hullType: 0,
    waypoints: [
      [26.2245, 127.6740],
      [26.2278, 127.6610],
      [26.2310, 127.6480],
    ],
  },
  // Otaru Harbor: historic bay sightseeing cruise outside the canal breakwater
  {
    id: 'otaru-harbor-cruise',
    harbor: 'Otaru Harbor',
    speedMps: 6.2,
    shipScale: 0.95,
    hullType: 0,
    waypoints: [
      [43.2035, 141.0095],
      [43.2062, 141.0165],
      [43.2015, 141.0210],
    ],
  },
  // Tsunoshima Strait: emerald-sea sightseeing boat passing cleanly beneath the central arch
  {
    id: 'tsunoshima-strait-boat',
    harbor: 'Tsunoshima Strait',
    speedMps: 5.8,
    shipScale: 0.85,
    hullType: 0,
    waypoints: [
      [34.3590, 130.8965],
      [34.3548, 130.8926],
      [34.3502, 130.8886],
    ],
  },
  // Matsushima Bay sightseeing cruise weaving among pine-clad islands off Godaido
  {
    id: 'matsushima-bay-cruise',
    harbor: 'Matsushima Bay',
    speedMps: 6.4,
    shipScale: 0.95,
    hullType: 0,
    waypoints: [
      [38.3665, 141.0695],
      [38.3622, 141.0770],
      [38.3568, 141.0845],
    ],
  },
  // Enoshima & Sagami Bay coastal pleasure cruisers
  {
    id: 'enoshima-yacht-harbor',
    harbor: 'Sagami Bay',
    speedMps: 7.2,
    shipScale: 0.90,
    hullType: 0,
    waypoints: [
      [35.2952, 139.4865],
      [35.2915, 139.4760],
      [35.2948, 139.4640],
    ],
  },
  // Seto Inland Sea ferry sailing beneath Seto Ohashi main shipping channel
  {
    id: 'seto-inland-ferry',
    harbor: 'Seto Inland Sea',
    speedMps: 6.8,
    shipScale: 1.45,
    hullType: 1,
    waypoints: [
      [34.3885, 133.8060],
      [34.3910, 133.8165],
      [34.3936, 133.8275],
    ],
  },
  // Okinawa Onna Village coral reef excursion boat off Cape Manzamo
  {
    id: 'onna-coral-boat',
    harbor: 'East China Sea',
    speedMps: 6.5,
    shipScale: 0.85,
    hullType: 0,
    waypoints: [
      [26.5095, 127.8440],
      [26.5048, 127.8415],
      [26.4992, 127.8455],
    ],
  },
]);

export const GUARANTEED_TRAFFIC_ROADS: readonly GuaranteedRoadSpec[] = Object.freeze([
  // Rainbow Bridge upper Shuto Expressway No. 11 Daiba deck (arching across Tokyo Bay)
  {
    id: 'rainbow-bridge-deck',
    widthM: 18,
    speedMps: 18,
    waypoints: [
      [35.6392, 139.7564, 34],
      [35.6378, 139.7598, 48],
      [35.6366, 139.7631, 54],
      [35.6350, 139.7664, 48],
      [35.6331, 139.7697, 34],
    ],
  },
  // Shibuya Scramble / Shuto Expressway No. 3 Shibuya Line & Aoyama-dori
  {
    id: 'shibuya-aoyama-dori',
    widthM: 20,
    speedMps: 14,
    waypoints: [
      [35.6558, 139.6948],
      [35.6580, 139.7016],
      [35.6612, 139.7092],
    ],
  },
  {
    id: 'shibuya-meiji-dori',
    widthM: 16,
    speedMps: 12,
    waypoints: [
      [35.6534, 139.7026],
      [35.6580, 139.7016],
      [35.6642, 139.7004],
    ],
  },
  // Tokyo Station / Ginza / Shuto Inner Circular C1
  {
    id: 'tokyo-c1-ginza',
    widthM: 20,
    speedMps: 16,
    waypoints: [
      [35.6725, 139.7575],
      [35.6765, 139.7662],
      [35.6838, 139.7720],
    ],
  },
  // National Route 15 (Dai-ichi Keihin) along Shimbashi – Hamamatsucho/Shiba – Tamachi – Shinagawa
  {
    id: 'tokyo-shinagawa-daiichi-keihin',
    widthM: 22,
    speedMps: 15,
    waypoints: [
      [35.6660, 139.7582],
      [35.6550, 139.7524],
      [35.6455, 139.7470],
      [35.6285, 139.7392],
    ],
  },
  // Shinjuku Koshu-kaido / Shuto No. 4
  {
    id: 'shinjuku-koshu-kaido',
    widthM: 20,
    speedMps: 14,
    waypoints: [
      [35.6886, 139.6838],
      [35.6894, 139.6952],
      [35.6902, 139.7052],
    ],
  },
  // Yokohama Minato Mirai Ring
  {
    id: 'yokohama-minatomirai',
    widthM: 18,
    speedMps: 13,
    waypoints: [
      [35.4508, 139.6312],
      [35.4564, 139.6352],
      [35.4622, 139.6274],
    ],
  },
  // Nagoya Sakura-dori (Meieki - Sakae)
  {
    id: 'nagoya-sakura-dori',
    widthM: 22,
    speedMps: 14,
    waypoints: [
      [35.1709, 136.8805],
      [35.1715, 136.8940],
      [35.1704, 136.9085],
    ],
  },
  // Sapporo Ekimae-dori & Odori
  {
    id: 'sapporo-ekimae-dori',
    widthM: 20,
    speedMps: 13,
    waypoints: [
      [43.0686, 141.3510],
      [43.0604, 141.3534],
      [43.0535, 141.3548],
    ],
  },
  // Fukuoka Watanabe-dori / Urban Expressway
  {
    id: 'fukuoka-urban-exp',
    widthM: 18,
    speedMps: 15,
    waypoints: [
      [33.5955, 130.3515],
      [33.5916, 130.3985],
      [33.5900, 130.4210],
    ],
  },
  // Sendai Jozenji-dori & Aoba-dori (zelkova & station boulevards)
  {
    id: 'sendai-jozenji-dori',
    widthM: 22,
    speedMps: 13,
    waypoints: [
      [38.2636, 140.8618],
      [38.2660, 140.8712],
      [38.2678, 140.8796],
    ],
  },
  {
    id: 'sendai-aoba-dori',
    widthM: 24,
    speedMps: 13.5,
    waypoints: [
      [38.2584, 140.8648],
      [38.2602, 140.8732],
      [38.2602, 140.8818],
    ],
  },
  // Hakodate Bayfront / Motomachi – Station – Goryokaku approach
  {
    id: 'hakodate-bayfront-motomachi',
    widthM: 16,
    speedMps: 12.5,
    waypoints: [
      [41.7662, 140.7172],
      [41.7634, 140.7198],
      [41.7738, 140.7265],
      [41.7865, 140.7420],
    ],
  },
  // Naha Kokusai-dori & Shuri approach
  {
    id: 'naha-kokusai-dori',
    widthM: 16,
    speedMps: 11.5,
    waypoints: [
      [26.2126, 127.6792],
      [26.2156, 127.6884],
      [26.2172, 127.6946],
    ],
  },
  {
    id: 'naha-shuri-approach',
    widthM: 15,
    speedMps: 12,
    waypoints: [
      [26.2176, 127.6962],
      [26.2202, 127.7095],
      [26.2178, 127.7168],
    ],
  },
  // Hiroshima Heiwa-odori (100-Metre Peace Boulevard along Peace Memorial Park)
  {
    id: 'hiroshima-heiwa-odori',
    widthM: 24,
    speedMps: 14,
    waypoints: [
      [34.3892, 132.4390],
      [34.3898, 132.4525],
      [34.3886, 132.4655],
      [34.3865, 132.4730],
    ],
  },
  // Asakusa Kaminarimon-dori & Edo-dori riverside arterial
  {
    id: 'asakusa-kaminarimon-edo-dori',
    widthM: 18,
    speedMps: 12.5,
    waypoints: [
      [35.7110, 139.7905],
      [35.7107, 139.7964],
      [35.7106, 139.7986],
      [35.7148, 139.8002],
    ],
  },
  // Kanazawa Hyakumangoku-dori skirting Kanazawa Castle & Kenrokuen
  {
    id: 'kanazawa-hyakumangoku-dori',
    widthM: 18,
    speedMps: 13,
    waypoints: [
      [36.5716, 136.6555],
      [36.5635, 136.6538],
      [36.5612, 136.6602],
      [36.5648, 136.6645],
    ],
  },
  // Matsuyama Okaido / Katsuyama-dori to Dogo Onsen
  {
    id: 'matsuyama-okaido-dogo',
    widthM: 17,
    speedMps: 12.5,
    waypoints: [
      [33.8394, 132.7640],
      [33.8408, 132.7706],
      [33.8414, 132.7768],
      [33.8492, 132.7852],
    ],
  },
  // Kagoshima Waterfront Boulevard facing Sakurajima across Kinko Bay
  {
    id: 'kagoshima-waterfront-blvd',
    widthM: 20,
    speedMps: 14.5,
    waypoints: [
      [31.6085, 130.5685],
      [31.5950, 130.5638],
      [31.5882, 130.5618],
      [31.5788, 130.5608],
    ],
  },
]);

export const NATIONWIDE_PARK_ZONES: readonly NationwideParkSpec[] = Object.freeze([
  // Greater Tokyo & Yokohama
  { id: 'tokyo-imperial-palace', name: 'Imperial Palace', lat: 35.6852, lon: 139.7528, radiusM: 600, biome: 'broadleaf', treeCount: 340, cherryShare: 0.22, mapleBoost: 0.30 },
  { id: 'tokyo-yoyogi-meiji', name: 'Yoyogi & Meiji Jingu', lat: 35.6745, lon: 139.6968, radiusM: 540, biome: 'honshu-cedar', treeCount: 340, cherryShare: 0.16, mapleBoost: 0.22 },
  { id: 'tokyo-shinjuku-gyoen', name: 'Shinjuku Gyoen', lat: 35.6852, lon: 139.7100, radiusM: 350, biome: 'broadleaf', treeCount: 220, cherryShare: 0.45, mapleBoost: 0.38 },
  { id: 'tokyo-ueno-park', name: 'Ueno Park', lat: 35.7148, lon: 139.7730, radiusM: 340, biome: 'broadleaf', treeCount: 210, cherryShare: 0.48, mapleBoost: 0.28 },
  { id: 'tokyo-shiba-park', name: 'Shiba Park', lat: 35.6566, lon: 139.7488, radiusM: 220, biome: 'broadleaf', treeCount: 110, cherryShare: 0.26, mapleBoost: 0.25 },
  { id: 'tokyo-odaiba-shiokaze', name: 'Odaiba Marine & Shiokaze Park', lat: 35.6272, lon: 139.7728, radiusM: 300, biome: 'broadleaf', treeCount: 150, cherryShare: 0.22, mapleBoost: 0.20 },
  { id: 'tokyo-kasai-rinkai', name: 'Kasai Rinkai Park', lat: 35.6425, lon: 139.8602, radiusM: 520, biome: 'broadleaf', treeCount: 260, cherryShare: 0.25, mapleBoost: 0.20 },
  { id: 'tokyo-inokashira', name: 'Inokashira Park', lat: 35.6998, lon: 139.5742, radiusM: 380, biome: 'broadleaf', treeCount: 240, cherryShare: 0.45, mapleBoost: 0.35 },
  { id: 'tokyo-meiji-aoyama', name: 'Meiji Jingu Gaien & Aoyama Corridor', lat: 35.6765, lon: 139.7212, radiusM: 360, biome: 'broadleaf', treeCount: 210, cherryShare: 0.30, mapleBoost: 0.45 },
  { id: 'tokyo-sumida-park', name: 'Sumida Park Riverbank', lat: 35.7145, lon: 139.8058, radiusM: 260, biome: 'broadleaf', treeCount: 160, cherryShare: 0.62, mapleBoost: 0.20 },
  { id: 'asakusa-sumida', name: 'Asakusa Sumida Park Sakura', lat: 35.7138, lon: 139.7995, radiusM: 240, biome: 'broadleaf', treeCount: 170, cherryShare: 0.85, mapleBoost: 0.22 },
  { id: 'yokohama-yamashita', name: 'Yamashita & Harbor View', lat: 35.4425, lon: 139.6515, radiusM: 280, biome: 'broadleaf', treeCount: 140, cherryShare: 0.22, mapleBoost: 0.20 },

  // Hokkaido (Sapporo & Hakodate)
  { id: 'sapporo-odori-park', name: 'Odori Park', lat: 43.0598, lon: 141.3475, radiusM: 460, biome: 'hokkaido-conifer', treeCount: 240, cherryShare: 0.12, mapleBoost: 0.24 },
  { id: 'sapporo-maruyama', name: 'Maruyama Foothills', lat: 43.0545, lon: 141.3160, radiusM: 520, biome: 'hokkaido-conifer', treeCount: 280, cherryShare: 0.08, mapleBoost: 0.22 },
  { id: 'sapporo-nakajima-park', name: 'Nakajima Park', lat: 43.0458, lon: 141.3545, radiusM: 310, biome: 'hokkaido-conifer', treeCount: 180, cherryShare: 0.22, mapleBoost: 0.40 },
  { id: 'sapporo-hokudai-grove', name: 'Hokkaido University Campus Grove', lat: 43.0748, lon: 141.3418, radiusM: 440, biome: 'broadleaf', treeCount: 240, cherryShare: 0.14, mapleBoost: 0.48 },
  { id: 'hakodate-goryokaku', name: 'Hakodate Goryokaku Park', lat: 41.7969, lon: 140.7569, radiusM: 340, biome: 'broadleaf', treeCount: 210, cherryShare: 0.90, mapleBoost: 0.22 },
  { id: 'hakodate-mt-slopes', name: 'Mt. Hakodate Slopes', lat: 41.7590, lon: 140.7040, radiusM: 620, biome: 'hokkaido-conifer', treeCount: 300, cherryShare: 0.10, mapleBoost: 0.35 },

  // Tohoku (Sendai)
  { id: 'sendai-aoba-hirose', name: 'Aoba Castle & Hirose Gorge', lat: 38.2525, lon: 140.8555, radiusM: 520, biome: 'honshu-cedar', treeCount: 260, cherryShare: 0.20, mapleBoost: 0.45 },
  { id: 'sendai-jozenji-nishikoen', name: 'Jozenji-dori & Nishi Park', lat: 38.2645, lon: 140.8665, radiusM: 340, biome: 'broadleaf', treeCount: 200, cherryShare: 0.35, mapleBoost: 0.42 },

  // Chubu & Hokuriku (Nagoya, Kanazawa, Shirakawa-go, Matsumoto & Mt. Fuji)
  { id: 'nagoya-castle-park', name: 'Nagoya Castle & Meijo Park', lat: 35.1885, lon: 136.9005, radiusM: 430, biome: 'broadleaf', treeCount: 240, cherryShare: 0.36, mapleBoost: 0.28 },
  { id: 'nagoya-higashiyama', name: 'Higashiyama Park & Woodland', lat: 35.1578, lon: 136.9815, radiusM: 640, biome: 'broadleaf', treeCount: 320, cherryShare: 0.30, mapleBoost: 0.55 },
  { id: 'kanazawa-kenrokuen', name: 'Kanazawa Kenrokuen & Castle Park', lat: 36.5621, lon: 136.6626, radiusM: 460, biome: 'broadleaf', treeCount: 280, cherryShare: 0.38, mapleBoost: 0.52 },
  { id: 'shirakawago-valley', name: 'Shirakawa-go Valley Cedar & Maple Slopes', lat: 36.2568, lon: 136.9066, radiusM: 560, biome: 'honshu-cedar', treeCount: 300, cherryShare: 0.16, mapleBoost: 0.70 },
  { id: 'matsumoto-castle-moat', name: 'Matsumoto Castle Sakura Moat', lat: 36.2387, lon: 137.9689, radiusM: 320, biome: 'broadleaf', treeCount: 210, cherryShare: 0.75, mapleBoost: 0.35 },
  { id: 'fuji-arakurayama', name: 'Arakurayama & Mt. Fuji Foothills', lat: 35.5010, lon: 138.8010, radiusM: 480, biome: 'broadleaf', treeCount: 460, cherryShare: 0.55, mapleBoost: 0.72 },
  { id: 'fuji-kawaguchiko-foothills', name: 'Kawaguchiko Foothills', lat: 35.4750, lon: 138.7650, radiusM: 760, biome: 'honshu-cedar', treeCount: 320, cherryShare: 0.22, mapleBoost: 0.48 },

  // Chugoku & Shikoku (Hiroshima, Miyajima & Matsuyama)
  { id: 'hiroshima-peace-park', name: 'Hiroshima Peace Memorial Park', lat: 34.3926, lon: 132.4525, radiusM: 260, biome: 'broadleaf', treeCount: 150, cherryShare: 0.42, mapleBoost: 0.25 },
  { id: 'hiroshima-hijiyama', name: 'Hiroshima Hijiyama Park', lat: 34.3852, lon: 132.4730, radiusM: 380, biome: 'broadleaf', treeCount: 220, cherryShare: 0.50, mapleBoost: 0.30 },
  { id: 'miyajima-misen', name: 'Miyajima Mt. Misen & Momijidani', lat: 34.2940, lon: 132.3235, radiusM: 580, biome: 'broadleaf', treeCount: 290, cherryShare: 0.15, mapleBoost: 0.85 },
  { id: 'matsuyama-shiroyama', name: 'Matsuyama Castle Hill', lat: 33.8455, lon: 132.7656, radiusM: 440, biome: 'broadleaf', treeCount: 250, cherryShare: 0.42, mapleBoost: 0.32 },
  { id: 'dogo-park', name: 'Matsuyama Dogo Park Sakura', lat: 33.8482, lon: 132.7854, radiusM: 280, biome: 'broadleaf', treeCount: 190, cherryShare: 0.80, mapleBoost: 0.30 },

  // Kyushu & Okinawa (Fukuoka, Kagoshima & Naha)
  { id: 'fukuoka-ohori-maizuru', name: 'Ohori & Maizuru Park', lat: 33.5860, lon: 130.3790, radiusM: 360, biome: 'broadleaf', treeCount: 210, cherryShare: 0.38, mapleBoost: 0.26 },
  { id: 'fukuoka-nishi-maizuru', name: 'Nishi Park & Maizuru Ridge', lat: 33.5998, lon: 130.3752, radiusM: 300, biome: 'broadleaf', treeCount: 170, cherryShare: 0.52, mapleBoost: 0.28 },
  { id: 'fukuoka-nokonoshima', name: 'Nokonoshima Island Hills', lat: 33.6195, lon: 130.3020, radiusM: 580, biome: 'broadleaf', treeCount: 260, cherryShare: 0.32, mapleBoost: 0.30 },
  { id: 'kagoshima-shiroyama', name: 'Kagoshima Shiroyama', lat: 31.6015, lon: 130.5515, radiusM: 480, biome: 'broadleaf', treeCount: 260, cherryShare: 0.20, mapleBoost: 0.25 },
  { id: 'sakurajima-shore', name: 'Sakurajima Shore & Volcano Foothills', lat: 31.5912, lon: 130.6068, radiusM: 520, biome: 'broadleaf', treeCount: 260, cherryShare: 0.18, mapleBoost: 0.28 },
  { id: 'okinawa-shuri-hills', name: 'Shuri Castle Hills & Sueyoshi', lat: 26.2215, lon: 127.7165, radiusM: 440, biome: 'okinawa-palm', treeCount: 260, cherryShare: 0.0, mapleBoost: 0.0 },
  { id: 'okinawa-yogi-shikinaen', name: 'Naha Yogi Park & Shikinaen Garden', lat: 26.2055, lon: 127.7095, radiusM: 420, biome: 'okinawa-palm', treeCount: 230, cherryShare: 0.0, mapleBoost: 0.0 },
  { id: 'hakone-ashi', name: 'Lake Ashi Shrine Pines', lat: 35.2051, lon: 139.0262, radiusM: 185, biome: 'honshu-cedar', treeCount: 126, cherryShare: 0.09, mapleBoost: 0.38 },
  // Wave 3 iconic photography groves
  { id: 'kamakura-kotokuin-hills', name: 'Kamakura Kotoku-in Cedar & Sakura Hills', lat: 35.3182, lon: 139.5355, radiusM: 380, biome: 'honshu-cedar', treeCount: 240, cherryShare: 0.34, mapleBoost: 0.55 },
  { id: 'nikko-toshogu-cedars', name: 'Nikko Toshogu Ancient Cedar Sanctuary', lat: 36.7595, lon: 139.5988, radiusM: 520, biome: 'honshu-cedar', treeCount: 340, cherryShare: 0.14, mapleBoost: 0.72 },
  { id: 'ise-naiku-forest', name: 'Ise Jingu Naiku Sacred Cedar Forest', lat: 34.4562, lon: 136.7305, radiusM: 560, biome: 'honshu-cedar', treeCount: 360, cherryShare: 0.12, mapleBoost: 0.42 },
  { id: 'izumo-taisha-pines', name: 'Izumo Taisha Pine Sanctuary', lat: 35.4038, lon: 132.6855, radiusM: 440, biome: 'honshu-cedar', treeCount: 260, cherryShare: 0.18, mapleBoost: 0.35 },
  { id: 'kumamoto-castle-sakura', name: 'Kumamoto Castle Sakura Park', lat: 32.8062, lon: 130.7058, radiusM: 420, biome: 'broadleaf', treeCount: 280, cherryShare: 0.72, mapleBoost: 0.30 },
  { id: 'ginzan-canyon-forest', name: 'Ginzan Onsen Valley Slopes', lat: 38.5712, lon: 140.5318, radiusM: 480, biome: 'honshu-cedar', treeCount: 300, cherryShare: 0.16, mapleBoost: 0.78 },
  // Wave 4 iconic photography groves
  { id: 'matsushima-coastal-pines', name: 'Matsushima Bay Coastal Pines', lat: 38.3712, lon: 141.0622, radiusM: 460, biome: 'honshu-cedar', treeCount: 280, cherryShare: 0.18, mapleBoost: 0.42 },
  { id: 'hirosaki-sakura-park', name: 'Hirosaki Castle Park Sakura Grove', lat: 40.6075, lon: 140.4640, radiusM: 420, biome: 'broadleaf', treeCount: 340, cherryShare: 0.92, mapleBoost: 0.36 },
  { id: 'biei-shirogane-birches', name: 'Biei Shirogane Birch & Spruce Forest', lat: 43.4940, lon: 142.6155, radiusM: 540, biome: 'hokkaido-conifer', treeCount: 340, cherryShare: 0.04, mapleBoost: 0.58 },
  { id: 'kamikochi-azusa-larches', name: 'Kamikochi Azusa River Larch Valley', lat: 36.2505, lon: 137.6388, radiusM: 580, biome: 'honshu-cedar', treeCount: 360, cherryShare: 0.05, mapleBoost: 0.82 },
  { id: 'nachi-kumano-cedars', name: 'Nachi Kumano Ancient Cedar Gorge', lat: 33.6762, lon: 135.8882, radiusM: 580, biome: 'honshu-cedar', treeCount: 380, cherryShare: 0.10, mapleBoost: 0.38 },
  { id: 'takachiho-gorge-woods', name: 'Takachiho Basalt Gorge Maple & Cedar Forest', lat: 32.7018, lon: 131.3008, radiusM: 460, biome: 'broadleaf', treeCount: 280, cherryShare: 0.14, mapleBoost: 0.76 },
]);

/* ---------- Constants & Precomputed Polyline Structures ---------- */

const TRAFFIC_RADIUS_M = 3_000;
const CORRIDOR_ACTIVE_RADIUS_M = 35_000;
const HARBOR_ACTIVE_RADIUS_M = 35_000;
const PARK_ACTIVE_RADIUS_M = 12_500;
const STREET_TREE_RADIUS_M = 2_600;
const STREET_TREE_MIN_ROAD_WIDTH_M = 9.5;
const FOOTHILL_CELL_M = 110;
const FOOTHILL_GEN_RADIUS_M = 3_400;
const CLUSTER_REBASE_M = 900;
const ANCHOR_REBASE_M = 4_000;

const TREE_MIN_GROUND_Y_M = 1.2;
const FOOTHILL_SEA_SKIP_Y_M = 1.5;
const FOOTHILL_LOWLAND_Y_M = 16.0;
const TREE_HARD_MAX_ELEV_M = 2_200;
const FOOTHILL_HARD_MAX_ELEV_M = 2_150;
const TREE_FADE_INNER_M = 2_400;
const TREE_FADE_OUTER_M = 3_400;
const PARK_FADE_INNER_M = 9_500;
const PARK_FADE_OUTER_M = 12_400;
const TREE_REBUILD_THROTTLE_S = 0.20;

const MAX_TRAFFIC_SEGMENTS = 512;
const MAX_TRAFFIC_VEHICLES = 540;
const MAX_TRAFFIC_LIGHTS = MAX_TRAFFIC_VEHICLES * 2;
const MAX_SHINKANSEN_CARS = 256;
const MAX_SHIPS = 48;
const MAX_TREES = 4_200;
const SHIBUYA_SCRAMBLE_CENTER = toLocal(35.6595, 139.7004);
const SHIBUYA_CROWD_RADIUS_M = 1_200;
const SHIBUYA_CROWD_RADIUS_SQ = SHIBUYA_CROWD_RADIUS_M * SHIBUYA_CROWD_RADIUS_M;
const MAX_SHIBUYA_PEDESTRIANS = 220;
const SHIBUYA_CYCLE_S = 24.0;
const SHIBUYA_PED_GREEN_S = 13.0;
const SHIBUYA_PHASE_OFFSET_S = 5.5; // Opens mid-scramble surge on first teleport to Shibuya
const TREE_RESEAT_PER_FRAME = 64;
const GROUND_RESEAT_EPS_M = 0.65;
const MAX_STREET_SEGS = 1_536;
const ROAD_GRID_CELL_M = 80;
const ROAD_GRID_BUCKETS = 1_024;
const ROAD_GRID_MASK = ROAD_GRID_BUCKETS - 1;
const MAX_ROAD_GRID_NODES = 4_096;
const TREE_GRID_CELL_M = 20;
const TREE_GRID_BUCKETS = 1_024;
const TREE_GRID_MASK = TREE_GRID_BUCKETS - 1;
const MAX_SORTED_ROAD_TILES = 128;
const AUDIO_TRAFFIC_PROBE_RADIUS_M = 350;
const AUDIO_TRAFFIC_PROBE_RADIUS_SQ = AUDIO_TRAFFIC_PROBE_RADIUS_M * AUDIO_TRAFFIC_PROBE_RADIUS_M;
const AUDIO_TRAFFIC_INV_RADIUS_SQ = 1 / AUDIO_TRAFFIC_PROBE_RADIUS_SQ;
const AUDIO_TRAFFIC_FLOW_SCALE = 0.12;

interface TreeTierBudget {
  readonly totalCap: number;
  readonly parkDensity: number;
  readonly parkMax: number;
  readonly streetSpacingM: number;
  readonly streetMax: number;
  readonly foothillMax: number;
  readonly maxPerCell: number;
  readonly fadeInnerM: number;
  readonly fadeOuterM: number;
}

const TREE_TIER_BUDGETS: readonly TreeTierBudget[] = Object.freeze([
  // Tier 0: ultra-light mobile (<= 520 trees -> < 25k tris, < 0.2 MB VBO)
  { totalCap: 520, parkDensity: 0.24, parkMax: 300, streetSpacingM: 44, streetMax: 120, foothillMax: 240, maxPerCell: 1, fadeInnerM: 1_300, fadeOuterM: 1_950 },
  // Tier 1: <= 1,800 trees
  { totalCap: 1_800, parkDensity: 0.50, parkMax: 1_000, streetSpacingM: 40, streetMax: 420, foothillMax: 900, maxPerCell: 2, fadeInnerM: 1_850, fadeOuterM: 2_650 },
  // Tier 2: <= 2,800 trees
  { totalCap: 2_800, parkDensity: 0.75, parkMax: 1_500, streetSpacingM: 36, streetMax: 650, foothillMax: 1_400, maxPerCell: 2, fadeInnerM: 2_150, fadeOuterM: 3_100 },
  // Tier 3: <= 4,200 trees
  { totalCap: 4_200, parkDensity: 1.00, parkMax: 2_200, streetSpacingM: 32, streetMax: 950, foothillMax: 2_000, maxPerCell: 3, fadeInnerM: TREE_FADE_INNER_M, fadeOuterM: TREE_FADE_OUTER_M },
  // Tier 4: <= 4,200 trees
  { totalCap: 4_200, parkDensity: 1.00, parkMax: 2_200, streetSpacingM: 32, streetMax: 950, foothillMax: 2_000, maxPerCell: 3, fadeInnerM: TREE_FADE_INNER_M, fadeOuterM: TREE_FADE_OUTER_M },
]);

const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);

function smoothstep01(t: number): number {
  return t * t * (3 - 2 * t);
}

function hashCellBucket(cx: number, cz: number, mask: number): number {
  let h = Math.imul((cx | 0) ^ 0x9e3779b9, 2654435761);
  h = Math.imul(h ^ (cz | 0), 2246822507);
  return (h ^ (h >>> 16)) & mask;
}

function valueNoise2D(x: number, z: number, seed: number): number {
  const ix = Math.floor(x);
  const iz = Math.floor(z);
  const fx = smoothstep01(x - ix);
  const fz = smoothstep01(z - iz);
  const a = deterministicHash01(ix, iz, seed);
  const b = deterministicHash01(ix + 1, iz, seed);
  const c = deterministicHash01(ix, iz + 1, seed);
  const d = deterministicHash01(ix + 1, iz + 1, seed);
  const ab = a + (b - a) * fx;
  const cd = c + (d - c) * fx;
  return ab + (cd - ab) * fz;
}

/** Multi-scale organic grove/clearing clustering field in `[0, 1]` (zero GC). */
function sampleGroveField(wx: number, wz: number): number {
  const macro = valueNoise2D(wx * (1 / 480), wz * (1 / 480), 401);
  const detail = valueNoise2D(wx * (1 / 190), wz * (1 / 190), 809);
  return macro * 0.65 + detail * 0.35;
}

function distSqPointToSegment(
  px: number, pz: number,
  ax: number, az: number,
  bx: number, bz: number,
): number {
  const vx = bx - ax;
  const vz = bz - az;
  const lenSq = vx * vx + vz * vz;
  if (lenSq <= 1e-6) {
    const dx = px - ax;
    const dz = pz - az;
    return dx * dx + dz * dz;
  }
  let t = ((px - ax) * vx + (pz - az) * vz) / lenSq;
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  const cx = ax + vx * t;
  const cz = az + vz * t;
  const dx = px - cx;
  const dz = pz - cz;
  return dx * dx + dz * dz;
}

/**
 * Pure seasonal treeline ceiling matching `nationwide-ground.ts` continuous alpine snowline:
 * falls back to `2600 m` when seasonal weights are near-zero (May / fresh env), capped by
 * `Math.min(hardCapM, alpineSnowline - 350)`.
 */
function computeMaxTreeElevationM(env: SceneEnv, hardCapM = TREE_HARD_MAX_ELEV_M): number {
  const snow = Math.max(0, Number.isFinite(env.uSnow?.value) ? env.uSnow.value : 0);
  const spring = Math.max(0, Number.isFinite(env.uSpring?.value) ? env.uSpring.value : 0);
  const autumn = Math.max(0, Number.isFinite(env.uAutumn?.value) ? env.uAutumn.value : 0);
  const summer = Math.max(0, Number.isFinite(env.uSummer?.value) ? env.uSummer.value : 0);
  const rawSum = snow + spring + autumn + summer;
  const alpineSnowline =
    rawSum < 0.01
      ? 2600
      : (snow * 1800 + spring * 2150 + autumn * 2650 + summer * 3200) / rawSum;
  return Math.min(hardCapM, alpineSnowline - 350);
}

/** Precomputed center-outward cell offsets `(dx, dz)` within `FOOTHILL_GEN_RADIUS_M` so tier caps fill radially. */
const FOOTHILL_CELL_OFFSETS: Int8Array = (() => {
  const maxStep = Math.ceil((FOOTHILL_GEN_RADIUS_M + FOOTHILL_CELL_M) / FOOTHILL_CELL_M);
  const maxStepSq = maxStep * maxStep;
  const list: { dx: number; dz: number; d2: number }[] = [];
  for (let dz = -maxStep; dz <= maxStep; dz++) {
    for (let dx = -maxStep; dx <= maxStep; dx++) {
      const d2 = dx * dx + dz * dz;
      if (d2 <= maxStepSq) list.push({ dx, dz, d2 });
    }
  }
  list.sort((a, b) => a.d2 - b.d2);
  const packed = new Int8Array(list.length * 2);
  for (let i = 0; i < list.length; i++) {
    packed[i * 2] = list[i].dx;
    packed[i * 2 + 1] = list[i].dz;
  }
  return packed;
})();

interface CompiledCorridor {
  readonly spec: ShinkansenCorridorSpec;
  readonly centerWx: number;
  readonly centerWz: number;
  readonly boundR: number;
  readonly ptsX: Float64Array;
  readonly ptsZ: Float64Array;
  readonly cumLen: Float64Array;
  readonly totalLen: number;
  readonly liveryId: number;
  readonly isShinkansen: boolean;
  readonly carLenM: number;
  readonly carPitchM: number;
  readonly bodyScale: number;
  readonly fixedDeckY: number; // NaN when groundAt / viaduct height should be sampled
  readonly fixedDeckCamberM: number;
  readonly viaductDistance: number;
}

interface CompiledHarborLane {
  readonly spec: HarborLaneSpec;
  readonly centerWx: number;
  readonly centerWz: number;
  readonly boundR: number;
  readonly ptsX: Float64Array;
  readonly ptsZ: Float64Array;
  readonly cumLen: Float64Array;
  readonly totalLen: number;
}

interface CompiledGuaranteedRoad {
  readonly spec: GuaranteedRoadSpec;
  readonly centerWx: number;
  readonly centerWz: number;
  readonly boundR: number;
  readonly ptsX: Float64Array;
  readonly ptsZ: Float64Array;
  readonly fixedY: Float32Array; // NaN when groundAt should be sampled
}

interface CompiledPark {
  readonly spec: NationwideParkSpec;
  readonly wx: number;
  readonly wz: number;
  readonly biomeId: number;
  /** Pre-generated deterministic tree offsets & styling in flat typed arrays (zero alloc on activate). */
  readonly treeWx: Float64Array;
  readonly treeWz: Float64Array;
  readonly treeRadius: Float32Array;
  readonly treeHeight: Float32Array;
  readonly treeBiome: Float32Array;
  readonly treeTintR: Float32Array;
  readonly treeTintG: Float32Array;
  readonly treeTintB: Float32Array;
  readonly treeSeason: Float32Array;
  readonly count: number;
}

function biomeToId(b: ParkBiome): number {
  switch (b) {
    case 'broadleaf': return 0;
    case 'hokkaido-conifer': return 1;
    case 'honshu-cedar': return 2;
    case 'okinawa-palm': return 3;
  }
}

function compilePolylineData(waypoints: readonly (readonly [number, number, ...unknown[]])[]): {
  centerWx: number;
  centerWz: number;
  boundR: number;
  ptsX: Float64Array;
  ptsZ: Float64Array;
  cumLen: Float64Array;
  totalLen: number;
} {
  const n = waypoints.length;
  const ptsX = new Float64Array(n);
  const ptsZ = new Float64Array(n);
  const cumLen = new Float64Array(n);
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;

  for (let i = 0; i < n; i++) {
    const lp = toLocal(waypoints[i][0], waypoints[i][1]);
    ptsX[i] = lp.x;
    ptsZ[i] = lp.z;
    if (lp.x < minX) minX = lp.x;
    if (lp.x > maxX) maxX = lp.x;
    if (lp.z < minZ) minZ = lp.z;
    if (lp.z > maxZ) maxZ = lp.z;
    if (i > 0) {
      cumLen[i] = cumLen[i - 1] + Math.hypot(ptsX[i] - ptsX[i - 1], ptsZ[i] - ptsZ[i - 1]);
    }
  }
  const centerWx = (minX + maxX) * 0.5;
  const centerWz = (minZ + maxZ) * 0.5;
  const boundR = Math.hypot((maxX - minX) * 0.5, (maxZ - minZ) * 0.5);
  return { centerWx, centerWz, boundR, ptsX, ptsZ, cumLen, totalLen: cumLen[n - 1] || 1 };
}

// Precompute static landmark exclusion circles (primary + optional span exclusionPoints) once
const LANDMARK_EXCLUSIONS: readonly { wx: number; wz: number; rSq: number }[] = (() => {
  const out: { wx: number; wz: number; rSq: number }[] = [];
  for (let i = 0; i < NATIONWIDE_LANDMARK_SPECS.length; i++) {
    const s = NATIONWIDE_LANDMARK_SPECS[i];
    const r = s.exclusionRadiusM + 10;
    out.push({ wx: s.wx, wz: s.wz, rSq: r * r });
    const pts = (s as { exclusionPoints?: readonly { lat: number; lon: number; radiusM: number }[] }).exclusionPoints;
    if (Array.isArray(pts)) {
      for (let j = 0; j < pts.length; j++) {
        const pt = pts[j];
        const lp = toLocal(pt.lat, pt.lon);
        const pr = pt.radiusM + 8;
        out.push({ wx: lp.x, wz: lp.z, rSq: pr * pr });
      }
    }
  }
  // Protect the two camera approaches and a narrowing slice of the summit
  // sightline from park, roadside and procedural foothill trees alike.
  const summit = toLocal(35.360626, 138.727363);
  for (const spec of NATIONWIDE_LANDMARK_SPECS) {
    if (spec.id !== 'chureito-pagoda' && spec.id !== 'hakone-heiwa-torii') continue;
    const dx = summit.x - spec.wx, dz = summit.z - spec.wz;
    const length = Math.hypot(dx, dz);
    for (let d = -40; d <= 180; d += 32) {
      const radius = d < 0 ? 22 : 32;
      out.push({ wx: spec.wx + d * dx / length, wz: spec.wz + d * dz / length, rSq: radius * radius });
    }
  }
  return out;
})();

function isInsideLandmarkExclusion(wx: number, wz: number): boolean {
  for (let i = 0; i < LANDMARK_EXCLUSIONS.length; i++) {
    const e = LANDMARK_EXCLUSIONS[i];
    const dx = wx - e.wx;
    const dz = wz - e.wz;
    if (dx * dx + dz * dz <= e.rSq) return true;
  }
  return false;
}

function railLiveryToId(livery: ShinkansenLivery): number {
  switch (livery) {
    case 'n700s': return 0;
    case 'e5': return 1;
    case 'yamanote': return 2;
    case 'yurikamome': return 3;
  }
}

const FUJI_VIADUCT = toLocal(35.1456, 138.7274);
const COMPILED_CORRIDORS: readonly CompiledCorridor[] = SHINKANSEN_CORRIDORS.map((spec) => {
  const poly = compilePolylineData(spec.waypoints);
  const isShinkansen = spec.livery === 'n700s' || spec.livery === 'e5';
  const carLenM = spec.livery === 'yurikamome' ? 10.5 : spec.livery === 'yamanote' ? 18.0 : 24.0;
  const carPitchM = spec.livery === 'yurikamome' ? 11.2 : spec.livery === 'yamanote' ? 19.0 : 25.0;
  const bodyScale = spec.livery === 'yurikamome' ? 0.82 : 1.0;
  const fixedDeckY = typeof spec.fixedDeckY === 'number' && Number.isFinite(spec.fixedDeckY) ? spec.fixedDeckY : NaN;
  const fixedDeckCamberM = typeof spec.fixedDeckCamberM === 'number' && Number.isFinite(spec.fixedDeckCamberM) ? spec.fixedDeckCamberM : 0;
  return {
    spec,
    ...poly,
    liveryId: railLiveryToId(spec.livery),
    isShinkansen,
    carLenM,
    carPitchM,
    bodyScale,
    fixedDeckY,
    fixedDeckCamberM,
    viaductDistance: poly.cumLen[poly.ptsX.indexOf(FUJI_VIADUCT.x)] ?? -1,
  };
});

const COMPILED_HARBOR_LANES: readonly CompiledHarborLane[] = HARBOR_LANES.map((spec) => {
  const poly = compilePolylineData(spec.waypoints);
  return { spec, ...poly };
});

const COMPILED_GUARANTEED_ROADS: readonly CompiledGuaranteedRoad[] = GUARANTEED_TRAFFIC_ROADS.map((spec) => {
  const poly = compilePolylineData(spec.waypoints);
  const fixedY = new Float32Array(spec.waypoints.length);
  for (let i = 0; i < spec.waypoints.length; i++) {
    const fy = spec.waypoints[i][2];
    fixedY[i] = typeof fy === 'number' && Number.isFinite(fy) ? fy : NaN;
  }
  return {
    spec,
    centerWx: poly.centerWx,
    centerWz: poly.centerWz,
    boundR: poly.boundR,
    ptsX: poly.ptsX,
    ptsZ: poly.ptsZ,
    fixedY,
  };
});

const COMPILED_PARKS: readonly CompiledPark[] = NATIONWIDE_PARK_ZONES.map((spec, parkIdx) => {
  const lp = toLocal(spec.lat, spec.lon);
  const biomeId = biomeToId(spec.biome);
  const maxN = spec.treeCount;
  const wxArr = new Float64Array(maxN);
  const wzArr = new Float64Array(maxN);
  const radArr = new Float32Array(maxN);
  const hArr = new Float32Array(maxN);
  const bioArr = new Float32Array(maxN);
  const rArr = new Float32Array(maxN);
  const gArr = new Float32Array(maxN);
  const bArr = new Float32Array(maxN);
  const sArr = new Float32Array(maxN);

  let count = 0;
  for (let i = 0; i < maxN * 2 && count < maxN; i++) {
    const u1 = deterministicHash01(parkIdx * 1009 + i, 17, 3);
    const u2 = deterministicHash01(parkIdx * 1009 + i, 53, 7);
    const u3 = deterministicHash01(parkIdx * 1009 + i, 97, 13);
    const u4 = deterministicHash01(parkIdx * 1009 + i, 131, 29);

    // Uniform disk with slightly organic clustered edge
    const angle = u1 * Math.PI * 2;
    const radFrac = Math.sqrt(u2) * (0.86 + 0.14 * Math.sin(angle * 3.0 + parkIdx));
    const dist = radFrac * spec.radiusM;
    const twx = lp.x + Math.cos(angle) * dist;
    const twz = lp.z + Math.sin(angle) * dist;
    if (isInsideLandmarkExclusion(twx, twz) || inAirportClearing(twx, twz)) continue;

    // Select species variant within park
    let bId = biomeId;
    if (biomeId === 0 && u4 < 0.24) bId = spec.lat >= 41.2 ? 1 : 2; // Mix regional evergreen accents in broadleaf parks
    if (biomeId === 2 && u4 < 0.30) bId = 0; // Mix broadleaf/cherry in cedar parks
    if (biomeId === 1 && u4 < 0.22) bId = 0; // Occasional birch/broadleaf in Hokkaido parks
    if (biomeId === 3 && u4 < 0.28) bId = 0; // Subtropical banyan broadleaf beneath Okinawa palms

    let radius: number;
    let height: number;
    let cr: number;
    let cg: number;
    let cb: number;
    let seasonVal = 0;

    if (bId === 1) {
      // Hokkaido spruce/fir conifer
      radius = 3.2 + u3 * 2.4;
      height = 11.5 + u4 * 8.5;
      cr = 0.045 + u3 * 0.025;
      cg = 0.115 + u4 * 0.045;
      cb = 0.065 + u3 * 0.025;
      seasonVal = 0;
    } else if (bId === 2) {
      // Honshu cedar / pine
      radius = 3.5 + u3 * 2.6;
      height = 11.0 + u4 * 8.0;
      cr = 0.058 + u3 * 0.028;
      cg = 0.125 + u4 * 0.048;
      cb = 0.055 + u3 * 0.020;
      seasonVal = 0;
    } else if (bId === 3) {
      // Okinawa subtropical palm & banyan
      radius = 3.4 + u3 * 2.5;
      height = 9.0 + u4 * 6.5;
      cr = 0.075 + u3 * 0.035;
      cg = 0.195 + u4 * 0.065;
      cb = 0.062 + u3 * 0.025;
      seasonVal = 0;
    } else {
      // Honshu deciduous broadleaf / sakura / maple
      radius = 4.2 + u3 * 3.2;
      height = 8.5 + u4 * 6.5;
      cr = 0.082 + u3 * 0.042;
      cg = 0.168 + u4 * 0.058;
      cb = 0.056 + u3 * 0.024;
      if (u3 < spec.cherryShare) {
        seasonVal = 0.65 + 0.35 * u4; // Spring cherry blossom
      } else if (spec.mapleBoost > 0 && u4 < spec.mapleBoost) {
        seasonVal = -(0.55 + 0.45 * u3); // Autumn crimson maple
      }
    }

    wxArr[count] = twx;
    wzArr[count] = twz;
    radArr[count] = radius;
    hArr[count] = height;
    bioArr[count] = bId;
    rArr[count] = cr;
    gArr[count] = cg;
    bArr[count] = cb;
    sArr[count] = seasonVal;
    count++;
  }

  return {
    spec,
    wx: lp.x,
    wz: lp.z,
    biomeId,
    treeWx: wxArr.subarray(0, count),
    treeWz: wzArr.subarray(0, count),
    treeRadius: radArr.subarray(0, count),
    treeHeight: hArr.subarray(0, count),
    treeBiome: bioArr.subarray(0, count),
    treeTintR: rArr.subarray(0, count),
    treeTintG: gArr.subarray(0, count),
    treeTintB: bArr.subarray(0, count),
    treeSeason: sArr.subarray(0, count),
    count,
  };
});

/** Zero-GC woodland density sampler (`0..1`) for major nationwide Japanese parks & foothills. */
export function sampleNationwideParkWoodland(wx: number, wz: number): number {
  if (!Number.isFinite(wx) || !Number.isFinite(wz)) return 0;
  let best = 0;
  for (let i = 0; i < COMPILED_PARKS.length; i++) {
    const park = COMPILED_PARKS[i];
    const outer = park.spec.radiusM * 1.15;
    const dx = wx - park.wx;
    const dz = wz - park.wz;
    const d2 = dx * dx + dz * dz;
    if (d2 >= outer * outer) continue;
    const t = Math.sqrt(d2) / outer;
    const w = 1 - t * t * (3 - 2 * t);
    if (w > best) best = w;
  }
  return best;
}

/** Sample position + unit tangent along a precompiled polyline without allocating any objects. */
const _sampleOut = { x: 0, z: 0, dx: 0, dz: 1 };
function samplePolylineInto(
  ptsX: Float64Array,
  ptsZ: Float64Array,
  cumLen: Float64Array,
  totalLen: number,
  dist: number,
): void {
  const n = ptsX.length;
  if (n < 2) {
    _sampleOut.x = ptsX[0] ?? 0;
    _sampleOut.z = ptsZ[0] ?? 0;
    _sampleOut.dx = 0;
    _sampleOut.dz = 1;
    return;
  }
  const d = clamp(dist, 0, totalLen);
  let lo = 0;
  let hi = n - 2;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (cumLen[mid] <= d) lo = mid;
    else hi = mid - 1;
  }
  const segStart = cumLen[lo];
  const segLen = Math.max(1e-4, cumLen[lo + 1] - segStart);
  const t = clamp((d - segStart) / segLen, 0, 1);
  const ax = ptsX[lo];
  const az = ptsZ[lo];
  const vx = ptsX[lo + 1] - ax;
  const vz = ptsZ[lo + 1] - az;
  const invLen = 1 / Math.max(1e-4, Math.hypot(vx, vz));
  _sampleOut.x = ax + vx * t;
  _sampleOut.z = az + vz * t;
  _sampleOut.dx = vx * invLen;
  _sampleOut.dz = vz * invLen;
}

/* ---------- Unit Geometries (1 Draw Call Each) ---------- */

function pushBoxPart(
  pos: number[],
  nrm: number[],
  part: number[],
  sx: number, sy: number, sz: number,
  cx: number, cy: number, cz: number,
  partId: number,
): void {
  const box = new THREE.BoxGeometry(sx, sy, sz).toNonIndexed();
  box.translate(cx, cy, cz);
  const pAttr = box.getAttribute('position');
  const nAttr = box.getAttribute('normal');
  const pArr = pAttr.array as Float32Array;
  const nArr = nAttr.array as Float32Array;
  for (let i = 0; i < pArr.length; i++) pos.push(pArr[i]);
  for (let i = 0; i < nArr.length; i++) nrm.push(nArr[i]);
  for (let i = 0; i < pAttr.count; i++) part.push(partId);
  box.dispose();
}

/** Unit Shinkansen car box: local X = width (3.38 m), Y = height (3.65 m, base at 0), Z = normalized [-0.5..0.5]. */
function createShinkansenCarUnitGeometry(): THREE.BufferGeometry {
  const box = new THREE.BoxGeometry(3.38, 3.65, 1.0, 1, 1, 10).toNonIndexed();
  box.translate(0, 1.825, 0);
  return box;
}

/**
 * Single merged Option-B voxel harbor ferry/vessel geometry with integrated V-shaped bow/stern wake
 * and port-red / starboard-green / masthead-white navigation lights (all rendered in 1 draw call!).
 * Local +Z = bow (forward), +Y = up, -X = starboard, +X = port (in Y-up looking along +Z: left is +X, right is -X!).
 */
function createShipUnitGeometry(): { positions: Float32Array; normals: Float32Array; parts: Float32Array } {
  const pos: number[] = [];
  const nrm: number[] = [];
  const part: number[] = [];

  // Part 0: Lower hull + tapered bow block
  pushBoxPart(pos, nrm, part, 8.4, 3.0, 26.0, 0, 1.5, -1.0, 0);
  pushBoxPart(pos, nrm, part, 5.4, 2.8, 7.5, 0, 1.6, 15.2, 0);
  pushBoxPart(pos, nrm, part, 2.8, 2.4, 3.5, 0, 1.7, 20.2, 0);

  // Part 1: White passenger ferry superstructure & bridge deck
  pushBoxPart(pos, nrm, part, 7.4, 3.6, 18.5, 0, 4.8, -1.5, 1);
  pushBoxPart(pos, nrm, part, 6.2, 2.6, 10.5, 0, 7.9, 1.0, 1);

  // Part 2: Funnel & radar mast
  pushBoxPart(pos, nrm, part, 2.2, 3.4, 3.2, 0, 10.6, -3.2, 2);
  pushBoxPart(pos, nrm, part, 0.7, 3.2, 0.7, 0, 10.8, 4.2, 2);

  // Part 4: Port (left, +X) red navigation light voxel
  pushBoxPart(pos, nrm, part, 1.1, 1.1, 1.1, 3.4, 8.6, 5.2, 4);
  // Part 5: Starboard (right, -X) green navigation light voxel
  pushBoxPart(pos, nrm, part, 1.1, 1.1, 1.1, -3.4, 8.6, 5.2, 5);
  // Part 6: Masthead & stern white navigation light voxels
  pushBoxPart(pos, nrm, part, 1.1, 1.1, 1.1, 0, 12.8, 4.2, 6);
  pushBoxPart(pos, nrm, part, 1.0, 1.0, 1.0, 0, 4.4, -14.2, 6);

  // Part 3: Flat V-shaped foam bow/stern wake plane right on the water surface (+Y CCW upward)
  // Two triangles forming a wide trailing wake behind bow (+21) to stern wake (-54)
  const wy = 0.24;
  const wakeQuads: readonly [number, number, number, number, number, number, number, number][] = [
    // Left (+X) V-wake arm
    [0.0, 21.5, 1.8, 17.5, 17.5, -52.0, 6.5, -52.0],
    // Right (-X) V-wake arm
    [-1.8, 17.5, 0.0, 21.5, -6.5, -52.0, -17.5, -52.0],
    // Center stern prop wash
    [-3.2, -13.5, 3.2, -13.5, 5.8, -46.0, -5.8, -46.0],
  ];
  for (let q = 0; q < wakeQuads.length; q++) {
    const [x0, z0, x1, z1, x2, z2, x3, z3] = wakeQuads[q];
    // Ensure strictly +Y upward CCW winding in right-handed Y-up
    const pushTri = (ax: number, az: number, bx: number, bz: number, cx: number, cz: number) => {
      const crossY = (bz - az) * (cx - ax) - (bx - ax) * (cz - az);
      if (crossY > 0) {
        pos.push(ax, wy, az, bx, wy, bz, cx, wy, cz);
      } else {
        pos.push(ax, wy, az, cx, wy, cz, bx, wy, bz);
      }
      nrm.push(0, 1, 0, 0, 1, 0, 0, 1, 0);
      part.push(3, 3, 3);
    };
    pushTri(x0, z0, x1, z1, x2, z2);
    pushTri(x0, z0, x2, z2, x3, z3);
  }

  return {
    positions: new Float32Array(pos),
    normals: new Float32Array(nrm),
    parts: new Float32Array(part),
  };
}

/**
 * Stylized low-poly voxel pedestrian unit geometry (3 boxes = 36 tris/person exact):
 *  - Part 0: Coat/body + legs (12 tris, feet at y = 0)
 *  - Part 1: Head (12 tris)
 *  - Part 2: Rain-reactive Tokyo umbrella canopy (12 tris, collapsed to 0 scale when dry)
 */
function createShibuyaPedestrianUnitGeometry(): {
  positions: Float32Array;
  normals: Float32Array;
  parts: Float32Array;
} {
  const pos: number[] = [];
  const nrm: number[] = [];
  const part: number[] = [];

  // Part 0: Stylized coat/torso + legs (0.56 × 1.24 × 0.36 m, base at y = 0)
  pushBoxPart(pos, nrm, part, 0.56, 1.24, 0.36, 0, 0.62, 0, 0);
  // Part 1: Head (0.34 m cube centered at y = 1.44 m)
  pushBoxPart(pos, nrm, part, 0.34, 0.34, 0.34, 0, 1.44, 0, 1);
  // Part 2: Tokyo umbrella canopy (1.18 × 0.14 × 1.18 m, hovering slightly forward above head)
  pushBoxPart(pos, nrm, part, 1.18, 0.14, 1.18, 0, 1.88, 0.06, 2);

  return {
    positions: new Float32Array(pos),
    normals: new Float32Array(nrm),
    parts: new Float32Array(part),
  };
}

interface ShibuyaPedestrianTable {
  readonly count: number;
  readonly ax: Float32Array;
  readonly az: Float32Array;
  readonly bx: Float32Array;
  readonly bz: Float32Array;
  readonly bowX: Float32Array;
  readonly bowZ: Float32Array;
  readonly delay: Float32Array;
  readonly walkDur: Float32Array;
  readonly strideFreq: Float32Array;
  readonly phase: Float32Array;
  readonly scale: Float32Array;
  readonly seed: Float32Array;
  readonly colR: Float32Array;
  readonly colG: Float32Array;
  readonly colB: Float32Array;
}

const TOKYO_COAT_PALETTE: readonly (readonly [number, number, number])[] = Object.freeze([
  [0.08, 0.09, 0.11], // Tokyo charcoal wool coat
  [0.13, 0.14, 0.17], // Dark slate jacket
  [0.09, 0.15, 0.27], // Deep navy trench / suit
  [0.56, 0.45, 0.31], // Classic camel beige trench
  [0.68, 0.59, 0.45], // Sand khaki coat
  [0.74, 0.72, 0.68], // Cream / ivory knit & coat
  [0.24, 0.28, 0.35], // Cool steel blazer
  [0.62, 0.13, 0.16], // Shibuya crimson statement coat
  [0.16, 0.34, 0.56], // Indigo denim jacket
  [0.22, 0.31, 0.20], // Olive military parka
  [0.70, 0.49, 0.16], // Ochre / mustard sweater
  [0.68, 0.38, 0.47], // Dusty rose / sakura jacket
  [0.34, 0.13, 0.20], // Burgundy coat
  [0.12, 0.38, 0.38], // Deep teal windbreaker
]);

/**
 * Deterministic precomputed table for all 220 Shibuya Scramble pedestrians across all 5 crosswalks
 * (North, South, East, West + both arms of the iconic Diagonal X). Wait positions lie strictly on
 * the 4 open corner sidewalks clear of SHIBUYA 109, QFRONT, SW/SE towers, Hachiko greenery & lamps.
 */
const SHIBUYA_PEDESTRIANS: ShibuyaPedestrianTable = (() => {
  const count = MAX_SHIBUYA_PEDESTRIANS;
  const ax = new Float32Array(count);
  const az = new Float32Array(count);
  const bx = new Float32Array(count);
  const bz = new Float32Array(count);
  const bowX = new Float32Array(count);
  const bowZ = new Float32Array(count);
  const delay = new Float32Array(count);
  const walkDur = new Float32Array(count);
  const strideFreq = new Float32Array(count);
  const phase = new Float32Array(count);
  const scale = new Float32Array(count);
  const seed = new Float32Array(count);
  const colR = new Float32Array(count);
  const colG = new Float32Array(count);
  const colB = new Float32Array(count);

  // Avoid both corner streetlamps (±15.0, ±15.0) and pedestrian walk-signal poles (±12.5, ±12.5)
  // in the 1.25 m voxel Shibuya Scramble diorama.
  const avoidPoles = (x: number, z: number, sx: number, sz: number): [number, number] => {
    const lx = sx * 15.0;
    const lz = sz * 15.0;
    if (Math.hypot(x - lx, z - lz) < 1.15) {
      return [sx * 13.75, sz * 15.05];
    }
    const px = sx * 12.5;
    const pz = sz * 12.5;
    if (Math.hypot(x - px, z - pz) < 1.05) {
      return [sx * 13.65, sz * 13.65];
    }
    return [x, z];
  };

  // Sample an open corner sidewalk waiting slot (0=NW, 1=NE, 2=SW, 3=SE) on the 1.25 m voxel apron ([13.125..15.625])
  const sampleCornerWait = (corner: number, u1: number, u2: number): [number, number] => {
    const sx = corner === 1 || corner === 3 ? 1 : -1;
    const sz = corner === 2 || corner === 3 ? 1 : -1;
    if (corner === 3) {
      // SE (Hachiko Square): granite planter starts at 14.375 m; keep waiting apron strictly inside [13.35..14.20]
      const onWestStrip = u1 < 0.5;
      const t = onWestStrip ? u1 * 2 : (u1 - 0.5) * 2;
      const rx = onWestStrip ? 13.35 + u2 * 0.85 : 13.35 + t * 4.6;
      const rz = onWestStrip ? 13.35 + t * 4.6 : 13.35 + u2 * 0.85;
      return avoidPoles(rx, rz, 1, 1);
    }
    // NW (109), NE (QFRONT), SW (Center-Gai): open sidewalk apron [13.35..15.25] along both edges
    const rx = sx * (13.35 + u1 * 1.90);
    const rz = sz * (13.35 + u2 * 1.90);
    return avoidPoles(rx, rz, sx, sz);
  };

  // 6 crossing streams covering all 5 crosswalks:
  // 0: Diagonal X-1 (NW <-> SE, 48)
  // 1: Diagonal X-2 (NE <-> SW, 48)
  // 2: North zebra  (NW <-> NE, 31)
  // 3: South zebra  (SW <-> SE, 31)
  // 4: West zebra   (NW <-> SW, 31)
  // 5: East zebra   (NE <-> SE, 31)
  for (let i = 0; i < count; i++) {
    const u0 = deterministicHash01(i + 17, 101, 3);
    const u1 = deterministicHash01(i + 31, 211, 7);
    const u2 = deterministicHash01(i + 53, 307, 11);
    const u3 = deterministicHash01(i + 79, 409, 17);
    const u4 = deterministicHash01(i + 113, 521, 23);
    const u5 = deterministicHash01(i + 149, 641, 29);

    let stream: number;
    if (i < 48) stream = 0;
    else if (i < 96) stream = 1;
    else if (i < 127) stream = 2;
    else if (i < 158) stream = 3;
    else if (i < 189) stream = 4;
    else stream = 5;

    let cA = 0;
    let cB = 3;
    let midShiftX = 0;
    let midShiftZ = 0;
    const laneOffset = (u2 - 0.5) * 2.0; // [-1, +1]

    if (stream === 0) {
      // Diagonal X-1: NW <-> SE straight across center (0, 0)
      cA = 0;
      cB = 3;
      const spread = laneOffset * 2.7;
      midShiftX = spread * Math.SQRT1_2;
      midShiftZ = -spread * Math.SQRT1_2;
    } else if (stream === 1) {
      // Diagonal X-2: NE <-> SW straight across center (0, 0)
      cA = 1;
      cB = 2;
      const spread = laneOffset * 2.7;
      midShiftX = spread * Math.SQRT1_2;
      midShiftZ = spread * Math.SQRT1_2;
    } else if (stream === 2) {
      // North crosswalk (NW <-> NE, zebra stripes at lz ≈ -11.4 ± 1.3)
      cA = 0;
      cB = 1;
      midShiftZ = -11.4 + laneOffset * 1.35;
    } else if (stream === 3) {
      // South crosswalk (SW <-> SE, zebra stripes at lz ≈ +11.4 ± 1.3)
      cA = 2;
      cB = 3;
      midShiftZ = 11.4 + laneOffset * 1.35;
    } else if (stream === 4) {
      // West crosswalk (NW <-> SW, zebra stripes at lx ≈ -11.4 ± 1.3)
      cA = 0;
      cB = 2;
      midShiftX = -11.4 + laneOffset * 1.35;
    } else {
      // East crosswalk (NE <-> SE, zebra stripes at lx ≈ +11.4 ± 1.3)
      cA = 1;
      cB = 3;
      midShiftX = 11.4 + laneOffset * 1.35;
    }

    // Half the crowd on each stream walks in opposite direction on every cycle
    if ((i & 1) === 1) {
      const tmp = cA;
      cA = cB;
      cB = tmp;
    }

    const [pxA, pzA] = sampleCornerWait(cA, u0, u1);
    const [pxB, pzB] = sampleCornerWait(cB, u3, u4);
    ax[i] = pxA;
    az[i] = pzA;
    bx[i] = pxB;
    bz[i] = pzB;

    if (stream === 0 || stream === 1) {
      bowX[i] = midShiftX;
      bowZ[i] = midShiftZ;
    } else if (stream === 2 || stream === 3) {
      bowX[i] = 0;
      bowZ[i] = midShiftZ - (pzA + pzB) * 0.5;
    } else {
      bowX[i] = midShiftX - (pxA + pxB) * 0.5;
      bowZ[i] = 0;
    }

    // Staggered realistic surge off the curbs: everyone clears the intersection before 12.5 s < 13.0 s!
    delay[i] = 0.22 + u5 * 2.45;
    walkDur[i] = 7.4 + u0 * 2.2;
    strideFreq[i] = 7.2 + u1 * 2.4;
    phase[i] = u2;
    scale[i] = 0.96 + u3 * 0.22;
    seed[i] = u4;

    // Weight authentic dark Tokyo coats/trench (~68%) with Shibuya fashion accents (~32%)
    const palIdx =
      u5 < 0.68
        ? Math.floor(u1 * 7)
        : 7 + Math.floor(u2 * (TOKYO_COAT_PALETTE.length - 7));
    const col = TOKYO_COAT_PALETTE[Math.min(TOKYO_COAT_PALETTE.length - 1, palIdx)];
    const jitter = 0.90 + u4 * 0.20;
    colR[i] = col[0] * jitter;
    colG[i] = col[1] * jitter;
    colB[i] = col[2] * jitter;
  }

  return {
    count,
    ax, az, bx, bz,
    bowX, bowZ,
    delay, walkDur, strideFreq, phase,
    scale, seed,
    colR, colG, colB,
  };
})();

/**
 * Lightweight 4-box stepped Option-B voxel tree unit geometry (trunk + 3 foliage tiers)
 * that vertex-morphs cleanly into Honshu broadleaf, Hokkaido conifer, Honshu cedar, or Okinawa palm!
 */
function createTreeUnitGeometry(): { positions: Float32Array; normals: Float32Array; parts: Float32Array } {
  const pos: number[] = [];
  const nrm: number[] = [];
  const part: number[] = [];

  // Part 0: Trunk (normalized radius 0.16, y in [0, 0.42])
  pushBoxPart(pos, nrm, part, 0.30, 0.44, 0.30, 0, 0.22, 0, 0);
  // Part 1: Lower foliage tier (y in [0.34, 0.62])
  pushBoxPart(pos, nrm, part, 1.80, 0.28, 1.80, 0, 0.48, 0, 1);
  // Part 2: Mid foliage tier (y in [0.58, 0.84])
  pushBoxPart(pos, nrm, part, 1.56, 0.26, 1.56, 0, 0.71, 0, 2);
  // Part 3: Upper crown cap (y in [0.80, 1.00])
  pushBoxPart(pos, nrm, part, 0.96, 0.20, 0.96, 0, 0.90, 0, 3);

  return {
    positions: new Float32Array(pos),
    normals: new Float32Array(nrm),
    parts: new Float32Array(part),
  };
}

/* ---------- Shaders (4 Ultra-Light Specialized Materials) ---------- */

function createTrafficLightsMaterial(env: SceneEnv): THREE.ShaderMaterial {
  const mat = new THREE.ShaderMaterial({
    uniforms: { ...env },
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    vertexShader: /* glsl */ `
      ${ENV_GLSL}
      attribute vec3 aLightDir; // xy: normalized travel dir XZ, z: 1 = headlight, 0 = taillight
      varying vec3 vCol;
      varying float vAlpha;
      void main() {
        vec4 wp = modelMatrix * vec4(position, 1.0);
        vec4 mv = viewMatrix * wp;
        float dist = max(18.0, -mv.z);
        vec2 toCam = cameraPosition.xz - wp.xz;
        float tcLen = max(length(toCam), 1e-4);
        vec2 camDir = toCam / tcLen;
        bool isHead = aLightDir.z > 0.5;
        vec2 emitDir = isHead ? aLightDir.xy : -aLightDir.xy;
        float facing = mix(0.24, 1.0, smoothstep(-0.35, 0.58, dot(emitDir, camDir)));
        float nightGain = mix(0.18, 1.0, smoothstep(0.03, 0.42, uCity));
        float distFade = 1.0 - smoothstep(2100.0, 3250.0, dist);
        float tr = hazeTransmittance(wp.xyz);
        vCol = isHead ? vec3(1.0, 0.93, 0.78) : vec3(1.0, 0.08, 0.04);
        vAlpha = facing * nightGain * distFade * mix(0.45, 1.0, tr) * (isHead ? 1.45 : 1.25);
        float pxSize = clamp((isHead ? 260.0 : 230.0) / dist, 2.2, 8.0);
        gl_PointSize = vAlpha > 0.01 ? pxSize : 0.0;
        gl_Position = projectionMatrix * mv;
      }
    `,
    fragmentShader: /* glsl */ `
      varying vec3 vCol;
      varying float vAlpha;
      void main() {
        if (vAlpha <= 0.01) discard;
        vec2 c = gl_PointCoord - 0.5;
        float r2 = dot(c, c) * 4.0;
        if (r2 > 1.0) discard;
        float core = exp(-r2 * 4.5);
        float halo = (1.0 - r2) * (1.0 - r2) * 0.35;
        gl_FragColor = vec4(vCol * (core + halo) * vAlpha, 1.0);
      }
    `,
  });
  mat.customProgramCacheKey = () => 'nationwide-living-traffic-v1';
  return mat;
}

function createShinkansenMaterial(env: SceneEnv): THREE.ShaderMaterial {
  const mat = new THREE.ShaderMaterial({
    uniforms: { ...env },
    vertexShader: /* glsl */ `
      attribute vec3 iPos;  // anchor-relative car center
      attribute vec3 iDir;  // xy: normalized travel dir XZ, z: car length (m)
      attribute vec3 iMeta; // x: livery (0=N700S, 1=E5, 2=Yamanote, 3=Yurikamome), y: nose (-1 tail, 0 mid, +1 lead), z: cross-section scale
      varying vec3 vWorld;
      varying vec3 vNormal;
      varying vec3 vLocal;
      varying vec3 vLocalN;
      flat varying float vLivery;
      flat varying float vNose;
      void main() {
        vec3 p = position;
        float bodyScale = iMeta.z > 0.1 ? iMeta.z : 1.0;
        p.x *= bodyScale;
        p.y *= bodyScale;
        p.z *= iDir.z;
        float noseSign = iMeta.y;
        bool isBullet = iMeta.x < 1.5;
        bool isE5 = iMeta.x > 0.5 && iMeta.x < 1.5;
        // Sleek aerodynamic nose taper on Shinkansen lead/tail cars; gentle commuter cab chamfer on urban rail
        if (abs(noseSign) > 0.5) {
          float tipZ = position.z * noseSign; // +0.5 at nose tip
          if (isBullet) {
            if (tipZ > 0.12) {
              float t = clamp((tipZ - 0.12) / 0.38, 0.0, 1.0);
              float taper = isE5 ? (t * t * 0.72) : smoothstep(0., 1., t);
              p.x *= (1.0 - taper * 0.62);
              p.y *= (1.0 - taper * 0.58);
            }
          } else if (tipZ > 0.36) {
            float t = clamp((tipZ - 0.36) / 0.14, 0.0, 1.0);
            p.x *= (1.0 - t * 0.08);
            p.y *= (1.0 - t * 0.10);
          }
        }
        vec2 fwd = iDir.xy;
        vec2 side = vec2(fwd.y, -fwd.x);
        vec3 localOff = vec3(
          side.x * p.x + fwd.x * p.z,
          p.y,
          side.y * p.x + fwd.y * p.z
        );
        vec3 nRot = normalize(vec3(
          side.x * normal.x + fwd.x * normal.z,
          normal.y,
          side.y * normal.x + fwd.y * normal.z
        ));
        vec4 wp = modelMatrix * vec4(iPos + localOff, 1.0);
        vWorld = wp.xyz;
        vNormal = normalize(mat3(modelMatrix) * nRot);
        vLocal = vec3(position.x, p.y / bodyScale, p.z);
        vLocalN = normal;
        vLivery = iMeta.x;
        vNose = noseSign;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: /* glsl */ `
      ${ENV_GLSL}
      ${SHADOW_GLSL}
      ${VALLEY_MIST_GLSL}
      varying vec3 vWorld;
      varying vec3 vNormal;
      varying vec3 vLocal;
      varying vec3 vLocalN;
      flat varying float vLivery;
      flat varying float vNose;

      void main() {
        vec3 n = normalize(vNormal);
        float sh = sunShadow(vWorld, n);
        bool isSide = abs(vLocalN.x) > 0.5;
        bool isRoof = vLocalN.y > 0.5;
        bool isEnd = abs(vLocalN.z) > 0.5;
        float y = vLocal.y;

        vec3 alb;
        if (vLivery > 2.5) {
          // Yurikamome 7300/7500: pearlescent silver-white + Tokyo Bay sky-cyan & marine blue wave bands
          alb = vec3(0.80, 0.84, 0.87);
          if (isSide && y > 1.38 && y < 1.88) {
            alb = y > 1.64 ? vec3(0.10, 0.66, 0.84) : vec3(0.05, 0.26, 0.58);
          }
          if (isRoof) alb = vec3(0.70, 0.74, 0.78);
          if (isEnd && abs(vNose) > 0.5 && vLocalN.z * vNose > 0.5 && y > 1.65 && y < 3.05) {
            alb = vec3(0.04, 0.08, 0.12); // panoramic front observatory glass
          }
        } else if (vLivery > 1.5) {
          // JR Yamanote Line E235: brushed stainless silver + iconic vibrant emerald-lime green door/roof bands
          alb = vec3(0.74, 0.77, 0.79);
          if (isSide && ((y > 1.28 && y < 1.72) || y > 3.12)) {
            alb = vec3(0.42, 0.78, 0.16);
          }
          if (isRoof) alb = vec3(0.58, 0.62, 0.65);
          if (isEnd && abs(vNose) > 0.5 && vLocalN.z * vNose > 0.5) {
            alb = (y > 1.15 && y < 1.52) ? vec3(0.42, 0.78, 0.16) : vec3(0.06, 0.08, 0.09);
          }
        } else if (vLivery > 0.5) {
          // E5 Hayabusa: Tokiwa emerald green upper + Hayate magenta pinstripe + Hiun silver-white lower
          alb = y > 1.75 ? vec3(0.04, 0.44, 0.34) : vec3(0.76, 0.79, 0.82);
          if (isSide && y > 1.48 && y < 1.84) {
            alb = vec3(0.86, 0.14, 0.48); // signature magenta stripe
          }
          if (isRoof) alb = vec3(0.05, 0.38, 0.30);
        } else {
          // N700S: porcelain white + dual JR Central cobalt-blue stripes
          alb = vec3(0.84, 0.86, 0.88);
          if (isSide && ((y > 1.25 && y < 1.52) || (y > 1.62 && y < 1.80))) {
            alb = vec3(0.03, 0.22, 0.62);
          }
          if (isRoof) alb = vec3(0.68, 0.70, 0.73);
        }

        // Dark underframe bogie skirt
        if (y < 0.62) alb = vec3(0.09, 0.10, 0.11);

        // Passenger window ribbon along side walls
        vec3 emit = vec3(0.0);
        if (isSide && y > 2.02 && y < 2.86) {
          float winPitch = vLivery > 1.5 ? 1.85 : 1.45;
          float winCell = fract((vLocal.z + 40.0) / winPitch);
          float pane = step(0.16, winCell) * step(winCell, 0.84);
          alb = mix(alb, vec3(0.025, 0.045, 0.065), pane);
          emit += vec3(1.0, 0.86, 0.62) * pane * uCity * 1.15;
        }

        // Front nose LED headlights (+1) and rear nose ruby taillights (-1)
        if (isEnd && abs(vNose) > 0.5 && vLocalN.z * vNose > 0.5 && y > 0.7 && y < 1.7) {
          if (vNose > 0.5) {
            emit += vec3(1.0, 0.96, 0.86) * (0.65 + 2.4 * uCity);
          } else {
            emit += vec3(1.0, 0.06, 0.03) * (0.45 + 1.9 * uCity);
          }
        }

        vec3 lit = shade(alb, n, vWorld, sh);
        vec3 an = abs(n);
        float faceK = n.y > 0.5 ? 1.0 : (an.x >= an.z ? 0.88 : 0.78);
        lit *= mix(1.0, faceK, 0.45);
        gl_FragColor = vec4(applyValleyMistEmit(applyHaze(lit, emit, vWorld), emit, vWorld), 1.0);
      }
    `,
    side: THREE.FrontSide,
    transparent: false,
  });
  mat.customProgramCacheKey = () => 'nationwide-living-shinkansen-v2';
  return mat;
}

function createHarborShipsMaterial(env: SceneEnv): THREE.ShaderMaterial {
  const mat = new THREE.ShaderMaterial({
    uniforms: { ...env },
    vertexShader: /* glsl */ `
      ${ENV_GLSL}
      attribute float aPart; // 0 hull, 1 cabin, 2 funnel/mast, 3 wake, 4 port-red, 5 stbd-green, 6 white-nav
      attribute vec3 iPos;   // anchor-relative vessel position
      attribute vec3 iDir;   // xy: normalized heading XZ, z: vessel scale
      attribute vec3 iStyle; // x: hullType (0..2), y: phase, z: wakeAmp
      varying vec3 vWorld;
      varying vec3 vNormal;
      varying vec3 vLocal;
      flat varying float vPart;
      flat varying float vHullType;
      flat varying float vPhase;

      void main() {
        vec3 p = position * iDir.z;
        float bob = sin(uTime * 1.15 + iStyle.y * 6.28318) * 0.16;
        // Keep wake locked to sea level while vessel gently heaves
        if (abs(aPart - 3.0) > 0.4) {
          p.y += bob;
        }
        vec2 fwd = iDir.xy;
        vec2 left = vec2(fwd.y, -fwd.x);
        vec3 localOff = vec3(
          left.x * p.x + fwd.x * p.z,
          p.y,
          left.y * p.x + fwd.y * p.z
        );
        vec3 nRot = normalize(vec3(
          left.x * normal.x + fwd.x * normal.z,
          normal.y,
          left.y * normal.x + fwd.y * normal.z
        ));
        vec4 wp = modelMatrix * vec4(iPos + localOff, 1.0);
        vWorld = wp.xyz;
        vNormal = normalize(mat3(modelMatrix) * nRot);
        vLocal = position;
        vPart = aPart;
        vHullType = iStyle.x;
        vPhase = iStyle.y;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: /* glsl */ `
      ${ENV_GLSL}
      ${SHADOW_GLSL}
      ${VALLEY_MIST_GLSL}
      varying vec3 vWorld;
      varying vec3 vNormal;
      varying vec3 vLocal;
      flat varying float vPart;
      flat varying float vHullType;
      flat varying float vPhase;

      void main() {
        vec3 n = normalize(vNormal);
        float sh = sunShadow(vWorld, n);

        // Animated V-shaped white foam bow/stern wake
        if (abs(vPart - 3.0) < 0.4) {
          float backT = clamp((21.5 - vLocal.z) / 73.5, 0.0, 1.0);
          float ripple = sin(vLocal.z * 0.65 + uTime * 4.5 + vPhase * 12.0) * 0.5 + 0.5;
          float nFoam = vnoise(vLocal.xz * 0.28 + vec2(0.0, uTime * 1.4));
          float alpha = (1.0 - backT * backT) * (0.45 + 0.55 * nFoam) * (0.65 + 0.35 * ripple);
          if (alpha < 0.30) discard;
          vec3 foamCol = mix(vec3(0.45, 0.58, 0.64), vec3(0.84, 0.90, 0.93), smoothstep(0.30, 0.78, alpha));
          vec3 litFoam = shade(foamCol, vec3(0.0, 1.0, 0.0), vWorld, sh);
          gl_FragColor = vec4(applyValleyMist(applyHaze(litFoam, vec3(0.0), vWorld), vWorld), 1.0);
          return;
        }

        vec3 alb = vec3(0.76, 0.78, 0.80);
        vec3 emit = vec3(0.0);

        if (vPart < 0.5) {
          // Vessel hull
          alb = vHullType > 1.5
            ? vec3(0.11, 0.14, 0.19)  // deep cargo navy
            : (vHullType > 0.5 ? vec3(0.44, 0.11, 0.09) : vec3(0.09, 0.18, 0.29)); // crimson or maritime blue ferry
        } else if (vPart < 1.5) {
          // White passenger cabin + warm illuminated deck portholes at night
          alb = vec3(0.82, 0.84, 0.86);
          if (abs(n.y) < 0.5 && vLocal.y > 4.0 && vLocal.y < 8.4) {
            float wCell = fract((vLocal.z + 30.0) / 2.4);
            float yCell = fract((vLocal.y - 3.6) / 2.2);
            float pane = step(0.22, wCell) * step(wCell, 0.78) * step(0.28, yCell) * step(yCell, 0.76);
            alb = mix(alb, vec3(0.04, 0.07, 0.10), pane);
            emit += vec3(1.0, 0.78, 0.44) * pane * uCity * 1.35;
          }
        } else if (vPart < 2.5) {
          // Funnel / mast accent
          alb = vHullType > 0.5 ? vec3(0.74, 0.24, 0.10) : vec3(0.12, 0.34, 0.64);
        } else if (vPart < 4.5) {
          // Port red navigation light
          alb = vec3(0.5, 0.06, 0.05);
          emit = vec3(1.0, 0.08, 0.04) * (0.35 + 2.8 * uCity);
        } else if (vPart < 5.5) {
          // Starboard green navigation light
          alb = vec3(0.06, 0.45, 0.16);
          emit = vec3(0.08, 1.0, 0.30) * (0.35 + 2.8 * uCity);
        } else {
          // Masthead / stern white navigation light
          alb = vec3(0.88, 0.88, 0.82);
          emit = vec3(1.0, 0.96, 0.84) * (0.35 + 2.6 * uCity);
        }

        vec3 lit = shade(alb, n, vWorld, sh);
        vec3 an = abs(n);
        float faceK = n.y > 0.5 ? 1.0 : (an.x >= an.z ? 0.86 : 0.76);
        lit *= mix(1.0, faceK, 0.50);
        gl_FragColor = vec4(applyValleyMistEmit(applyHaze(lit, emit, vWorld), emit, vWorld), 1.0);
      }
    `,
    side: THREE.FrontSide,
    transparent: false,
  });
  mat.customProgramCacheKey = () => 'nationwide-living-ships-v1';
  return mat;
}

function createNationwideTreesMaterial(
  env: SceneEnv,
  uOriginZ: { value: number },
  uCamLocalXZ: { value: THREE.Vector2 },
  uMetricScaleXZ: { value: THREE.Vector2 },
  uTreeTime: { value: number },
): THREE.ShaderMaterial {
  const mat = new THREE.ShaderMaterial({
    uniforms: {
      ...env,
      uOriginZ,
      uCamLocalXZ,
      uMetricScaleXZ,
      uTreeTime,
      uTreeFadeInner: { value: TREE_FADE_INNER_M },
      uTreeFadeOuter: { value: TREE_FADE_OUTER_M },
      uParkFadeInner: { value: PARK_FADE_INNER_M },
      uParkFadeOuter: { value: PARK_FADE_OUTER_M },
    },
    vertexShader: /* glsl */ `
      ${ENV_GLSL}
      uniform vec2 uCamLocalXZ;
      uniform vec2 uMetricScaleXZ;
      uniform float uTreeTime;
      uniform float uTreeFadeInner;
      uniform float uTreeFadeOuter;
      uniform float uParkFadeInner;
      uniform float uParkFadeOuter;
      attribute float aPart;   // 0 trunk, 1 low tier, 2 mid tier, 3 top tier
      attribute vec3 iPos;     // anchor-relative tree base position
      attribute vec4 iScale;   // x: radiusM, y: heightM, z: biome (0..3) + isPark*4.0, w: birthTime (s)
      attribute vec4 iTint;    // rgb: base canopy color, a: >0 spring cherry weight, <0 autumn maple boost
      varying vec3 vWorld;
      varying vec3 vNormal;
      varying vec3 vColor;
      flat varying float vPart;
      flat varying float vBiome;
      flat varying float vSeason;
      varying float vGeoZ;

      void main() {
        vec3 p = position;
        float isPark = step(3.5, iScale.z);
        float biome = iScale.z - isPark * 4.0;
        float birthTime = iScale.w;

        // Pop-free smooth outer-distance taper + 0.65 s birth scale-in (identical in main & shadow passes)
        vec2 dCam = (iPos.xz - uCamLocalXZ) * uMetricScaleXZ;
        float camDist = length(dCam);
        float fadeIn = mix(uTreeFadeInner, uParkFadeInner, isPark);
        float fadeOut = mix(uTreeFadeOuter, uParkFadeOuter, isPark);
        float distScale = 1.0 - smoothstep(fadeIn, fadeOut, camDist);
        float birthT = clamp((uTreeTime - birthTime) * 1.5384615, 0.0, 1.0);
        float birthScale = birthT * birthT * (3.0 - 2.0 * birthT);
        float visScale = distScale * birthScale;

        // Shape the 4-box Option-B voxel tree cleanly per Japanese regional biome
        if (biome > 0.5 && biome < 2.5) {
          // Hokkaido conifer (1) & Honshu cedar (2): crisp stepped evergreen spire
          if (aPart > 0.5 && aPart < 1.5) {
            p.xz *= 0.92;
            p.y = mix(0.20, 0.54, clamp((position.y - 0.34) / 0.28, 0.0, 1.0));
          } else if (aPart > 1.5 && aPart < 2.5) {
            p.xz *= 0.68;
            p.y = mix(0.50, 0.80, clamp((position.y - 0.58) / 0.26, 0.0, 1.0));
          } else if (aPart > 2.5) {
            p.xz *= 0.42;
            p.y = mix(0.76, 1.06, clamp((position.y - 0.80) / 0.20, 0.0, 1.0));
          }
        } else if (biome > 2.5) {
          // Okinawa subtropical palm (3): taller slender trunk + wide splayed flat frond crown at top
          if (aPart < 0.5) {
            p.xz *= 0.72;
            p.y *= 1.68;
          } else if (aPart < 1.5) {
            p.xz *= 1.38;
            p.y = mix(0.68, 0.82, clamp((position.y - 0.34) / 0.28, 0.0, 1.0));
          } else if (aPart < 2.5) {
            p.xz *= 1.15;
            p.y = mix(0.80, 0.93, clamp((position.y - 0.58) / 0.26, 0.0, 1.0));
          } else {
            p.xz *= 0.65;
            p.y = mix(0.91, 1.02, clamp((position.y - 0.80) / 0.20, 0.0, 1.0));
          }
        }

        // Subtle wind sway on upper foliage tiers (scales down cleanly to 0 at fade edge -> zero-area cull)
        float sway = aPart > 0.5 ? sin(uTime * 1.2 + iPos.x * 0.08 + iPos.z * 0.06) * 0.12 * aPart * visScale : 0.0;
        vec3 scaled = vec3(p.x * iScale.x * visScale + sway, p.y * iScale.y * visScale, p.z * iScale.x * visScale);

        vec4 wp = modelMatrix * vec4(iPos + scaled, 1.0);
        vWorld = wp.xyz;
        vNormal = normalize(mat3(modelMatrix) * normal);
        vColor = iTint.rgb;
        vPart = aPart;
        vBiome = biome;
        vSeason = iTint.a;
        vGeoZ = iPos.z;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: /* glsl */ `
      ${ENV_GLSL}
      ${SHADOW_GLSL}
      ${VALLEY_MIST_GLSL}
      uniform float uOriginZ;
      varying vec3 vWorld;
      varying vec3 vNormal;
      varying vec3 vColor;
      flat varying float vPart;
      flat varying float vBiome;
      flat varying float vSeason;
      varying float vGeoZ;

      void main() {
        vec3 n = normalize(vNormal);
        float sh = sunShadow(vWorld, n);
        float geoZ = vGeoZ + uOriginZ;
        float lat = ${ORIGIN.lat.toFixed(6)} - geoZ * ${(1 / M_PER_DEG_LAT).toFixed(10)};

        float latSnow = smoothstep(29.5, 40.5, lat);
        float elevSnow = smoothstep(280.0, 860.0, vWorld.y);
        float winterFrost = clamp(max(latSnow, elevSnow * 0.94) * uSnow, 0.0, 1.0);
        float crownT = clamp((vPart - 1.0) * 0.5, 0.0, 1.0);

        vec3 alb;
        if (vPart < 0.5) {
          // Bark trunk with subtle winter frost harmonization at snowy alpine elevations
          alb = vBiome > 2.5 ? vec3(0.24, 0.21, 0.16) : vec3(0.16, 0.12, 0.095);
          if (winterFrost > 0.01 && vBiome < 2.5) {
            alb = mix(alb, vec3(0.32, 0.31, 0.33), winterFrost * 0.42);
          }
        } else {
          alb = vColor * mix(0.92, 1.14, crownT);
          bool isDeciduous = vBiome < 0.5;

          // Spring sakura cherry blossoms
          if (uSpring > 0.001 && vSeason > 0.05) {
            vec3 sakuraCol = vec3(0.86, 0.56, 0.66);
            alb = mix(alb, sakuraCol, uSpring * vSeason * 0.88);
          }

          // Summer lushness
          if (uSummer > 0.001) {
            alb *= mix(vec3(1.0), vec3(0.86, 1.14, 0.84), uSummer * 0.45);
          }

          // Autumn crimson/amber foliage (temperate broadleaf & maples; conifers & Okinawa subtropical stay green)
          if (uAutumn > 0.001 && isDeciduous) {
            float latAutumn = smoothstep(28.5, 31.5, lat);
            float mapleAmt = vSeason < -0.05 ? clamp(-vSeason, 0.0, 1.0) : 0.42;
            vec3 autumnCol = vSeason < -0.05 ? vec3(0.68, 0.13, 0.06) : vec3(0.76, 0.44, 0.10);
            alb = mix(alb, autumnCol, uAutumn * latAutumn * mapleAmt * 0.85);
          }

          // Winter dormant/frosted broadleaf crowns & snow-dusted alpine conifers/cedars
          // (so side-viewed mountain pines at Lake Motosu / Mt. Fuji / Hokkaido blend with snowy slopes)
          if (winterFrost > 0.01 && vBiome < 2.5) {
            if (isDeciduous) {
              vec3 winterBare = mix(vec3(0.22, 0.20, 0.19), vec3(0.62, 0.65, 0.70), crownT);
              alb = mix(alb, winterBare, winterFrost * 0.88);
            } else {
              vec3 frostedConifer = mix(vec3(0.14, 0.17, 0.16), vec3(0.56, 0.58, 0.62), 0.35 + 0.65 * crownT);
              alb = mix(alb, frostedConifer, winterFrost * (0.48 + 0.34 * crownT));
            }
          }
        }

        // Latitude + elevation-aware snow cap on upper canopy faces (Okinawa stays snow-free)
        float snowCov = 0.0;
        if (winterFrost > 0.01 && vPart > 0.5 && vBiome < 2.5) {
          float faceSnow = n.y > 0.55 ? 0.94 : (0.28 + 0.34 * crownT);
          snowCov = clamp(winterFrost * faceSnow, 0.0, 1.0);
          if (snowCov > 0.01) alb = snowMixAlbedo(alb, vWorld, snowCov);
        }

        vec3 lit = shade(alb, n, vWorld, sh);
        // Soft atmospheric foliage wrap & backlit dawn/sunset scatter so trees absorb surrounding sky/mist color
        // instead of sticking out as pitch-black ink silhouettes against bright dawn or snowy hills.
        float wrapLight = 0.28 * (1.0 - uCity * 0.65);
        lit += alb * mix(uHorizon, skyLight(vec3(0.0, 1.0, 0.0)), 0.45) * wrapLight;
        vec3 an = abs(n);
        float faceK = n.y > 0.5 ? 1.0 : (n.y < -0.5 ? 0.66 : (an.x >= an.z ? 0.90 : 0.82));
        lit *= mix(1.0, faceK, 0.45);
        if (snowCov > 0.01) lit = applySnowShading(lit, n, vWorld, sh, snowCov * (n.y > 0.55 ? 1.0 : 0.42));

        gl_FragColor = vec4(applyValleyMist(applyHaze(lit, vec3(0.0), vWorld), vWorld), 1.0);
      }
    `,
    side: THREE.FrontSide,
    transparent: false,
  });
  mat.customProgramCacheKey = () => 'nationwide-living-trees-v2';
  return mat;
}

function createShibuyaCrowdMaterial(
  env: SceneEnv,
  uRainMix: { value: number },
): THREE.ShaderMaterial {
  const mat = new THREE.ShaderMaterial({
    uniforms: {
      ...env,
      uRainMix,
    },
    vertexShader: /* glsl */ `
      ${ENV_GLSL}
      uniform float uRainMix;
      attribute float aPart;  // 0 body/coat, 1 head, 2 rain umbrella canopy
      attribute vec3 iPos;    // anchor-relative pedestrian feet position
      attribute vec3 iColor;  // authentic Tokyo coat/jacket linear RGB
      attribute vec4 iMeta;   // xy: unit heading XZ, z: height scale, w: per-person seed [0..1]
      varying vec3 vWorld;
      varying vec3 vNormal;
      varying vec3 vLocal;
      varying vec3 vColor;
      flat varying float vPart;
      flat varying float vSeed;

      void main() {
        vec3 p = position * iMeta.z;
        if (aPart > 1.5) {
          // Collapse umbrella canopy to zero area when dry (zero fragment cost!)
          float openAmt = smoothstep(0.05, 0.45, uRainMix) * step(0.10, iMeta.w);
          vec3 pivot = vec3(0.0, 1.84 * iMeta.z, 0.04 * iMeta.z);
          p = pivot + (p - pivot) * openAmt;
        }
        vec2 fwd = iMeta.xy;
        vec2 side = vec2(fwd.y, -fwd.x);
        vec3 localOff = vec3(
          side.x * p.x + fwd.x * p.z,
          p.y,
          side.y * p.x + fwd.y * p.z
        );
        vec3 nRot = normalize(vec3(
          side.x * normal.x + fwd.x * normal.z,
          normal.y,
          side.y * normal.x + fwd.y * normal.z
        ));
        vec4 wp = modelMatrix * vec4(iPos + localOff, 1.0);
        vWorld = wp.xyz;
        vNormal = normalize(mat3(modelMatrix) * nRot);
        vLocal = position;
        vColor = iColor;
        vPart = aPart;
        vSeed = iMeta.w;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: /* glsl */ `
      ${ENV_GLSL}
      ${SHADOW_GLSL}
      ${VALLEY_MIST_GLSL}
      uniform float uRainMix;
      varying vec3 vWorld;
      varying vec3 vNormal;
      varying vec3 vLocal;
      varying vec3 vColor;
      flat varying float vPart;
      flat varying float vSeed;

      void main() {
        vec3 n = normalize(vNormal);
        float sh = sunShadow(vWorld, n);
        vec3 alb = vColor;
        vec3 emit = vec3(0.0);

        if (vPart < 0.5) {
          // Lower trousers/boots darker than coat; subtle side shoulder-bag highlight
          if (vLocal.y < 0.48) {
            alb = mix(vec3(0.05, 0.055, 0.07), alb * 0.45, 0.35);
          } else if (vLocal.x > 0.18 && vLocal.y > 0.55 && vLocal.y < 0.98 && vSeed > 0.42) {
            alb = mix(vec3(0.28, 0.17, 0.10), vec3(0.08, 0.09, 0.11), step(0.72, vSeed));
          }
        } else if (vPart < 1.5) {
          // Head: natural dark hair cap on top/back, warm skin tone on lower face
          alb = (n.y > 0.45 || vLocal.y > 1.48)
            ? vec3(0.06, 0.05, 0.045)
            : vec3(0.62, 0.46, 0.36);
        } else {
          // Iconic Shibuya rain umbrellas: ~55% bright translucent konbini vinyl + ~45% colorful umbrellas
          if (vSeed < 0.55) {
            alb = vec3(0.84, 0.89, 0.94);
            emit += vec3(0.18, 0.22, 0.28) * (0.25 + 0.65 * uCity) * uRainMix;
          } else {
            float cIdx = fract((vSeed - 0.55) * 6.0);
            vec3 uCol = cIdx < 0.20 ? vec3(0.86, 0.16, 0.20)
              : cIdx < 0.40 ? vec3(0.14, 0.48, 0.88)
              : cIdx < 0.60 ? vec3(0.94, 0.74, 0.14)
              : cIdx < 0.80 ? vec3(0.90, 0.42, 0.62)
              : vec3(0.16, 0.72, 0.52);
            alb = uCol;
            emit += uCol * 0.22 * uCity * uRainMix;
          }
        }

        // Subtle Shibuya neon plaza bounce so pedestrians stay crisp & lively at night
        vec3 neonBounce = mix(vec3(0.05, 0.11, 0.16), vec3(0.16, 0.06, 0.11), vSeed);
        emit += neonBounce * alb * uCity * 0.55;

        vec3 lit = shade(alb, n, vWorld, sh);
        vec3 an = abs(n);
        float faceK = n.y > 0.5 ? 1.0 : (an.x >= an.z ? 0.88 : 0.78);
        lit *= mix(1.0, faceK, 0.42);
        gl_FragColor = vec4(applyValleyMistEmit(applyHaze(lit, emit, vWorld), emit, vWorld), 1.0);
      }
    `,
    side: THREE.FrontSide,
    transparent: false,
  });
  mat.customProgramCacheKey = () => 'nationwide-living-shibuya-crowd-v1';
  return mat;
}

function createNationwideTreesDepthMaterial(
  treeMat: THREE.ShaderMaterial,
): THREE.ShaderMaterial {
  const mat = new THREE.ShaderMaterial({
    uniforms: {
      uTime: treeMat.uniforms.uTime,
      uCamLocalXZ: treeMat.uniforms.uCamLocalXZ,
      uMetricScaleXZ: treeMat.uniforms.uMetricScaleXZ,
      uTreeTime: treeMat.uniforms.uTreeTime,
      uTreeFadeInner: treeMat.uniforms.uTreeFadeInner,
      uTreeFadeOuter: treeMat.uniforms.uTreeFadeOuter,
      uParkFadeInner: treeMat.uniforms.uParkFadeInner,
      uParkFadeOuter: treeMat.uniforms.uParkFadeOuter,
    },
    vertexShader: /* glsl */ `
      uniform float uTime;
      uniform vec2 uCamLocalXZ;
      uniform vec2 uMetricScaleXZ;
      uniform float uTreeTime;
      uniform float uTreeFadeInner;
      uniform float uTreeFadeOuter;
      uniform float uParkFadeInner;
      uniform float uParkFadeOuter;
      attribute float aPart;
      attribute vec3 iPos;
      attribute vec4 iScale;

      void main() {
        vec3 p = position;
        float isPark = step(3.5, iScale.z);
        float biome = iScale.z - isPark * 4.0;
        float birthTime = iScale.w;

        vec2 dCam = (iPos.xz - uCamLocalXZ) * uMetricScaleXZ;
        float camDist = length(dCam);
        float fadeIn = mix(uTreeFadeInner, uParkFadeInner, isPark);
        float fadeOut = mix(uTreeFadeOuter, uParkFadeOuter, isPark);
        float distScale = 1.0 - smoothstep(fadeIn, fadeOut, camDist);
        float birthT = clamp((uTreeTime - birthTime) * 1.5384615, 0.0, 1.0);
        float birthScale = birthT * birthT * (3.0 - 2.0 * birthT);
        float visScale = distScale * birthScale;

        if (biome > 0.5 && biome < 2.5) {
          if (aPart > 0.5 && aPart < 1.5) {
            p.xz *= 0.92;
            p.y = mix(0.20, 0.54, clamp((position.y - 0.34) / 0.28, 0.0, 1.0));
          } else if (aPart > 1.5 && aPart < 2.5) {
            p.xz *= 0.68;
            p.y = mix(0.50, 0.80, clamp((position.y - 0.58) / 0.26, 0.0, 1.0));
          } else if (aPart > 2.5) {
            p.xz *= 0.42;
            p.y = mix(0.76, 1.06, clamp((position.y - 0.80) / 0.20, 0.0, 1.0));
          }
        } else if (biome > 2.5) {
          if (aPart < 0.5) {
            p.xz *= 0.72;
            p.y *= 1.68;
          } else if (aPart > 0.5 && aPart < 1.5) {
            p.xz *= 1.38;
            p.y = mix(0.68, 0.82, clamp((position.y - 0.34) / 0.28, 0.0, 1.0));
          } else if (aPart > 1.5 && aPart < 2.5) {
            p.xz *= 1.15;
            p.y = mix(0.80, 0.93, clamp((position.y - 0.58) / 0.26, 0.0, 1.0));
          } else {
            p.xz *= 0.65;
            p.y = mix(0.91, 1.02, clamp((position.y - 0.80) / 0.20, 0.0, 1.0));
          }
        }

        float sway = aPart > 0.5 ? sin(uTime * 1.2 + iPos.x * 0.08 + iPos.z * 0.06) * 0.12 * aPart * visScale : 0.0;
        vec3 scaled = vec3(p.x * iScale.x * visScale + sway, p.y * iScale.y * visScale, p.z * iScale.x * visScale);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(iPos + scaled, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      void main() {
        gl_FragColor = vec4(1.0);
      }
    `,
    side: THREE.FrontSide,
    colorWrite: false,
  });
  mat.customProgramCacheKey = () => 'nationwide-living-trees-depth-v1';
  return mat;
}

/* ---------- Main Controller ---------- */

export function createNationwideLiving(
  env: SceneEnv,
  groundAt: (wx: number, wz: number) => number,
  getRoadPaths: () => readonly LoadedRoadPathTile[],
  sampleWater?: (wx: number, wz: number) => number,
): NationwideLivingController {
  const group = new THREE.Group();
  group.name = 'nationwide-living';
  group.visible = false;

  const uOriginZ = { value: 0 };
  const uCamLocalXZ = { value: new THREE.Vector2(0, 0) };
  const uMetricScaleXZ = { value: new THREE.Vector2(1, 1) };
  const uTreeTime = { value: 0 };
  const uShibuyaRain = { value: 0 };
  const trafficMat = createTrafficLightsMaterial(env);
  const shinkansenMat = createShinkansenMaterial(env);
  const shipMat = createHarborShipsMaterial(env);
  const treeMat = createNationwideTreesMaterial(env, uOriginZ, uCamLocalXZ, uMetricScaleXZ, uTreeTime);
  const treeDepthMat = createNationwideTreesDepthMaterial(treeMat);
  const crowdMat = createShibuyaCrowdMaterial(env, uShibuyaRain);

  // --- Draw Call 1: Traffic Headlights & Taillights (THREE.Points) ---
  const trafficPosArr = new Float32Array(MAX_TRAFFIC_LIGHTS * 3);
  const trafficDirArr = new Float32Array(MAX_TRAFFIC_LIGHTS * 3);
  const trafficPosAttr = new THREE.BufferAttribute(trafficPosArr, 3);
  const trafficDirAttr = new THREE.BufferAttribute(trafficDirArr, 3);
  trafficPosAttr.setUsage(THREE.DynamicDrawUsage);
  trafficDirAttr.setUsage(THREE.DynamicDrawUsage);
  const trafficGeo = new THREE.BufferGeometry();
  trafficGeo.setAttribute('position', trafficPosAttr);
  trafficGeo.setAttribute('aLightDir', trafficDirAttr);
  trafficGeo.setDrawRange(0, 0);
  const trafficMesh = new THREE.Points(trafficGeo, trafficMat);
  trafficMesh.name = 'nationwide-living-traffic';
  trafficMesh.frustumCulled = false;
  trafficMesh.visible = false;
  group.add(trafficMesh);

  // Preallocated flat traffic segment pool (zero GC!)
  const segAx = new Float64Array(MAX_TRAFFIC_SEGMENTS);
  const segAy = new Float32Array(MAX_TRAFFIC_SEGMENTS);
  const segAz = new Float64Array(MAX_TRAFFIC_SEGMENTS);
  const segBx = new Float64Array(MAX_TRAFFIC_SEGMENTS);
  const segBy = new Float32Array(MAX_TRAFFIC_SEGMENTS);
  const segBz = new Float64Array(MAX_TRAFFIC_SEGMENTS);
  const segDx = new Float32Array(MAX_TRAFFIC_SEGMENTS);
  const segDz = new Float32Array(MAX_TRAFFIC_SEGMENTS);
  const segLen = new Float32Array(MAX_TRAFFIC_SEGMENTS);
  const segCum = new Float32Array(MAX_TRAFFIC_SEGMENTS);
  const segHalfLane = new Float32Array(MAX_TRAFFIC_SEGMENTS);
  const segSpeed = new Float32Array(MAX_TRAFFIC_SEGMENTS);
  let activeSegCount = 0;
  let totalSegLen = 0;

  // Preallocated deterministic vehicle seeds (phase, dirSign, speedJitter, heavy/bus flag)
  const vehPhase0 = new Float32Array(MAX_TRAFFIC_VEHICLES);
  const vehDirSign = new Int8Array(MAX_TRAFFIC_VEHICLES);
  const vehSpeedMul = new Float32Array(MAX_TRAFFIC_VEHICLES);
  const vehIsBus = new Uint8Array(MAX_TRAFFIC_VEHICLES);
  for (let i = 0; i < MAX_TRAFFIC_VEHICLES; i++) {
    vehPhase0[i] = deterministicHash01(i + 11, 37, 5);
    vehDirSign[i] = (i & 1) === 0 ? 1 : -1;
    vehSpeedMul[i] = 0.78 + 0.44 * deterministicHash01(i + 71, 19, 13);
    vehIsBus[i] = deterministicHash01(i + 137, 43, 17) < 0.14 ? 1 : 0;
  }

  // Zero-GC live world-space state arrays synced 1:1 with rendered vehicles & Shinkansen for spatial audio
  const liveVehWx = new Float64Array(MAX_TRAFFIC_VEHICLES);
  const liveVehWy = new Float32Array(MAX_TRAFFIC_VEHICLES);
  const liveVehWz = new Float64Array(MAX_TRAFFIC_VEHICLES);
  const liveVehVx = new Float32Array(MAX_TRAFFIC_VEHICLES);
  const liveVehVz = new Float32Array(MAX_TRAFFIC_VEHICLES);
  const liveVehSpeed = new Float32Array(MAX_TRAFFIC_VEHICLES);
  let activeTrafficVehicleCount = 0;

  const MAX_SHINKANSEN_CONSISTS = COMPILED_CORRIDORS.length * 4;
  const shinkansenRouteIds: readonly string[] = Object.freeze(
    COMPILED_CORRIDORS.map((cor) => `shinkansen-${cor.spec.id}`),
  );
  const audioSvcRoute = new Int16Array(MAX_SHINKANSEN_CONSISTS);
  const audioSvcX = new Float64Array(MAX_SHINKANSEN_CONSISTS);
  const audioSvcY = new Float32Array(MAX_SHINKANSEN_CONSISTS);
  const audioSvcZ = new Float64Array(MAX_SHINKANSEN_CONSISTS);
  const audioSvcDx = new Float32Array(MAX_SHINKANSEN_CONSISTS);
  const audioSvcDz = new Float32Array(MAX_SHINKANSEN_CONSISTS);
  const audioSvcHalfSpan = new Float32Array(MAX_SHINKANSEN_CONSISTS);
  const audioSvcSpeed = new Float32Array(MAX_SHINKANSEN_CONSISTS);
  const audioSvcDir = new Int8Array(MAX_SHINKANSEN_CONSISTS);
  const audioSvcVisible = new Uint8Array(MAX_SHINKANSEN_CONSISTS);
  const audioSvcState = new Uint8Array(MAX_SHINKANSEN_CONSISTS);

  const audioTrafficProbe: TrafficAudioProbe = {
    flowDensity: 0,
    hasNearest: false,
    carX: 0,
    carY: 0,
    carZ: 0,
    carVx: 0,
    carVz: 0,
    carSpeed: 0,
    carIsBus: false,
  };
  const audioTrainFleet: TrainFleetSnapshot = {
    serviceCount: 0,
    routeIds: shinkansenRouteIds,
    svcRoute: audioSvcRoute,
    svcX: audioSvcX,
    svcY: audioSvcY,
    svcZ: audioSvcZ,
    svcDx: audioSvcDx,
    svcDz: audioSvcDz,
    svcHalfSpan: audioSvcHalfSpan,
    svcSpeed: audioSvcSpeed,
    svcDir: audioSvcDir,
    svcVisible: audioSvcVisible,
    svcState: audioSvcState,
  };
  const audioSnapshot: NationwideAudioSnapshot = {
    trafficProbe: audioTrafficProbe,
    trainFleet: audioTrainFleet,
  };

  function resetAudioTrafficProbe(): void {
    audioTrafficProbe.flowDensity = 0;
    audioTrafficProbe.hasNearest = false;
    audioTrafficProbe.carX = 0;
    audioTrafficProbe.carY = 0;
    audioTrafficProbe.carZ = 0;
    audioTrafficProbe.carVx = 0;
    audioTrafficProbe.carVz = 0;
    audioTrafficProbe.carSpeed = 0;
    audioTrafficProbe.carIsBus = false;
  }

  // --- Draw Call 2: Iconic Shinkansen Corridors (1 InstancedBufferGeometry) ---
  const carUnit = createShinkansenCarUnitGeometry();
  const shinkPosArr = new Float32Array(MAX_SHINKANSEN_CARS * 3);
  const shinkDirArr = new Float32Array(MAX_SHINKANSEN_CARS * 3);
  const shinkMetaArr = new Float32Array(MAX_SHINKANSEN_CARS * 3);
  const shinkPosAttr = new THREE.InstancedBufferAttribute(shinkPosArr, 3);
  const shinkDirAttr = new THREE.InstancedBufferAttribute(shinkDirArr, 3);
  const shinkMetaAttr = new THREE.InstancedBufferAttribute(shinkMetaArr, 3);
  shinkPosAttr.setUsage(THREE.DynamicDrawUsage);
  shinkDirAttr.setUsage(THREE.DynamicDrawUsage);
  shinkMetaAttr.setUsage(THREE.DynamicDrawUsage);

  const shinkGeo = new THREE.InstancedBufferGeometry();
  shinkGeo.setAttribute('position', carUnit.getAttribute('position'));
  shinkGeo.setAttribute('normal', carUnit.getAttribute('normal'));
  shinkGeo.setAttribute('iPos', shinkPosAttr);
  shinkGeo.setAttribute('iDir', shinkDirAttr);
  shinkGeo.setAttribute('iMeta', shinkMetaAttr);
  shinkGeo.instanceCount = 0;
  carUnit.dispose();
  const shinkMesh = new THREE.Mesh(shinkGeo, shinkansenMat);
  shinkMesh.name = 'nationwide-living-shinkansen';
  shinkMesh.frustumCulled = false;
  shinkMesh.layers.enable(SHADOW_LAYER);
  shinkMesh.visible = false;
  group.add(shinkMesh);

  // --- Draw Call 3: Harbor Ferries & Bay Ships (1 InstancedBufferGeometry) ---
  const shipUnit = createShipUnitGeometry();
  const shipPosArr = new Float32Array(MAX_SHIPS * 3);
  const shipDirArr = new Float32Array(MAX_SHIPS * 3);
  const shipStyleArr = new Float32Array(MAX_SHIPS * 3);
  const shipPosAttr = new THREE.InstancedBufferAttribute(shipPosArr, 3);
  const shipDirAttr = new THREE.InstancedBufferAttribute(shipDirArr, 3);
  const shipStyleAttr = new THREE.InstancedBufferAttribute(shipStyleArr, 3);
  shipPosAttr.setUsage(THREE.DynamicDrawUsage);
  shipDirAttr.setUsage(THREE.DynamicDrawUsage);
  shipStyleAttr.setUsage(THREE.DynamicDrawUsage);

  const shipGeo = new THREE.InstancedBufferGeometry();
  shipGeo.setAttribute('position', new THREE.BufferAttribute(shipUnit.positions, 3));
  shipGeo.setAttribute('normal', new THREE.BufferAttribute(shipUnit.normals, 3));
  shipGeo.setAttribute('aPart', new THREE.BufferAttribute(shipUnit.parts, 1));
  shipGeo.setAttribute('iPos', shipPosAttr);
  shipGeo.setAttribute('iDir', shipDirAttr);
  shipGeo.setAttribute('iStyle', shipStyleAttr);
  shipGeo.instanceCount = 0;
  const shipMesh = new THREE.Mesh(shipGeo, shipMat);
  shipMesh.name = 'nationwide-living-ships';
  shipMesh.frustumCulled = false;
  shipMesh.layers.enable(SHADOW_LAYER);
  shipMesh.visible = false;
  group.add(shipMesh);

  // --- Draw Call 4: Nationwide 3D Park, Street & Foothill Trees (1 InstancedBufferGeometry) ---
  const treeUnit = createTreeUnitGeometry();
  const treePosArr = new Float32Array(MAX_TREES * 3);
  const treeScaleArr = new Float32Array(MAX_TREES * 4);
  const treeTintArr = new Float32Array(MAX_TREES * 4);
  const treePosAttr = new THREE.InstancedBufferAttribute(treePosArr, 3);
  const treeScaleAttr = new THREE.InstancedBufferAttribute(treeScaleArr, 4);
  const treeTintAttr = new THREE.InstancedBufferAttribute(treeTintArr, 4);
  treePosAttr.setUsage(THREE.DynamicDrawUsage);
  treeScaleAttr.setUsage(THREE.DynamicDrawUsage);
  treeTintAttr.setUsage(THREE.DynamicDrawUsage);

  const treeGeo = new THREE.InstancedBufferGeometry();
  treeGeo.setAttribute('position', new THREE.BufferAttribute(treeUnit.positions, 3));
  treeGeo.setAttribute('normal', new THREE.BufferAttribute(treeUnit.normals, 3));
  treeGeo.setAttribute('aPart', new THREE.BufferAttribute(treeUnit.parts, 1));
  treeGeo.setAttribute('iPos', treePosAttr);
  treeGeo.setAttribute('iScale', treeScaleAttr);
  treeGeo.setAttribute('iTint', treeTintAttr);
  treeGeo.instanceCount = 0;
  const treeMesh = new THREE.Mesh(treeGeo, treeMat);
  treeMesh.name = 'nationwide-living-trees';
  treeMesh.frustumCulled = false;
  treeMesh.layers.enable(SHADOW_LAYER);
  treeMesh.userData.depthMaterial = treeDepthMat;
  treeMesh.visible = false;
  group.add(treeMesh);

  // --- Draw Call 5 (Shibuya-only, <= 1.2 km): Shibuya Scramble Animated Pedestrian Crowd ---
  const pedUnit = createShibuyaPedestrianUnitGeometry();
  const crowdPosArr = new Float32Array(MAX_SHIBUYA_PEDESTRIANS * 3);
  const crowdColArr = new Float32Array(MAX_SHIBUYA_PEDESTRIANS * 3);
  const crowdMetaArr = new Float32Array(MAX_SHIBUYA_PEDESTRIANS * 4);
  for (let i = 0; i < MAX_SHIBUYA_PEDESTRIANS; i++) {
    const cOff = i * 3;
    crowdColArr[cOff] = SHIBUYA_PEDESTRIANS.colR[i];
    crowdColArr[cOff + 1] = SHIBUYA_PEDESTRIANS.colG[i];
    crowdColArr[cOff + 2] = SHIBUYA_PEDESTRIANS.colB[i];
    const mOff = i * 4;
    crowdMetaArr[mOff] = 0;
    crowdMetaArr[mOff + 1] = 1;
    crowdMetaArr[mOff + 2] = SHIBUYA_PEDESTRIANS.scale[i];
    crowdMetaArr[mOff + 3] = SHIBUYA_PEDESTRIANS.seed[i];
  }
  const crowdPosAttr = new THREE.InstancedBufferAttribute(crowdPosArr, 3);
  const crowdColAttr = new THREE.InstancedBufferAttribute(crowdColArr, 3);
  const crowdMetaAttr = new THREE.InstancedBufferAttribute(crowdMetaArr, 4);
  crowdPosAttr.setUsage(THREE.DynamicDrawUsage);
  crowdMetaAttr.setUsage(THREE.DynamicDrawUsage);

  const crowdGeo = new THREE.InstancedBufferGeometry();
  crowdGeo.setAttribute('position', new THREE.BufferAttribute(pedUnit.positions, 3));
  crowdGeo.setAttribute('normal', new THREE.BufferAttribute(pedUnit.normals, 3));
  crowdGeo.setAttribute('aPart', new THREE.BufferAttribute(pedUnit.parts, 1));
  crowdGeo.setAttribute('iPos', crowdPosAttr);
  crowdGeo.setAttribute('iColor', crowdColAttr);
  crowdGeo.setAttribute('iMeta', crowdMetaAttr);
  crowdGeo.instanceCount = 0;
  const crowdMesh = new THREE.Mesh(crowdGeo, crowdMat);
  crowdMesh.name = 'nationwide-living-shibuya-crowd';
  crowdMesh.frustumCulled = false;
  crowdMesh.visible = false;
  group.add(crowdMesh);

  // Preallocated active tree world positions & zero-GC spatial hash grids for streets & foothills
  const activeTreeWx = new Float64Array(MAX_TREES);
  const activeTreeWz = new Float64Array(MAX_TREES);
  const activeTreeBakedY = new Float32Array(MAX_TREES);
  const activeTreeBaseRadius = new Float32Array(MAX_TREES);
  const activeTreeBaseHeight = new Float32Array(MAX_TREES);
  const parkActiveFlags = new Uint8Array(COMPILED_PARKS.length);
  const parkCenterBakedY = new Float32Array(COMPILED_PARKS.length);
  const sortedParkIdx = new Int16Array(COMPILED_PARKS.length);
  const sortedParkDistSq = new Float64Array(COMPILED_PARKS.length);
  const sortedRoadTileIdx = new Int16Array(MAX_SORTED_ROAD_TILES);
  const sortedRoadTileDistSq = new Float64Array(MAX_SORTED_ROAD_TILES);

  // Zero-GC spatial hash grid of nearby road segments (cross-street exclusion + CBD road density)
  const stAx = new Float64Array(MAX_STREET_SEGS);
  const stAz = new Float64Array(MAX_STREET_SEGS);
  const stBx = new Float64Array(MAX_STREET_SEGS);
  const stBz = new Float64Array(MAX_STREET_SEGS);
  const stHalfW = new Float32Array(MAX_STREET_SEGS);
  const stVisitStamp = new Uint32Array(MAX_STREET_SEGS);
  const roadGridHead = new Int16Array(ROAD_GRID_BUCKETS);
  const roadNodeSeg = new Int16Array(MAX_ROAD_GRID_NODES);
  const roadNodeNext = new Int16Array(MAX_ROAD_GRID_NODES);
  let streetSegCount = 0;
  let roadNodeCount = 0;
  let roadQueryStamp = 1;

  // Zero-GC spatial hash grid of placed active trees (prevents overlapping street/grove trees)
  const treeGridHead = new Int16Array(TREE_GRID_BUCKETS);
  const treeGridNext = new Int16Array(MAX_TREES);

  // Per-MVT-tile birth timestamps for pop-free 0.65 s street-tree fade-in
  const roadTileBirthTimes = new Map<string, number>();
  const activeRoadKeysScratch = new Set<string>();

  let activeTreeCount = 0;
  let treeReseatCursor = 0;
  let lastTreeTier = -1;
  let treeDelayFrames = 0;
  let previousCamX = NaN;
  let previousCamZ = NaN;
  let lastTreeRoadSig = -1;
  let lastTreeRoadTileCount = 0;
  let lastTreeRebuildTime = -10;
  let lastClusterAnchorWx = NaN;
  let lastClusterAnchorWz = NaN;
  let lastFoothillActualMaxRSq = FOOTHILL_GEN_RADIUS_M * FOOTHILL_GEN_RADIUS_M;
  let clusterAnchorBakedY = 0;
  let lastMaxTreeElev = TREE_HARD_MAX_ELEV_M;

  // Floating-origin & state tracking
  let disposed = false;
  let simTime = 0;
  let anchorWx = NaN;
  let anchorWz = NaN;
  let lastRoadBuildWx = NaN;
  let lastRoadBuildWz = NaN;
  let lastRoadTileSig = -1;
  let lastTrafficLightCount = 0;
  let lastShinkansenCarCount = 0;
  let lastShipCount = 0;

  function safeGround(wx: number, wz: number): number {
    const h = groundAt(wx, wz);
    return Number.isFinite(h) ? h : 0;
  }

  function isWaterAt(wx: number, wz: number): boolean {
    if (!sampleWater) return false;
    const w = sampleWater(wx, wz);
    return Number.isFinite(w) && w > 0.25;
  }

  function computeRoadPathsSignature(tiles: readonly LoadedRoadPathTile[]): number {
    let h = tiles.length * 2654435761;
    for (let i = 0; i < tiles.length; i++) {
      const t = tiles[i];
      h = (Math.imul(h ^ (t.pathCount + 17), 2246822507) + Math.round(t.yOffset * 10) + Math.round(t.centerWx)) | 0;
    }
    return h;
  }

  function appendTrafficSegment(
    ax: number, ay: number, az: number,
    bx: number, by: number, bz: number,
    widthM: number,
    speedMps: number,
  ): void {
    if (activeSegCount >= MAX_TRAFFIC_SEGMENTS) return;
    const vx = bx - ax;
    const vz = bz - az;
    const len = Math.hypot(vx, vz);
    if (len < 6.0) return;
    const idx = activeSegCount++;
    segAx[idx] = ax;
    segAy[idx] = ay;
    segAz[idx] = az;
    segBx[idx] = bx;
    segBy[idx] = by;
    segBz[idx] = bz;
    segDx[idx] = vx / len;
    segDz[idx] = vz / len;
    segLen[idx] = len;
    totalSegLen += len;
    segCum[idx] = totalSegLen;
    segHalfLane[idx] = clamp(widthM * 0.23, 1.8, 5.2);
    segSpeed[idx] = speedMps;
  }

  function rebuildTrafficSegmentPool(camWx: number, camWz: number, tiles: readonly LoadedRoadPathTile[]): void {
    activeSegCount = 0;
    totalSegLen = 0;
    lastRoadBuildWx = camWx;
    lastRoadBuildWz = camWz;

    const rPlus = TRAFFIC_RADIUS_M + 400;

    // 1. Guaranteed iconic expressways & bridges (Rainbow Bridge, Shibuya, etc.)
    for (let r = 0; r < COMPILED_GUARANTEED_ROADS.length; r++) {
      const road = COMPILED_GUARANTEED_ROADS[r];
      const dist = Math.hypot(camWx - road.centerWx, camWz - road.centerWz);
      if (dist > rPlus + road.boundR) continue;
      const n = road.ptsX.length;
      for (let i = 1; i < n; i++) {
        const ax = road.ptsX[i - 1];
        const az = road.ptsZ[i - 1];
        const bx = road.ptsX[i];
        const bz = road.ptsZ[i];
        const fyA = road.fixedY[i - 1];
        const fyB = road.fixedY[i];
        const ay = Number.isFinite(fyA) ? fyA : safeGround(ax, az) + 1.1;
        const by = Number.isFinite(fyB) ? fyB : safeGround(bx, bz) + 1.1;
        appendTrafficSegment(ax, ay, az, bx, by, bz, road.spec.widthM, road.spec.speedMps);
      }
    }

    // 2. Live loaded MVT major road polylines within 3 km of camera
    const maxTileDist = TRAFFIC_RADIUS_M + 350;
    for (let tIdx = 0; tIdx < tiles.length && activeSegCount < MAX_TRAFFIC_SEGMENTS; tIdx++) {
      const tile = tiles[tIdx];
      const dxT = tile.centerWx - camWx;
      const dzT = tile.centerWz - camWz;
      if (dxT * dxT + dzT * dzT > maxTileDist * maxTileDist) continue;

      const pts = tile.points;
      const spans = tile.spans;
      const yOff = tile.yOffset;
      const cwx = tile.centerWx;
      const cwz = tile.centerWz;

      for (let p = 0; p < tile.pathCount && activeSegCount < MAX_TRAFFIC_SEGMENTS; p++) {
        const sOff = p * 4;
        const ptStart = spans[sOff];
        const ptCount = spans[sOff + 1];
        const widthM = spans[sOff + 2];
        const flags = spans[sOff + 3];
        const isMotorway = (flags & 1) !== 0;
        const speed = isMotorway ? 20.0 : widthM >= 14 ? 14.5 : 11.0;

        for (let k = 1; k < ptCount && activeSegCount < MAX_TRAFFIC_SEGMENTS; k++) {
          const i0 = (ptStart + k - 1) * 3;
          const i1 = (ptStart + k) * 3;
          const ax = cwx + pts[i0];
          const ay = pts[i0 + 1] + yOff + 0.85;
          const az = cwz + pts[i0 + 2];
          const bx = cwx + pts[i1];
          const by = pts[i1 + 1] + yOff + 0.85;
          const bz = cwz + pts[i1 + 2];
          appendTrafficSegment(ax, ay, az, bx, by, bz, widthM, speed);
        }
      }
    }
  }

  function updateTraffic(
    camWx: number,
    camWz: number,
    tier: number,
    roadTiles: readonly LoadedRoadPathTile[],
    sig: number,
  ): void {
    const movedFar =
      !Number.isFinite(lastRoadBuildWx) ||
      Math.hypot(camWx - lastRoadBuildWx, camWz - lastRoadBuildWz) > 350;

    if (sig !== lastRoadTileSig || movedFar) {
      lastRoadTileSig = sig;
      rebuildTrafficSegmentPool(camWx, camWz, roadTiles);
    }

    if (activeSegCount === 0 || totalSegLen <= 10) {
      trafficGeo.setDrawRange(0, 0);
      trafficMesh.visible = false;
      lastTrafficLightCount = 0;
      activeTrafficVehicleCount = 0;
      return;
    }

    const tierCap = tier <= 0 ? 120 : tier === 1 ? 220 : tier === 2 ? 360 : MAX_TRAFFIC_VEHICLES;
    const densityTarget = Math.min(tierCap, Math.max(12, Math.floor(totalSegLen / 42)));

    let outVert = 0;
    for (let v = 0; v < densityTarget; v++) {
      const dirSign = vehDirSign[v];
      const baseDist = vehPhase0[v] * totalSegLen;
      const avgSpeed = 14.5 * vehSpeedMul[v];
      let d = (baseDist + dirSign * simTime * avgSpeed) % totalSegLen;
      if (d < 0) d += totalSegLen;

      // Binary search cumulative segment length (O(log N), zero alloc)
      let lo = 0;
      let hi = activeSegCount - 1;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (segCum[mid] < d) lo = mid + 1;
        else hi = mid;
      }
      const prevCum = lo > 0 ? segCum[lo - 1] : 0;
      const frac = clamp((d - prevCum) / Math.max(1e-4, segLen[lo]), 0, 1);

      const dx = segDx[lo] * dirSign;
      const dz = segDz[lo] * dirSign;
      // Japan left-hand driving: left of (dx, dz) in (+X East, +Z South) is (dz, -dx)
      const laneOff = segHalfLane[lo];
      const cx = segAx[lo] + (segBx[lo] - segAx[lo]) * frac + dz * laneOff;
      const cy = segAy[lo] + (segBy[lo] - segAy[lo]) * frac;
      const cz = segAz[lo] + (segBz[lo] - segAz[lo]) * frac - dx * laneOff;

      // Store exact live rendered vehicle state for zero-GC spatial audio sampling
      liveVehWx[v] = cx;
      liveVehWy[v] = cy;
      liveVehWz[v] = cz;
      liveVehVx[v] = dx * avgSpeed;
      liveVehVz[v] = dz * avgSpeed;
      liveVehSpeed[v] = avgSpeed;

      // Local anchor-relative coords
      const lx = cx - anchorWx;
      const lz = cz - anchorWz;

      // Headlight (front +1.8 m)
      const hOff = outVert * 3;
      trafficPosArr[hOff] = lx + dx * 1.8;
      trafficPosArr[hOff + 1] = cy;
      trafficPosArr[hOff + 2] = lz + dz * 1.8;
      trafficDirArr[hOff] = dx;
      trafficDirArr[hOff + 1] = dz;
      trafficDirArr[hOff + 2] = 1.0;
      outVert++;

      // Taillight (rear -1.8 m)
      const tOff = outVert * 3;
      trafficPosArr[tOff] = lx - dx * 1.8;
      trafficPosArr[tOff + 1] = cy;
      trafficPosArr[tOff + 2] = lz - dz * 1.8;
      trafficDirArr[tOff] = dx;
      trafficDirArr[tOff + 1] = dz;
      trafficDirArr[tOff + 2] = 0.0;
      outVert++;
    }

    activeTrafficVehicleCount = densityTarget;
    trafficPosAttr.needsUpdate = true;
    trafficDirAttr.needsUpdate = true;
    trafficGeo.setDrawRange(0, outVert);
    trafficMesh.visible = outVert > 0;
    lastTrafficLightCount = outVert;
  }

  // Sample the same datum as the landmark, including the approach as a
  // complete car crosses the last pier. Ease back to DEM outside that span.
  function railHeight(wx: number, wz: number, fuji: boolean, deckY: number, fixedDeckY: number): number {
    if (Number.isFinite(fixedDeckY)) return fixedDeckY;
    if (!fuji) return safeGround(wx, wz) + 6.5;
    const d = Math.abs(wx - FUJI_VIADUCT.x);
    if (d <= 100) return deckY;
    const groundY = safeGround(wx, wz) + 6.5;
    if (d >= 340) return groundY;
    return deckY + (groundY - deckY) * smoothstep01((d - 100) / 240);
  }

  function updateShinkansen(camWx: number, camWz: number, tier: number): void {
    const trainsPerCorridor = tier <= 1 ? 2 : tier === 2 ? 3 : 4;
    let outCar = 0;
    let outConsist = 0;

    for (let c = 0; c < COMPILED_CORRIDORS.length; c++) {
      const cor = COMPILED_CORRIDORS[c];
      const dist = Math.hypot(camWx - cor.centerWx, camWz - cor.centerWz);
      if (dist > CORRIDOR_ACTIVE_RADIUS_M + cor.boundR) continue;

      const nCars = cor.spec.carsPerTrain;
      const carLen = cor.carLenM;
      const carPitch = cor.carPitchM;
      const trainSpan = nCars * carPitch;
      const pad = cor.isShinkansen ? 400 : 120;
      const loopLen = cor.totalLen + trainSpan + pad;

      const fuji = cor.viaductDistance >= 0;
      const deckY = fuji ? Math.max(0, safeGround(FUJI_VIADUCT.x, FUJI_VIADUCT.z)) + 3.5 : 0;
      const nearViaduct = fuji && Math.hypot(camWx - FUJI_VIADUCT.x, camWz - FUJI_VIADUCT.z) < 650;
      const services = cor.isShinkansen
        ? (nearViaduct ? 4 : trainsPerCorridor)
        : (tier <= 0 ? 1 : 2);
      for (let s = 0; s < services; s++) {
        if (outCar + nCars > MAX_SHINKANSEN_CARS) break;
        const dirSign = (s & 1) === 0 ? 1 : -1;
        const phaseOffset = ((s + 0.37 * c) / services) * loopLen;
        let headDist = (simTime * cor.spec.speedMps + phaseOffset) % loopLen;
        if (dirSign < 0) headDist = loopLen - headDist;
        headDist -= pad * 0.5;
        if (nearViaduct) {
          // Two services per direction on a repeating 2.4 km straight.
          // Interleaving the opposing lanes gives a pass every ~8 seconds.
          const phase = (simTime * cor.spec.speedMps + s * 600 + 1100) % 2400;
          headDist = cor.viaductDistance + dirSign * (phase - 1200);
        }

        let renderedCars = 0;
        let firstCarDist = 0;
        let lastCarDist = 0;

        for (let k = 0; k < nCars; k++) {
          const carDist = headDist - dirSign * (k * carPitch);
          if (carDist < 0 || carDist > cor.totalLen) continue;

          if (renderedCars === 0) firstCarDist = carDist;
          lastCarDist = carDist;
          renderedCars++;

          samplePolylineInto(cor.ptsX, cor.ptsZ, cor.cumLen, cor.totalLen, carDist);
          const dx = _sampleOut.dx * dirSign;
          const dz = _sampleOut.dz * dirSign;
          // Left-hand double-track offset (±2.2 m)
          const wx = _sampleOut.x + dz * 2.2;
          const wz = _sampleOut.z - dx * 2.2;
          const spanU = cor.totalLen > 1 ? Math.abs(carDist / cor.totalLen - 0.5) * 2.0 : 0;
          const fixedY = Number.isFinite(cor.fixedDeckY)
            ? cor.fixedDeckY + cor.fixedDeckCamberM * Math.max(0, 1 - spanU * spanU)
            : NaN;
          const wy = railHeight(wx, wz, fuji, deckY, fixedY);

          const off = outCar * 3;
          shinkPosArr[off] = wx - anchorWx;
          shinkPosArr[off + 1] = wy;
          shinkPosArr[off + 2] = wz - anchorWz;

          shinkDirArr[off] = dx;
          shinkDirArr[off + 1] = dz;
          shinkDirArr[off + 2] = carLen;

          shinkMetaArr[off] = cor.liveryId;
          shinkMetaArr[off + 1] = k === 0 ? 1.0 : k === nCars - 1 ? -1.0 : 0.0;
          shinkMetaArr[off + 2] = cor.bodyScale;
          outCar++;
        }

        // Record exact live rendered Shinkansen consist midpoint, heading, half-span & speed (zero GC)
        if (cor.isShinkansen && renderedCars > 0 && outConsist < MAX_SHINKANSEN_CONSISTS) {
          const midDist = clamp((firstCarDist + lastCarDist) * 0.5, 0, cor.totalLen);
          samplePolylineInto(cor.ptsX, cor.ptsZ, cor.cumLen, cor.totalLen, midDist);
          const mdx = _sampleOut.dx * dirSign;
          const mdz = _sampleOut.dz * dirSign;
          const mwx = _sampleOut.x + mdz * 2.2;
          const mwz = _sampleOut.z - mdx * 2.2;
          const mwy = railHeight(mwx, mwz, fuji, deckY, cor.fixedDeckY);

          audioSvcRoute[outConsist] = c;
          audioSvcX[outConsist] = mwx;
          audioSvcY[outConsist] = mwy;
          audioSvcZ[outConsist] = mwz;
          audioSvcDx[outConsist] = mdx;
          audioSvcDz[outConsist] = mdz;
          audioSvcHalfSpan[outConsist] = (renderedCars * carPitch) * 0.5;
          audioSvcSpeed[outConsist] = cor.spec.speedMps;
          audioSvcDir[outConsist] = dirSign;
          audioSvcVisible[outConsist] = 1;
          audioSvcState[outConsist] = 1; // Elevated Shinkansen viaduct (never grade crossing)
          outConsist++;
        }
      }
    }

    audioTrainFleet.serviceCount = outConsist;
    shinkGeo.instanceCount = outCar;
    shinkMesh.visible = outCar > 0;
    if (outCar > 0) {
      shinkPosAttr.needsUpdate = true;
      shinkDirAttr.needsUpdate = true;
      shinkMetaAttr.needsUpdate = true;
    }
    lastShinkansenCarCount = outCar;
  }

  function updateShips(camWx: number, camWz: number, tier: number): void {
    const shipsPerLane = tier <= 0 ? 1 : tier === 1 ? 2 : 3;
    let outShip = 0;

    for (let l = 0; l < COMPILED_HARBOR_LANES.length; l++) {
      const lane = COMPILED_HARBOR_LANES[l];
      const dist = Math.hypot(camWx - lane.centerWx, camWz - lane.centerWz);
      if (dist > HARBOR_ACTIVE_RADIUS_M + lane.boundR) continue;

      const total = lane.totalLen;
      const cycle = total * 2;
      const waterSurfaceY = Number.isFinite(lane.spec.waterY) ? (lane.spec.waterY as number) : 0;
      for (let s = 0; s < shipsPerLane; s++) {
        if (outShip >= MAX_SHIPS) break;
        const phase = deterministicHash01(l * 31 + s, 17, 9);
        const raw = (simTime * lane.spec.speedMps + phase * cycle) % cycle;
        const goingBack = raw > total;
        const d = goingBack ? cycle - raw : raw;
        const dirSign = goingBack ? -1 : 1;

        samplePolylineInto(lane.ptsX, lane.ptsZ, lane.cumLen, total, d);
        const dx = _sampleOut.dx * dirSign;
        const dz = _sampleOut.dz * dirSign;
        // Starboard separation between outbound & return vessels (22 m)
        const wx = _sampleOut.x - dz * 22.0;
        const wz = _sampleOut.z + dx * 22.0;

        const off = outShip * 3;
        shipPosArr[off] = wx - anchorWx;
        shipPosArr[off + 1] = waterSurfaceY + 0.15;
        shipPosArr[off + 2] = wz - anchorWz;

        shipDirArr[off] = dx;
        shipDirArr[off + 1] = dz;
        shipDirArr[off + 2] = lane.spec.shipScale;

        shipStyleArr[off] = lane.spec.hullType;
        shipStyleArr[off + 1] = phase;
        shipStyleArr[off + 2] = 1.0;
        outShip++;
      }
    }

    shipGeo.instanceCount = outShip;
    shipMesh.visible = outShip > 0;
    if (outShip > 0) {
      shipPosAttr.needsUpdate = true;
      shipDirAttr.needsUpdate = true;
      shipStyleAttr.needsUpdate = true;
    }
    lastShipCount = outShip;
  }

  function updateShibuyaCrowd(
    camWx: number,
    camWz: number,
    tier: number,
    sx: number,
    sy: number,
    reducedMotion: boolean,
  ): void {
    const dxCam = camWx - SHIBUYA_SCRAMBLE_CENTER.x;
    const dzCam = camWz - SHIBUYA_SCRAMBLE_CENTER.z;
    if (dxCam * dxCam + dzCam * dzCam > SHIBUYA_CROWD_RADIUS_SQ) {
      if (crowdMesh.visible) {
        crowdMesh.visible = false;
        crowdGeo.instanceCount = 0;
      }
      return;
    }

    // Rain reactivity: direct env.uRain when present (> 0.15), otherwise inferred from rain/snow/storm haze density
    const rawRain = (env as SceneEnv & { uRain?: { value: number } }).uRain?.value;
    if (typeof rawRain === 'number' && Number.isFinite(rawRain)) {
      uShibuyaRain.value = rawRain > 0.15 ? clamp((rawRain - 0.15) / 0.25, 0.35, 1.0) : 0;
    } else {
      const fogD = Number.isFinite(env.uFogDensity?.value) ? env.uFogDensity.value : 4.5e-5;
      uShibuyaRain.value = clamp((fogD - 6.4e-5) / 0.8e-5, 0, 1);
    }

    const activeCount =
      tier <= 0 ? 110 : tier === 1 ? 150 : tier === 2 ? 190 : MAX_SHIBUYA_PEDESTRIANS;
    const baseRelX = SHIBUYA_SCRAMBLE_CENTER.x - anchorWx;
    const baseRelZ = SHIBUYA_SCRAMBLE_CENTER.z - anchorWz;
    const shibuyaBaseY = Math.max(0, safeGround(SHIBUYA_SCRAMBLE_CENTER.x, SHIBUYA_SCRAMBLE_CENTER.z));
    const invSx = 1 / sx;
    const invSy = 1 / sy;

    // 24 s Shibuya traffic-light cycle: Phase A (0..13 s) Scramble GREEN, Phase B (13..24 s) Vehicles GREEN
    const tPhase = simTime + SHIBUYA_PHASE_OFFSET_S;
    const cycleIdx = Math.floor(tPhase / SHIBUYA_CYCLE_S);
    const cycleT = tPhase - cycleIdx * SHIBUYA_CYCLE_S;
    const reverse = (cycleIdx & 1) === 1;
    const isPedGreen = cycleT < SHIBUYA_PED_GREEN_S;
    const P = SHIBUYA_PEDESTRIANS;

    for (let i = 0; i < activeCount; i++) {
      let rawU: number;
      if (isPedGreen) {
        rawU = clamp((cycleT - P.delay[i]) / P.walkDur[i], 0, 1);
      } else {
        rawU = 1.0;
      }

      const walking = isPedGreen && rawU > 0 && rawU < 1;
      const eased =
        rawU <= 0
          ? 0
          : rawU >= 1
            ? 1
            : rawU * 0.75 + smoothstep01(rawU) * 0.25;
      const prog = reverse ? 1 - eased : eased;
      const sinP = Math.sin(prog * Math.PI);
      const cosP = Math.cos(prog * Math.PI);

      const abx = P.bx[i] - P.ax[i];
      const abz = P.bz[i] - P.az[i];
      const bxBow = P.bowX[i];
      const bzBow = P.bowZ[i];

      let lx = P.ax[i] + abx * prog + bxBow * sinP;
      let lz = P.az[i] + abz * prog + bzBow * sinP;

      // Analytical path tangent for natural facing direction
      let tx = abx + bxBow * Math.PI * cosP;
      let tz = abz + bzBow * Math.PI * cosP;
      if (reverse) {
        tx = -tx;
        tz = -tz;
      }
      // During Phase B wait, pedestrians face back across the intersection toward the next green signal
      if (!isPedGreen) {
        tx = -tx;
        tz = -tz;
      }
      const tLen = Math.hypot(tx, tz);
      const dirX = tLen > 1e-4 ? tx / tLen : 0;
      const dirZ = tLen > 1e-4 ? tz / tLen : 1;

      let bobY = 0;
      if (walking && !reducedMotion) {
        const stride = Math.sin(simTime * P.strideFreq[i] + P.phase[i] * 6.28318);
        bobY = Math.abs(stride) * 0.14;
        const weave = sinP * Math.sin(simTime * 1.4 + P.phase[i] * 12.0) * 0.24;
        lx += dirZ * weave;
        lz -= dirX * weave;
      }

      // Smoothly step from elevated corner sidewalk (+2.50 m) down onto zebra asphalt (+1.25 m)
      // matching the upgraded 1.25 m voxel Shibuya Scramble diorama to the centimetre.
      const minAbs = Math.min(Math.abs(lx), Math.abs(lz));
      const curbT = clamp((minAbs - 12.6) / 0.6, 0, 1);
      const curbLift = smoothstep01(curbT) * 1.25;

      const pOff = i * 3;
      crowdPosArr[pOff] = baseRelX + lx * invSx;
      crowdPosArr[pOff + 1] = shibuyaBaseY + 1.25 + curbLift + bobY;
      crowdPosArr[pOff + 2] = baseRelZ + lz * invSy;

      const mOff = i * 4;
      crowdMetaArr[mOff] = dirX;
      crowdMetaArr[mOff + 1] = dirZ;
    }

    crowdGeo.instanceCount = activeCount;
    crowdPosAttr.needsUpdate = true;
    crowdMetaAttr.needsUpdate = true;
    crowdMesh.visible = true;
  }

  function appendRoadExclusionSegment(
    ax: number, az: number,
    bx: number, bz: number,
    halfW: number,
  ): void {
    if (streetSegCount >= MAX_STREET_SEGS) return;
    const segIdx = streetSegCount++;
    stAx[segIdx] = ax;
    stAz[segIdx] = az;
    stBx[segIdx] = bx;
    stBz[segIdx] = bz;
    stHalfW[segIdx] = halfW;

    const minCx = Math.floor(Math.min(ax, bx) / ROAD_GRID_CELL_M);
    const maxCx = Math.min(minCx + 6, Math.floor(Math.max(ax, bx) / ROAD_GRID_CELL_M));
    const minCz = Math.floor(Math.min(az, bz) / ROAD_GRID_CELL_M);
    const maxCz = Math.min(minCz + 6, Math.floor(Math.max(az, bz) / ROAD_GRID_CELL_M));
    for (let cz = minCz; cz <= maxCz; cz++) {
      for (let cx = minCx; cx <= maxCx; cx++) {
        if (roadNodeCount >= MAX_ROAD_GRID_NODES) return;
        const b = hashCellBucket(cx, cz, ROAD_GRID_MASK);
        const node = roadNodeCount++;
        roadNodeSeg[node] = segIdx;
        roadNodeNext[node] = roadGridHead[b];
        roadGridHead[b] = node;
      }
    }
  }

  function rebuildRoadExclusionGrid(
    camWx: number,
    camWz: number,
    roadTiles: readonly LoadedRoadPathTile[],
  ): void {
    streetSegCount = 0;
    roadNodeCount = 0;
    roadGridHead.fill(-1);

    const gridRadius = FOOTHILL_GEN_RADIUS_M + 350;
    const gridRadiusSq = gridRadius * gridRadius;

    // 1. Nearby guaranteed iconic roads (prevents woodland clusters spawning on arterials/expressways)
    for (let r = 0; r < COMPILED_GUARANTEED_ROADS.length && streetSegCount < MAX_STREET_SEGS; r++) {
      const road = COMPILED_GUARANTEED_ROADS[r];
      const dist = Math.hypot(camWx - road.centerWx, camWz - road.centerWz);
      if (dist > gridRadius + road.boundR) continue;
      const halfW = road.spec.widthM * 0.5;
      const n = road.ptsX.length;
      for (let i = 1; i < n && streetSegCount < MAX_STREET_SEGS; i++) {
        appendRoadExclusionSegment(road.ptsX[i - 1], road.ptsZ[i - 1], road.ptsX[i], road.ptsZ[i], halfW);
      }
    }

    // 2. Loaded MVT road polylines within procedural tree range
    for (let tIdx = 0; tIdx < roadTiles.length && streetSegCount < MAX_STREET_SEGS; tIdx++) {
      const tile = roadTiles[tIdx];
      const dxT = tile.centerWx - camWx;
      const dzT = tile.centerWz - camWz;
      if (dxT * dxT + dzT * dzT > gridRadiusSq) continue;
      const pts = tile.points;
      const spans = tile.spans;
      const cwx = tile.centerWx;
      const cwz = tile.centerWz;
      for (let p = 0; p < tile.pathCount && streetSegCount < MAX_STREET_SEGS; p++) {
        const sOff = p * 4;
        const ptStart = spans[sOff];
        const ptCount = spans[sOff + 1];
        const halfW = spans[sOff + 2] * 0.5;
        for (let k = 1; k < ptCount && streetSegCount < MAX_STREET_SEGS; k++) {
          const i0 = (ptStart + k - 1) * 3;
          const i1 = (ptStart + k) * 3;
          appendRoadExclusionSegment(
            cwx + pts[i0],
            cwz + pts[i0 + 2],
            cwx + pts[i1],
            cwz + pts[i1 + 2],
            halfW,
          );
        }
      }
    }
  }

  /**
   * Returns `-1` when `(wx, wz)` intrudes closer than `halfW + extraMarginM` to any road segment,
   * otherwise returns the count of distinct major road segments within `140 m` (for CBD detection).
   */
  function queryRoadContext(wx: number, wz: number, extraMarginM: number): number {
    if (streetSegCount === 0) return 0;
    roadQueryStamp++;
    if (roadQueryStamp >= 0xfffffff0) {
      stVisitStamp.fill(0);
      roadQueryStamp = 1;
    }
    const stamp = roadQueryStamp;
    const baseCx = Math.floor(wx / ROAD_GRID_CELL_M);
    const baseCz = Math.floor(wz / ROAD_GRID_CELL_M);
    const cbdRadiusSq = 140 * 140;
    let nearbyCount = 0;

    for (let dz = -1; dz <= 1; dz++) {
      for (let dx = -1; dx <= 1; dx++) {
        let node = roadGridHead[hashCellBucket(baseCx + dx, baseCz + dz, ROAD_GRID_MASK)];
        while (node !== -1) {
          const s = roadNodeSeg[node];
          node = roadNodeNext[node];
          if (stVisitStamp[s] === stamp) continue;
          stVisitStamp[s] = stamp;

          const d2 = distSqPointToSegment(wx, wz, stAx[s], stAz[s], stBx[s], stBz[s]);
          const clear = stHalfW[s] + extraMarginM;
          if (d2 < clear * clear) return -1;
          if (d2 <= cbdRadiusSq) nearbyCount++;
        }
      }
    }
    return nearbyCount;
  }

  function hasNearbyPlacedTree(wx: number, wz: number, minDistM: number): boolean {
    const minDistSq = minDistM * minDistM;
    const baseCx = Math.floor(wx / TREE_GRID_CELL_M);
    const baseCz = Math.floor(wz / TREE_GRID_CELL_M);
    for (let dz = -1; dz <= 1; dz++) {
      for (let dx = -1; dx <= 1; dx++) {
        let idx = treeGridHead[hashCellBucket(baseCx + dx, baseCz + dz, TREE_GRID_MASK)];
        while (idx !== -1) {
          const ddx = wx - activeTreeWx[idx];
          const ddz = wz - activeTreeWz[idx];
          if (ddx * ddx + ddz * ddz < minDistSq) return true;
          idx = treeGridNext[idx];
        }
      }
    }
    return false;
  }

  function pushActiveTree(
    twx: number,
    gy: number,
    twz: number,
    radius: number,
    height: number,
    biome: number,
    isPark: number,
    r: number,
    g: number,
    b: number,
    seasonVal: number,
    birthTime: number,
  ): void {
    if (activeTreeCount >= MAX_TREES) return;
    const idx = activeTreeCount++;

    activeTreeWx[idx] = twx;
    activeTreeWz[idx] = twz;
    activeTreeBakedY[idx] = gy;
    activeTreeBaseRadius[idx] = radius;
    activeTreeBaseHeight[idx] = height;

    const pOff = idx * 3;
    treePosArr[pOff] = twx - anchorWx;
    treePosArr[pOff + 1] = gy - 0.35; // slight subterranean seat for sloped hills
    treePosArr[pOff + 2] = twz - anchorWz;

    const sOff = idx * 4;
    treeScaleArr[sOff] = radius;
    treeScaleArr[sOff + 1] = height;
    treeScaleArr[sOff + 2] = biome + (isPark > 0 ? 4.0 : 0.0);
    treeScaleArr[sOff + 3] = birthTime;

    treeTintArr[sOff] = r;
    treeTintArr[sOff + 1] = g;
    treeTintArr[sOff + 2] = b;
    treeTintArr[sOff + 3] = seasonVal;

    // Register in 20 m spatial proximity grid (zero alloc)
    const bucket = hashCellBucket(
      Math.floor(twx / TREE_GRID_CELL_M),
      Math.floor(twz / TREE_GRID_CELL_M),
      TREE_GRID_MASK,
    );
    treeGridNext[idx] = treeGridHead[bucket];
    treeGridHead[bucket] = idx;
  }

  function syncRoadTileBirthTimes(
    roadTiles: readonly LoadedRoadPathTile[],
    immediateBorn: boolean,
  ): void {
    const bornTime = immediateBorn ? simTime - 10.0 : simTime;
    activeRoadKeysScratch.clear();
    for (let i = 0; i < roadTiles.length; i++) {
      const key = roadTiles[i].key;
      activeRoadKeysScratch.add(key);
      if (!roadTileBirthTimes.has(key)) {
        roadTileBirthTimes.set(key, bornTime);
      } else if (immediateBorn) {
        roadTileBirthTimes.set(key, bornTime);
      }
    }
    for (const key of roadTileBirthTimes.keys()) {
      if (!activeRoadKeysScratch.has(key)) {
        roadTileBirthTimes.delete(key);
      }
    }
  }

  function rebuildActiveTrees(
    camWx: number,
    camWz: number,
    tier: number,
    roadTiles: readonly LoadedRoadPathTile[],
    roadSig: number,
    immediateBorn: boolean,
  ): void {
    const cfg = TREE_TIER_BUDGETS[clamp(tier, 0, TREE_TIER_BUDGETS.length - 1)];
    const totalCap = Math.min(MAX_TREES, cfg.totalCap);
    const maxTreeElev = computeMaxTreeElevationM(env, TREE_HARD_MAX_ELEV_M);
    const maxFoothillElev = Math.min(FOOTHILL_HARD_MAX_ELEV_M, maxTreeElev);

    const prevClusterWx = lastClusterAnchorWx;
    const prevClusterWz = lastClusterAnchorWz;
    const prevFoothillMaxRSq = lastFoothillActualMaxRSq;
    const hasPrevCluster =
      !immediateBorn && Number.isFinite(prevClusterWx) && Number.isFinite(prevClusterWz);

    treeMat.uniforms.uTreeFadeInner.value = cfg.fadeInnerM;
    treeMat.uniforms.uTreeFadeOuter.value = cfg.fadeOuterM;

    activeTreeCount = 0;
    treeReseatCursor = 0;
    treeGridHead.fill(-1);
    lastTreeTier = tier;
    lastTreeRoadSig = roadSig;
    lastTreeRoadTileCount = roadTiles.length;
    lastTreeRebuildTime = simTime;
    lastMaxTreeElev = maxTreeElev;
    lastClusterAnchorWx = camWx;
    lastClusterAnchorWz = camWz;
    lastFoothillActualMaxRSq = 0;
    clusterAnchorBakedY = safeGround(camWx, camWz);

    const alreadyBorn = simTime - 10.0;
    syncRoadTileBirthTimes(roadTiles, immediateBorn);

    // --- Pass 1: Iconic Nationwide Parks & Groves (closest-first, emitted at index 0..N-1) ---
    let activeParkCount = 0;
    for (let p = 0; p < COMPILED_PARKS.length; p++) {
      const park = COMPILED_PARKS[p];
      const dx = camWx - park.wx;
      const dz = camWz - park.wz;
      const distSq = dx * dx + dz * dz;
      const maxR = PARK_ACTIVE_RADIUS_M + park.spec.radiusM;
      const isActive = distSq <= maxR * maxR;
      parkActiveFlags[p] = isActive ? 1 : 0;
      if (!isActive) continue;
      parkCenterBakedY[p] = safeGround(park.wx, park.wz);
      sortedParkIdx[activeParkCount] = p;
      sortedParkDistSq[activeParkCount] = distSq;
      activeParkCount++;
    }
    // Insertion sort (<= 34 parks, zero alloc) so nearest parks always get priority
    for (let i = 1; i < activeParkCount; i++) {
      const idx = sortedParkIdx[i];
      const d2 = sortedParkDistSq[i];
      let j = i - 1;
      while (j >= 0 && sortedParkDistSq[j] > d2) {
        sortedParkIdx[j + 1] = sortedParkIdx[j];
        sortedParkDistSq[j + 1] = sortedParkDistSq[j];
        j--;
      }
      sortedParkIdx[j + 1] = idx;
      sortedParkDistSq[j + 1] = d2;
    }

    const parkLimit = Math.min(totalCap, cfg.parkMax);
    for (let k = 0; k < activeParkCount && activeTreeCount < parkLimit; k++) {
      const park = COMPILED_PARKS[sortedParkIdx[k]];
      const targetN = Math.min(park.count, Math.max(8, Math.floor(park.count * cfg.parkDensity)));
      let emitted = 0;
      for (let i = 0; i < park.count && emitted < targetN && activeTreeCount < parkLimit; i++) {
        const twx = park.treeWx[i];
        const twz = park.treeWz[i];
        const gy = safeGround(twx, twz);
        if (gy <= TREE_MIN_GROUND_Y_M || gy > maxTreeElev || isWaterAt(twx, twz)) continue;
        pushActiveTree(
          twx, gy, twz,
          park.treeRadius[i],
          park.treeHeight[i],
          park.treeBiome[i],
          1,
          park.treeTintR[i],
          park.treeTintG[i],
          park.treeTintB[i],
          park.treeSeason[i],
          alreadyBorn,
        );
        emitted++;
      }
    }

    // Build shared road spatial hash grid once for both street-tree cross-road checks & CBD culling
    rebuildRoadExclusionGrid(camWx, camWz, roadTiles);

    // --- Pass 2: Procedural Urban Street & Boulevard Avenue Trees (from loaded MVT roads) ---
    const streetBudget = Math.min(cfg.streetMax, totalCap - activeTreeCount);
    if (streetBudget > 0 && roadTiles.length > 0) {
      const maxTileDist = STREET_TREE_RADIUS_M + 350;
      const maxTileDistSq = maxTileDist * maxTileDist;
      const streetRadiusSq = STREET_TREE_RADIUS_M * STREET_TREE_RADIUS_M;
      const spacing = cfg.streetSpacingM;

      let nearTileCount = 0;
      for (let i = 0; i < roadTiles.length && nearTileCount < MAX_SORTED_ROAD_TILES; i++) {
        const tile = roadTiles[i];
        const dx = tile.centerWx - camWx;
        const dz = tile.centerWz - camWz;
        const d2 = dx * dx + dz * dz;
        if (d2 > maxTileDistSq) continue;
        sortedRoadTileIdx[nearTileCount] = i;
        sortedRoadTileDistSq[nearTileCount] = d2;
        nearTileCount++;
      }
      for (let i = 1; i < nearTileCount; i++) {
        const idx = sortedRoadTileIdx[i];
        const d2 = sortedRoadTileDistSq[i];
        let j = i - 1;
        while (j >= 0 && sortedRoadTileDistSq[j] > d2) {
          sortedRoadTileIdx[j + 1] = sortedRoadTileIdx[j];
          sortedRoadTileDistSq[j + 1] = sortedRoadTileDistSq[j];
          j--;
        }
        sortedRoadTileIdx[j + 1] = idx;
        sortedRoadTileDistSq[j + 1] = d2;
      }

      let streetEmitted = 0;
      for (let ti = 0; ti < nearTileCount && streetEmitted < streetBudget && activeTreeCount < totalCap; ti++) {
        const tile = roadTiles[sortedRoadTileIdx[ti]];
        const tileBirth = roadTileBirthTimes.get(tile.key) ?? alreadyBorn;
        const pts = tile.points;
        const spans = tile.spans;
        const cwx = tile.centerWx;
        const cwz = tile.centerWz;
        const tileSeedX = Math.round(cwx);
        const tileSeedZ = Math.round(cwz);

        for (let p = 0; p < tile.pathCount && streetEmitted < streetBudget && activeTreeCount < totalCap; p++) {
          const sOff = p * 4;
          const ptStart = spans[sOff];
          const ptCount = spans[sOff + 1];
          const widthM = spans[sOff + 2];
          const flags = spans[sOff + 3];
          // Wider boulevards & arterials only; skip elevated bridges/viaducts (flags & 2)
          if (widthM < STREET_TREE_MIN_ROAD_WIDTH_M || (flags & 2) !== 0 || ptCount < 2) continue;

          const baseOffset = widthM * 0.5 + 3.0;
          let distAcc = 0;
          let nextPlant = deterministicHash01(tileSeedX, tileSeedZ, p * 37 + 11) * spacing * 0.85;
          let stationIdx = Math.floor(deterministicHash01(tileSeedX, p, 91) * 2);

          for (let k = 1; k < ptCount && streetEmitted < streetBudget && activeTreeCount < totalCap; k++) {
            const i0 = (ptStart + k - 1) * 3;
            const i1 = (ptStart + k) * 3;
            const ax = cwx + pts[i0];
            const az = cwz + pts[i0 + 2];
            const bx = cwx + pts[i1];
            const bz = cwz + pts[i1 + 2];
            const vx = bx - ax;
            const vz = bz - az;
            const segLen = Math.hypot(vx, vz);
            if (segLen < 2.0) continue;

            const invLen = 1 / segLen;
            const ux = vx * invLen;
            const uz = vz * invLen;
            // Left sidewalk normal in (+X East, +Z South)
            const nx = uz;
            const nz = -ux;
            const segEnd = distAcc + segLen;

            while (nextPlant <= segEnd && streetEmitted < streetBudget && activeTreeCount < totalCap) {
              const along = nextPlant - distAcc;
              const px = ax + ux * along;
              const pz = az + uz * along;
              const qx = Math.round(px * 0.5);
              const qz = Math.round(pz * 0.5);

              const h0 = deterministicHash01(qx, qz, 211);
              const h1 = deterministicHash01(qx, qz, 307);
              const h2 = deterministicHash01(qx, qz, 439);
              const h3 = deterministicHash01(qx, qz, 577);

              const sideSign = (stationIdx & 1) === 0 ? 1 : -1;
              stationIdx++;
              nextPlant += spacing * (0.88 + h0 * 0.24);

              // Natural ~12% gaps for crosswalks, bus bays & intersections
              if (h0 < 0.12) continue;

              const sideOff = baseOffset + (h1 - 0.5) * 1.4;
              const twx = px + nx * sideOff * sideSign;
              const twz = pz + nz * sideOff * sideSign;

              const dCamX = twx - camWx;
              const dCamZ = twz - camWz;
              if (dCamX * dCamX + dCamZ * dCamZ > streetRadiusSq) continue;
              if (isInsideLandmarkExclusion(twx, twz) || inAirportClearing(twx, twz)) continue;
              if (queryRoadContext(twx, twz, 1.8) < 0) continue;
              if (hasNearbyPlacedTree(twx, twz, 12.0)) continue;
              if (sampleNationwideParkWoodland(twx, twz) > 0.82) continue;

              const gy = safeGround(twx, twz);
              if (gy <= TREE_MIN_GROUND_Y_M || gy > maxTreeElev || isWaterAt(twx, twz)) continue;

              const lat = ORIGIN.lat - twz / M_PER_DEG_LAT;
              let biome = 0;
              let radius: number;
              let height: number;
              let cr: number;
              let cg: number;
              let cb: number;
              let seasonVal = 0;

              if (lat < 29.0) {
                // Okinawa: tropical avenue palms & subtropical banyan broadleaf
                biome = h2 < 0.56 ? 3 : 0;
                radius = 3.0 + h3 * 1.6;
                height = biome === 3 ? 8.0 + h2 * 4.2 : 7.0 + h2 * 3.5;
                cr = 0.070 + h3 * 0.032;
                cg = 0.195 + h2 * 0.060;
                cb = 0.060 + h3 * 0.022;
                seasonVal = 0;
              } else if (lat >= 41.2) {
                // Hokkaido: hardy birch / elm / poplar avenues + occasional spruce conifer
                biome = h2 < 0.30 ? 1 : 0;
                if (biome === 1) {
                  radius = 2.9 + h3 * 1.6;
                  height = 9.5 + h2 * 4.5;
                  cr = 0.048 + h3 * 0.022;
                  cg = 0.120 + h2 * 0.040;
                  cb = 0.066 + h3 * 0.022;
                } else {
                  radius = 3.4 + h3 * 1.8;
                  height = 8.2 + h2 * 4.0;
                  cr = 0.088 + h3 * 0.036;
                  cg = 0.174 + h2 * 0.052;
                  cb = 0.058 + h3 * 0.022;
                  if (h3 < 0.14) seasonVal = 0.65 + 0.30 * h2; // Spring cherry avenue
                }
              } else {
                // Honshu / Shikoku / Kyushu: ginkgo (golden autumn), zelkova & sakura street avenues
                biome = 0;
                radius = 3.4 + h3 * 1.9;
                height = 7.8 + h2 * 4.4;
                cr = 0.085 + h3 * 0.040;
                cg = 0.172 + h2 * 0.056;
                cb = 0.054 + h3 * 0.022;
                if (h2 < 0.22) {
                  seasonVal = 0.68 + 0.32 * h3; // Spring sakura street lining
                } else if (h2 > 0.84) {
                  seasonVal = -(0.45 + 0.35 * h3); // Autumn maple/zelkova crimson accent
                }
              }

              pushActiveTree(
                twx, gy, twz,
                radius, height, biome, 0,
                cr, cg, cb, seasonVal,
                tileBirth,
              );
              streetEmitted++;
            }
            distAcc = segEnd;
          }
        }
      }
    }

    // --- Pass 3: Procedural Foothill, Riverbank & Rural Woodland Clusters (Japan-Wide!) ---
    const foothillBudget = Math.min(cfg.foothillMax, totalCap - activeTreeCount);
    if (foothillBudget > 0) {
      const baseGx = Math.floor(camWx / FOOTHILL_CELL_M);
      const baseGz = Math.floor(camWz / FOOTHILL_CELL_M);
      const effectiveGenRadius = Math.min(FOOTHILL_GEN_RADIUS_M, cfg.fadeOuterM);
      const genRadiusSq = effectiveGenRadius * effectiveGenRadius;
      const offsetCount = FOOTHILL_CELL_OFFSETS.length >> 1;
      let foothillEmitted = 0;
      let actualMaxRSq = 0;

      for (let oi = 0; oi < offsetCount && foothillEmitted < foothillBudget && activeTreeCount < totalCap; oi++) {
        const gx = baseGx + FOOTHILL_CELL_OFFSETS[oi * 2];
        const gz = baseGz + FOOTHILL_CELL_OFFSETS[oi * 2 + 1];

        const h0 = deterministicHash01(gx, gz, 613);
        const h1 = deterministicHash01(gx, gz, 733);
        const cx = (gx + 0.12 + h0 * 0.76) * FOOTHILL_CELL_M;
        const cz = (gz + 0.12 + h1 * 0.76) * FOOTHILL_CELL_M;

        const dCamX = cx - camWx;
        const dCamZ = cz - camWz;
        const cellDistSq = dCamX * dCamX + dCamZ * dCamZ;
        if (cellDistSq > genRadiusSq) continue;

        const groveField = sampleGroveField(cx, cz);
        if (groveField < 0.44) continue;
        if (isInsideLandmarkExclusion(cx, cz) || inAirportClearing(cx, cz)) continue;
        if (sampleNationwideParkWoodland(cx, cz) > 0.55) continue;

        const gy = safeGround(cx, cz);
        if (gy <= FOOTHILL_SEA_SKIP_Y_M || gy > maxFoothillElev || isWaterAt(cx, cz)) continue;

        const roadCount = queryRoadContext(cx, cz, 5.5);
        // Skip on-road positions and dense CBD road cores
        if (roadCount < 0 || roadCount >= 4) continue;

        let slope = 0;
        let clusterCount = 0;
        let isSteepFoothill = false;

        if (gy >= FOOTHILL_LOWLAND_Y_M) {
          const gxY = safeGround(cx + 45, cz);
          const gzY = safeGround(cx, cz + 45);
          slope = Math.hypot(gxY - gy, gzY - gy) * (1 / 45);
          isSteepFoothill = gy >= 60.0 || slope >= 0.14;
          if (isSteepFoothill) {
            clusterCount =
              groveField > 0.72
                ? cfg.maxPerCell
                : groveField > 0.56
                  ? Math.min(2, cfg.maxPerCell)
                  : 1;
          } else {
            if (roadCount > 2 || groveField < 0.50) continue;
            clusterCount = groveField > 0.68 ? Math.min(2, cfg.maxPerCell) : 1;
          }
        } else {
          // Gentle lowlands outside dense MVT road corridors: scattered neighborhood & shrine groves
          if (gy < 2.2 || roadCount > 1 || groveField < 0.66) continue;
          clusterCount = 1;
        }

        for (let ci = 0; ci < clusterCount && foothillEmitted < foothillBudget && activeTreeCount < totalCap; ci++) {
          let twx = cx;
          let twz = cz;
          let tgy = gy;
          let treeDistSq = cellDistSq;
          const th0 = deterministicHash01(gx * 7 + ci, gz * 11 + ci, 827);
          const th1 = deterministicHash01(gx * 13 + ci, gz * 5 + ci, 941);
          const th2 = deterministicHash01(gx * 17 + ci, gz * 19 + ci, 1063);

          if (ci > 0) {
            const ang = th0 * Math.PI * 2;
            const rad = 16.0 + th1 * 20.0;
            twx = cx + Math.cos(ang) * rad;
            twz = cz + Math.sin(ang) * rad;
            const dx2 = twx - camWx;
            const dz2 = twz - camWz;
            treeDistSq = dx2 * dx2 + dz2 * dz2;
            if (treeDistSq > genRadiusSq) continue;
            if (isInsideLandmarkExclusion(twx, twz) || inAirportClearing(twx, twz)) continue;
            if (queryRoadContext(twx, twz, 5.0) < 0) continue;
            tgy = safeGround(twx, twz);
            if (tgy <= FOOTHILL_SEA_SKIP_Y_M || tgy > maxFoothillElev || isWaterAt(twx, twz)) continue;
          }

          if (hasNearbyPlacedTree(twx, twz, 13.5)) continue;

          // Trees newly entering beyond the previous build's reached radius smoothly scale in over 0.65 s
          let birth = alreadyBorn;
          if (hasPrevCluster) {
            const pdx = twx - prevClusterWx;
            const pdz = twz - prevClusterWz;
            if (pdx * pdx + pdz * pdz > prevFoothillMaxRSq) {
              birth = simTime;
            }
          }
          if (treeDistSq > actualMaxRSq) actualMaxRSq = treeDistSq;

          const lat = ORIGIN.lat - twz / M_PER_DEG_LAT;
          let biome = 0;
          let radius: number;
          let height: number;
          let cr: number;
          let cg: number;
          let cb: number;
          let seasonVal = 0;

          if (lat < 29.0) {
            // Okinawa subtropical hills & coastal groves
            biome = th2 < 0.42 ? 3 : 0;
            radius = 3.6 + th0 * 2.4;
            height = biome === 3 ? 9.0 + th1 * 5.8 : 8.2 + th1 * 5.0;
            cr = 0.068 + th0 * 0.032;
            cg = 0.190 + th1 * 0.062;
            cb = 0.058 + th2 * 0.024;
          } else if (lat >= 41.2) {
            // Hokkaido conifer foothills & birch groves
            const coniferShare = isSteepFoothill ? 0.78 : 0.56;
            biome = th2 < coniferShare ? 1 : 0;
            if (biome === 1) {
              radius = 3.4 + th0 * 2.5;
              height = 12.0 + th1 * 8.5;
              cr = 0.044 + th0 * 0.024;
              cg = 0.112 + th1 * 0.044;
              cb = 0.064 + th2 * 0.024;
            } else {
              radius = 4.0 + th0 * 2.8;
              height = 9.0 + th1 * 6.0;
              cr = 0.082 + th0 * 0.036;
              cg = 0.168 + th1 * 0.052;
              cb = 0.056 + th2 * 0.022;
              if (th1 < 0.28) seasonVal = -(0.45 + 0.40 * th0);
            }
          } else {
            // Honshu / Shikoku / Kyushu: denser cedar/cypress stands on steeper foothills, mixed broadleaf/shrine groves below
            const cedarShare = isSteepFoothill ? 0.66 : 0.34;
            biome = th2 < cedarShare ? 2 : 0;
            if (biome === 2) {
              radius = 3.6 + th0 * 2.6;
              height = 11.5 + th1 * 8.5;
              cr = 0.054 + th0 * 0.026;
              cg = 0.122 + th1 * 0.046;
              cb = 0.052 + th2 * 0.020;
            } else {
              radius = 4.3 + th0 * 3.0;
              height = 8.8 + th1 * 6.2;
              cr = 0.078 + th0 * 0.040;
              cg = 0.164 + th1 * 0.056;
              cb = 0.054 + th2 * 0.022;
              if (th0 < 0.10) {
                seasonVal = 0.62 + 0.34 * th1; // Wild yamazakura / village sakura
              } else if (th1 < (isSteepFoothill ? 0.42 : 0.24)) {
                seasonVal = -(0.52 + 0.44 * th0); // Autumn mountain maple
              }
            }
          }

          pushActiveTree(
            twx, tgy, twz,
            radius, height, biome, 0,
            cr, cg, cb, seasonVal,
            birth,
          );
          foothillEmitted++;
        }
      }
      lastFoothillActualMaxRSq = actualMaxRSq > 0 ? actualMaxRSq : genRadiusSq;
    }

    treeGeo.instanceCount = activeTreeCount;
    treeMesh.visible = activeTreeCount > 0;
    if (activeTreeCount > 0) {
      treePosAttr.needsUpdate = true;
      treeScaleAttr.needsUpdate = true;
      treeTintAttr.needsUpdate = true;
    }
  }

  function updateTrees(
    camWx: number,
    camWz: number,
    tier: number,
    anchorRebased: boolean,
    roadTiles: readonly LoadedRoadPathTile[],
    roadSig: number,
    instantReveal: boolean,
  ): void {
    const liveMaxTreeElev = computeMaxTreeElevationM(env, TREE_HARD_MAX_ELEV_M);
    const isInitialBuild = lastTreeTier < 0;
    let needsRebuild = anchorRebased || isInitialBuild || tier !== lastTreeTier;

    if (!needsRebuild && Math.abs(liveMaxTreeElev - lastMaxTreeElev) > 50) {
      needsRebuild = true;
    }

    if (!needsRebuild) {
      const movedFromCluster =
        !Number.isFinite(lastClusterAnchorWx) ||
        !Number.isFinite(lastClusterAnchorWz) ||
        Math.hypot(camWx - lastClusterAnchorWx, camWz - lastClusterAnchorWz) > CLUSTER_REBASE_M;
      if (movedFromCluster) {
        needsRebuild = true;
      }
    }

    // Detect coarse->fine DEM jump at the stored cluster anchor coordinate (not moving hillside slope!)
    if (!needsRebuild && Number.isFinite(lastClusterAnchorWx) && Number.isFinite(lastClusterAnchorWz)) {
      const liveAnchorGround = safeGround(lastClusterAnchorWx, lastClusterAnchorWz);
      if (Math.abs(liveAnchorGround - clusterAnchorBakedY) > 1.0) {
        needsRebuild = true;
      }
    }

    // Throttled rebuild when loaded MVT road paths update significantly
    if (!needsRebuild && roadSig !== lastTreeRoadSig) {
      const firstRoadArrival = lastTreeRoadTileCount === 0 && roadTiles.length > 0;
      if (lastTreeRoadSig === -1 || firstRoadArrival || simTime - lastTreeRebuildTime >= TREE_REBUILD_THROTTLE_S) {
        needsRebuild = true;
      }
    }

    if (!needsRebuild) {
      for (let p = 0; p < COMPILED_PARKS.length; p++) {
        const park = COMPILED_PARKS[p];
        const dist = Math.hypot(camWx - park.wx, camWz - park.wz);
        const shouldBeActive = dist <= PARK_ACTIVE_RADIUS_M + park.spec.radiusM ? 1 : 0;
        if (shouldBeActive !== parkActiveFlags[p]) {
          needsRebuild = true;
          break;
        }
        // Detect coarse->fine DEM jump at park center
        if (shouldBeActive === 1) {
          const liveCenterY = safeGround(park.wx, park.wz);
          if (Math.abs(liveCenterY - parkCenterBakedY[p]) > 1.0) {
            needsRebuild = true;
            break;
          }
        }
      }
    }

    if (needsRebuild) {
      rebuildActiveTrees(
        camWx,
        camWz,
        tier,
        roadTiles,
        roadSig,
        anchorRebased || isInitialBuild || instantReveal,
      );
      return;
    }

    // Incremental O(1) per-frame DEM re-seating slice (64 trees/frame) covering all active trees
    if (activeTreeCount > 0) {
      let posDirty = false;
      let scaleDirty = false;
      const steps = Math.min(TREE_RESEAT_PER_FRAME, activeTreeCount);
      for (let s = 0; s < steps; s++) {
        const idx = treeReseatCursor;
        treeReseatCursor = idx + 1 >= activeTreeCount ? 0 : idx + 1;
        const twx = activeTreeWx[idx];
        const twz = activeTreeWz[idx];
        const liveY = safeGround(twx, twz);
        const invalidSpot =
          liveY <= TREE_MIN_GROUND_Y_M || liveY > liveMaxTreeElev || isWaterAt(twx, twz);
        const sOff = idx * 4;
        const hidden = treeScaleArr[sOff] === 0 && treeScaleArr[sOff + 1] === 0;
        if (invalidSpot) {
          activeTreeBakedY[idx] = liveY;
          if (!hidden) {
            // DEM refinement revealed ocean/lake water or alpine snowline: collapse cleanly to 0 scale
            treeScaleArr[sOff] = 0;
            treeScaleArr[sOff + 1] = 0;
            scaleDirty = true;
          }
        } else {
          if (hidden) {
            // Restore original base radius/height if DEM refinement turned a previously hidden slot back to land
            treeScaleArr[sOff] = activeTreeBaseRadius[idx];
            treeScaleArr[sOff + 1] = activeTreeBaseHeight[idx];
            scaleDirty = true;
            activeTreeBakedY[idx] = liveY;
            treePosArr[idx * 3 + 1] = liveY - 0.35;
            posDirty = true;
          } else if (Math.abs(liveY - activeTreeBakedY[idx]) > GROUND_RESEAT_EPS_M) {
            activeTreeBakedY[idx] = liveY;
            treePosArr[idx * 3 + 1] = liveY - 0.35;
            posDirty = true;
          }
        }
      }
      if (posDirty) treePosAttr.needsUpdate = true;
      if (scaleDirty) treeScaleAttr.needsUpdate = true;
    }
  }

  async function prepareShaders(renderer: THREE.WebGLRenderer, camera: THREE.Camera, targetScene?: THREE.Scene): Promise<void> {
    if (disposed || !renderer || renderer.getContext?.()?.isContextLost?.()) return;
    const scratch = new THREE.Scene();
    scratch.add(...getWarmupGroup().children);
    if (!targetScene) scratch.add(new THREE.DirectionalLight(), new THREE.HemisphereLight());
    try {
      if (renderer.compileAsync) {
        await renderer.compileAsync(scratch, camera, targetScene ?? scratch);
        // The shadow camera sees no scene lights. Warm the custom depth variant separately.
        const shadow = new THREE.Scene();
        for (const mesh of scratch.children) {
          if (mesh instanceof THREE.Mesh && mesh.userData.depthMaterial) {
            shadow.add(new THREE.Mesh(mesh.geometry, mesh.userData.depthMaterial));
          }
        }
        await renderer.compileAsync(shadow, camera, shadow);
      } else {
        renderer.compile(scratch, camera, targetScene ?? scratch);
      }
    } finally {
      for (const proxy of scratch.children) {
        if (proxy instanceof THREE.Mesh || proxy instanceof THREE.Points) proxy.geometry.dispose();
      }
    }
  }

  function getWarmupGroup(): THREE.Group {
    // 1. Traffic point-sprite proxy
    const tGeo = new THREE.BufferGeometry();
    tGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array([0, 10, 0]), 3));
    tGeo.setAttribute('aLightDir', new THREE.BufferAttribute(new Float32Array([0, 1, 1]), 3));
    const tPts = new THREE.Points(tGeo, trafficMat);
    tPts.frustumCulled = false;

    // 2. Shinkansen instanced proxy (owned dummy 3-vertex attributes so dispose() never deletes live GPU buffers)
    const sGeo = new THREE.InstancedBufferGeometry();
    sGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]), 3));
    sGeo.setAttribute('normal', new THREE.BufferAttribute(new Float32Array([0, 1, 0, 0, 1, 0, 0, 1, 0]), 3));
    sGeo.setAttribute('iPos', new THREE.InstancedBufferAttribute(new Float32Array([0, 10, 0]), 3));
    sGeo.setAttribute('iDir', new THREE.InstancedBufferAttribute(new Float32Array([0, 1, 24]), 3));
    sGeo.setAttribute('iMeta', new THREE.InstancedBufferAttribute(new Float32Array([0, 1, 1]), 3));
    sGeo.instanceCount = 1;
    const sMesh = new THREE.Mesh(sGeo, shinkansenMat);
    sMesh.frustumCulled = false;

    // 3. Harbor ship instanced proxy
    const hGeo = new THREE.InstancedBufferGeometry();
    hGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]), 3));
    hGeo.setAttribute('normal', new THREE.BufferAttribute(new Float32Array([0, 1, 0, 0, 1, 0, 0, 1, 0]), 3));
    hGeo.setAttribute('aPart', new THREE.BufferAttribute(new Float32Array([0, 0, 0]), 1));
    hGeo.setAttribute('iPos', new THREE.InstancedBufferAttribute(new Float32Array([0, 0, 0]), 3));
    hGeo.setAttribute('iDir', new THREE.InstancedBufferAttribute(new Float32Array([0, 1, 1]), 3));
    hGeo.setAttribute('iStyle', new THREE.InstancedBufferAttribute(new Float32Array([0, 0, 1]), 3));
    hGeo.instanceCount = 1;
    const hMesh = new THREE.Mesh(hGeo, shipMat);
    hMesh.frustumCulled = false;

    // 4. Nationwide tree instanced proxy
    const trGeo = new THREE.InstancedBufferGeometry();
    trGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]), 3));
    trGeo.setAttribute('normal', new THREE.BufferAttribute(new Float32Array([0, 1, 0, 0, 1, 0, 0, 1, 0]), 3));
    trGeo.setAttribute('aPart', new THREE.BufferAttribute(new Float32Array([0, 0, 0]), 1));
    trGeo.setAttribute('iPos', new THREE.InstancedBufferAttribute(new Float32Array([0, 0, 0]), 3));
    trGeo.setAttribute('iScale', new THREE.InstancedBufferAttribute(new Float32Array([4, 10, 0, -10]), 4));
    trGeo.setAttribute('iTint', new THREE.InstancedBufferAttribute(new Float32Array([0.1, 0.2, 0.08, 0]), 4));
    trGeo.instanceCount = 1;
    const trMesh = new THREE.Mesh(trGeo, treeMat);
    trMesh.frustumCulled = false;

    // 5. Shibuya Scramble pedestrian crowd instanced proxy
    const cGeo = new THREE.InstancedBufferGeometry();
    cGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]), 3));
    cGeo.setAttribute('normal', new THREE.BufferAttribute(new Float32Array([0, 1, 0, 0, 1, 0, 0, 1, 0]), 3));
    cGeo.setAttribute('aPart', new THREE.BufferAttribute(new Float32Array([0, 0, 0]), 1));
    cGeo.setAttribute('iPos', new THREE.InstancedBufferAttribute(new Float32Array([0, 0, 0]), 3));
    cGeo.setAttribute('iColor', new THREE.InstancedBufferAttribute(new Float32Array([0.1, 0.12, 0.15]), 3));
    cGeo.setAttribute('iMeta', new THREE.InstancedBufferAttribute(new Float32Array([0, 1, 1, 0.5]), 4));
    cGeo.instanceCount = 1;
    const cMesh = new THREE.Mesh(cGeo, crowdMat);
    cMesh.frustumCulled = false;

    sMesh.layers.enable(SHADOW_LAYER);
    hMesh.layers.enable(SHADOW_LAYER);
    trMesh.layers.enable(SHADOW_LAYER);
    trMesh.userData.depthMaterial = treeDepthMat;
    return new THREE.Group().add(tPts, sMesh, hMesh, trMesh, cMesh);
  }

  function deactivateInKansai(): void {
    if (
      !group.visible &&
      activeTreeCount === 0 &&
      lastTrafficLightCount === 0 &&
      lastShinkansenCarCount === 0 &&
      lastShipCount === 0 &&
      !crowdMesh.visible
    ) {
      return;
    }
    group.visible = false;
    trafficGeo.setDrawRange(0, 0);
    trafficMesh.visible = false;
    shinkGeo.instanceCount = 0;
    shinkMesh.visible = false;
    shipGeo.instanceCount = 0;
    shipMesh.visible = false;
    treeGeo.instanceCount = 0;
    treeMesh.visible = false;
    crowdGeo.instanceCount = 0;
    crowdMesh.visible = false;
    activeSegCount = 0;
    totalSegLen = 0;
    streetSegCount = 0;
    roadNodeCount = 0;
    activeTreeCount = 0;
    activeTrafficVehicleCount = 0;
    audioTrainFleet.serviceCount = 0;
    resetAudioTrafficProbe();
    lastTrafficLightCount = 0;
    lastShinkansenCarCount = 0;
    lastShipCount = 0;
    lastRoadTileSig = -1;
    lastTreeTier = -1;
    treeDelayFrames = 0;
    previousCamX = previousCamZ = NaN;
    lastTreeRoadSig = -1;
    lastTreeRoadTileCount = 0;
    lastClusterAnchorWx = NaN;
    lastClusterAnchorWz = NaN;
    anchorWx = NaN;
    anchorWz = NaN;
    roadTileBirthTimes.clear();
    parkActiveFlags.fill(0);
  }

  return {
    group,

    update(
      dt: number,
      camWorldX: number,
      camWorldZ: number,
      tier: number,
      inKansai: boolean,
      origin?: RenderOriginLike,
      reducedMotion = false,
      fastFlight?: boolean,
      agl = 0,
    ): void {
      if (disposed) return;

      if (inKansai) {
        deactivateInKansai();
        return;
      }

      const safeDt = Number.isFinite(dt) && dt > 0 ? Math.min(dt, 0.25) : 0;
      simTime += safeDt;

      const ox = origin && Number.isFinite(origin.ox) ? origin.ox : 0;
      const oz = origin && Number.isFinite(origin.oz) ? origin.oz : 0;
      const sx = origin && Number.isFinite(origin.sx) && origin.sx > 0 ? origin.sx : 1;
      const sy = origin && Number.isFinite(origin.sy) && origin.sy > 0 ? origin.sy : 1;

      let anchorRebased = false;
      if (
        !Number.isFinite(anchorWx) ||
        !Number.isFinite(anchorWz) ||
        Math.hypot(camWorldX - anchorWx, camWorldZ - anchorWz) > ANCHOR_REBASE_M
      ) {
        anchorWx = camWorldX;
        anchorWz = camWorldZ;
        anchorRebased = true;
      }

      group.position.set(anchorWx - ox, 0, anchorWz - oz);
      uOriginZ.value = anchorWz;
      uCamLocalXZ.value.set(camWorldX - anchorWx, camWorldZ - anchorWz);
      uMetricScaleXZ.value.set(sx, sy);
      uTreeTime.value = simTime;

      const clampedTier = clamp(Math.round(Number.isFinite(tier) ? tier : 2), 0, 4);
      const roadTiles = getRoadPaths();
      const roadSig = computeRoadPathsSignature(roadTiles);

      updateTraffic(camWorldX, camWorldZ, clampedTier, roadTiles, roadSig);
      updateShinkansen(camWorldX, camWorldZ, clampedTier);
      updateShips(camWorldX, camWorldZ, clampedTier);
      updateShibuyaCrowd(camWorldX, camWorldZ, clampedTier, sx, sy, Boolean(reducedMotion) || safeDt === 0);
      // Flight jumps must not spend their first two frames scattering thousands of trees.
      // Legacy stationary callers without flight context still get an immediate first paint.
      const jumped = !Number.isFinite(previousCamX) || Math.hypot(camWorldX - previousCamX, camWorldZ - previousCamZ) > ANCHOR_REBASE_M;
      previousCamX = camWorldX;
      previousCamZ = camWorldZ;
      if (jumped && (fastFlight !== undefined || agl > 0)) treeDelayFrames = 2;
      if (treeDelayFrames > 0 || (fastFlight && agl > 500)) {
        if (treeDelayFrames > 0) treeDelayFrames--;
        treeMesh.visible = false;
        treeGeo.instanceCount = activeTreeCount = 0;
        lastTreeTier = -1;
      } else {
        updateTrees(camWorldX, camWorldZ, clampedTier, anchorRebased, roadTiles, roadSig, Boolean(reducedMotion) || safeDt === 0);
      }

      group.visible =
        trafficMesh.visible ||
        shinkMesh.visible ||
        shipMesh.visible ||
        treeMesh.visible ||
        crowdMesh.visible;
    },

    sampleAudioSources(camWx: number, camWz: number, enabled: boolean): NationwideAudioSnapshot | null {
      // Strict zero-CPU / zero-allocation gate whenever sound is OFF
      if (!enabled || disposed) return null;

      resetAudioTrafficProbe();
      if (Number.isFinite(camWx) && Number.isFinite(camWz) && activeTrafficVehicleCount > 0) {
        let flowSum = 0;
        let bestD2 = AUDIO_TRAFFIC_PROBE_RADIUS_SQ;
        let bestIdx = -1;

        for (let v = 0; v < activeTrafficVehicleCount; v++) {
          const dx = liveVehWx[v] - camWx;
          const dz = liveVehWz[v] - camWz;
          const d2 = dx * dx + dz * dz;
          if (d2 >= AUDIO_TRAFFIC_PROBE_RADIUS_SQ) continue;
          const spd = liveVehSpeed[v];
          if (spd <= 1.5) continue;
          flowSum += Math.min(1, spd / 12) * (1 - d2 * AUDIO_TRAFFIC_INV_RADIUS_SQ);
          if (d2 < bestD2) {
            bestD2 = d2;
            bestIdx = v;
          }
        }

        audioTrafficProbe.flowDensity = clamp(flowSum * AUDIO_TRAFFIC_FLOW_SCALE, 0, 1);
        if (bestIdx >= 0) {
          audioTrafficProbe.hasNearest = true;
          audioTrafficProbe.carX = liveVehWx[bestIdx];
          audioTrafficProbe.carY = liveVehWy[bestIdx];
          audioTrafficProbe.carZ = liveVehWz[bestIdx];
          audioTrafficProbe.carVx = liveVehVx[bestIdx];
          audioTrafficProbe.carVz = liveVehVz[bestIdx];
          audioTrafficProbe.carSpeed = liveVehSpeed[bestIdx];
          audioTrafficProbe.carIsBus = vehIsBus[bestIdx] === 1;
        }
      }

      return audioSnapshot;
    },

    getWarmupGroup,
    prepareShaders,

    getStats(): NationwideLivingStats {
      const activeDrawCalls =
        (trafficMesh.visible ? 1 : 0) +
        (shinkMesh.visible ? 1 : 0) +
        (shipMesh.visible ? 1 : 0) +
        (treeMesh.visible ? 1 : 0) +
        (crowdMesh.visible ? 1 : 0);
      return {
        trafficLights: lastTrafficLightCount,
        shinkansenCars: lastShinkansenCarCount,
        ships: lastShipCount,
        trees: activeTreeCount,
        activeDrawCalls,
      };
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      trafficGeo.dispose();
      shinkGeo.dispose();
      shipGeo.dispose();
      treeGeo.dispose();
      crowdGeo.dispose();
      trafficMat.dispose();
      shinkansenMat.dispose();
      shipMat.dispose();
      treeMat.dispose();
      treeDepthMat.dispose();
      crowdMat.dispose();
      group.clear();
    },
  };
}
