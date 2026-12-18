import { PLACES, toLocal } from '../geo.ts';
import { VIEWS } from '../views.ts';

export type RequestedRendererMode = 'webgpu' | 'webgpu-webgl' | 'webgl';
export type ResolvedRendererMode = 'webgpu' | 'webgpu-webgl' | 'webgl';
export type CompareLayout = 'single' | 'split';
export type SpikeViewPreset = 'shogunzuka' | 'walk' | 'bird-low' | 'bird-high' | 'bird-tour';

export interface SpikeConfig {
  requestedRenderer: RequestedRendererMode;
  compare: CompareLayout;
  view: SpikeViewPreset;
  minutes: number;
  cloudSeed: number;
  quality: 'phone' | 'desktop';
  useBundle: boolean;
  showTerrain: boolean;
  showCoreBoxes: boolean;
  showSteppedRoofs: boolean;
  showPolys: boolean;
  showResidentSurveys: boolean;
  showRegionalDistricts: boolean;
  shadows: boolean;
  emulateAndroidShadowCompare: boolean;
}

export interface CameraPose {
  eye: { x: number; y: number; z: number };
  yawDeg: number;
  pitchDeg: number;
  rollDeg: number;
  fovDeg: number;
  near: number;
}

export interface FrameSampleSummary {
  frames: number;
  durationMs: number;
  fps: number;
  p50Ms: number;
  p95Ms: number;
  worstMs: number;
  cpuMeanMs: number;
  cpuP50Ms: number;
  gpuMeanMs: number | null;
  gpuP50Ms: number | null;
  calls: number;
  tris: number;
}

const VALID_RENDERERS = new Set<RequestedRendererMode>(['webgpu', 'webgpu-webgl', 'webgl']);
const VALID_VIEWS = new Set<SpikeViewPreset>(['shogunzuka', 'walk', 'bird-low', 'bird-high', 'bird-tour']);

export function parseSpikeConfig(search: string, coarsePointer = false): SpikeConfig {
  const params = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);
  const rawRenderer = (params.get('renderer') ?? 'webgpu').toLowerCase() as RequestedRendererMode;
  const requestedRenderer = VALID_RENDERERS.has(rawRenderer) ? rawRenderer : 'webgpu';

  const compare: CompareLayout = params.get('compare') === 'split' ? 'split' : 'single';

  const rawView = (params.get('view') ?? 'bird-low').toLowerCase() as SpikeViewPreset;
  const view = VALID_VIEWS.has(rawView) ? rawView : 'bird-low';

  const tRaw = Number(params.get('t'));
  const minutes = Number.isFinite(tRaw) && params.has('t') ? (((tRaw % 1440) + 1440) % 1440) : 840;

  const seedRaw = Number(params.get('clouds'));
  const cloudSeed = Number.isInteger(seedRaw) && seedRaw > 0 ? seedRaw : 7;

  const qParam = params.get('quality');
  const quality: 'phone' | 'desktop' =
    qParam === 'phone' || qParam === 'light'
      ? 'phone'
      : qParam === 'desktop' || qParam === 'high'
        ? 'desktop'
        : coarsePointer
          ? 'phone'
          : 'desktop';

  const flag = (key: string, fallback: boolean): boolean => {
    const v = params.get(key);
    if (v === null) return fallback;
    return v !== '0' && v !== 'false' && v !== 'off';
  };

  return {
    requestedRenderer,
    compare,
    view,
    minutes,
    cloudSeed,
    quality,
    useBundle: flag('bundle', false),
    showTerrain: flag('terrain', true),
    showCoreBoxes: flag('boxes', true),
    showSteppedRoofs: flag('stepped', true),
    showPolys: flag('polys', true),
    showResidentSurveys: flag('resident', true),
    showRegionalDistricts: flag('regional', true),
    shadows: flag('shadows', true),
    emulateAndroidShadowCompare: flag('androidShadow', false),
  };
}

/**
 * Resolve which backend to run given browser capabilities, falling back cleanly
 * when native WebGPU adapter creation is unavailable or fails.
 */
export function resolveRendererBackend(
  requested: RequestedRendererMode,
  capabilities: { hasWebGPUAdapter: boolean; hasWebGL2: boolean },
): { mode: ResolvedRendererMode; fellBack: boolean; reason: string | null } {
  if (requested === 'webgpu') {
    if (capabilities.hasWebGPUAdapter) {
      return { mode: 'webgpu', fellBack: false, reason: null };
    }
    if (capabilities.hasWebGL2) {
      return {
        mode: 'webgl',
        fellBack: true,
        reason: 'navigator.gpu / WebGPU adapter unavailable; fell back to production WebGL2 renderer',
      };
    }
    throw new Error('Neither WebGPU nor WebGL2 is available on this device.');
  }

  if (requested === 'webgpu-webgl') {
    if (capabilities.hasWebGL2) {
      return { mode: 'webgpu-webgl', fellBack: false, reason: null };
    }
    throw new Error('WebGL2 unavailable for WebGPURenderer WebGLBackend fallback.');
  }

  if (capabilities.hasWebGL2) {
    return { mode: 'webgl', fellBack: false, reason: null };
  }
  throw new Error('WebGL2 unavailable.');
}

// Key Kyoto coordinates in scene metres (same local frame as views.ts)
const KAWARAMACHI_SHIJO = toLocal(35.0037, 135.7686);
const KARASUMA_OIKE = toLocal(35.0104, 135.7595);
const KYOTO_STATION = toLocal(34.9858, 135.7588);

/**
 * Deterministic camera poses matching production viewpoints so WebGL and WebGPU
 * render identical frustums and triangle workloads in A/B measurements.
 */
export function computeSpikeCameraPose(
  preset: SpikeViewPreset,
  groundAt: (x: number, z: number) => number,
  elapsedSec = 0,
): CameraPose {
  if (preset === 'shogunzuka') {
    const v = VIEWS.shogunzuka;
    const base = groundAt(v.ref.x, v.ref.z);
    return {
      eye: { x: v.eye.x, y: base + v.above, z: v.eye.z },
      yawDeg: v.bearing,
      pitchDeg: v.pitch,
      rollDeg: 0,
      fovDeg: 40,
      near: 20,
    };
  }

  if (preset === 'walk') {
    // Street-level walk view along Shijo-Kawaramachi looking west across downtown blocks
    const x = KAWARAMACHI_SHIJO.x + 85;
    const z = KAWARAMACHI_SHIJO.z + 12;
    return {
      eye: { x, y: groundAt(x, z) + 18, z },
      yawDeg: 274,
      pitchDeg: -3.5,
      rollDeg: 0,
      fovDeg: 50,
      near: 4,
    };
  }

  if (preset === 'bird-low') {
    // Low bird-flight pose over central Kyoto looking south-southwest across dense stepped machiya & commercial blocks
    const x = KARASUMA_OIKE.x + 260;
    const z = KARASUMA_OIKE.z - 420;
    return {
      eye: { x, y: groundAt(x, z) + 125, z },
      yawDeg: 196,
      pitchDeg: -14.5,
      rollDeg: 0,
      fovDeg: 46,
      near: 4,
    };
  }

  if (preset === 'bird-high') {
    // High bird-flight overlook sweeping central Kyoto + southern Fushimi/Otokuni residentCity + distant regional tiles
    const x = KARASUMA_OIKE.x + 680;
    const z = KARASUMA_OIKE.z - 1150;
    return {
      eye: { x, y: groundAt(x, z) + 560, z },
      yawDeg: 198,
      pitchDeg: -17.5,
      rollDeg: 0,
      fovDeg: 44,
      near: 8,
    };
  }

  // Smooth C1-continuous elliptical bird-flight tour over dense central Kyoto (period 24 s)
  const omega = (2 * Math.PI) / 24;
  const phase = elapsedSec * omega;
  const cx = (KARASUMA_OIKE.x + KYOTO_STATION.x) * 0.5 + 180;
  const cz = (KARASUMA_OIKE.z + KYOTO_STATION.z) * 0.5 - 120;
  const rx = 1150;
  const rz = 1450;
  const x = cx + Math.cos(phase) * rx;
  const z = cz + Math.sin(phase) * rz;
  const vx = -Math.sin(phase) * rx * omega;
  const vz = Math.cos(phase) * rz * omega;
  // Bearing: 0 deg = North (-Z), 90 deg = East (+X)
  const yawDeg = ((Math.atan2(vx, -vz) * 180) / Math.PI + 360) % 360;
  const altWave = 165 + 95 * (0.5 - 0.5 * Math.cos(phase * 2));
  const ground = Math.max(groundAt(x, z), groundAt(PLACES.kuas.x, PLACES.kuas.z) * 0.2);
  const bankDeg = Math.sin(phase) * 11;

  return {
    eye: { x, y: ground + altWave, z },
    yawDeg,
    pitchDeg: -13.5 - 3.5 * Math.sin(phase * 2),
    rollDeg: bankDeg,
    fovDeg: 46,
    near: 4,
  };
}

export function percentile(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return 0;
  const clamped = Math.max(0, Math.min(1, q));
  const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * clamped));
  return sorted[idx];
}

export function summarizeFrameSamples(params: {
  frameDeltasMs: readonly number[];
  cpuSubmitMs: readonly number[];
  gpuFrameMs: readonly number[];
  totalDurationMs: number;
  callsPerFrame: number;
  trisPerFrame: number;
}): FrameSampleSummary {
  const deltas = params.frameDeltasMs.filter((v) => Number.isFinite(v) && v > 0).sort((a, b) => a - b);
  const cpus = params.cpuSubmitMs.filter((v) => Number.isFinite(v) && v >= 0).sort((a, b) => a - b);
  const gpus = params.gpuFrameMs.filter((v) => Number.isFinite(v) && v > 0).sort((a, b) => a - b);

  const frames = deltas.length;
  const durationMs = Math.max(1, params.totalDurationMs);
  const mean = (arr: readonly number[]) =>
    arr.length ? arr.reduce((acc, v) => acc + v, 0) / arr.length : 0;

  return {
    frames,
    durationMs: +durationMs.toFixed(1),
    fps: frames > 0 ? +((frames * 1000) / durationMs).toFixed(1) : 0,
    p50Ms: +percentile(deltas, 0.5).toFixed(2),
    p95Ms: +percentile(deltas, 0.95).toFixed(2),
    worstMs: +(deltas.at(-1) ?? 0).toFixed(1),
    cpuMeanMs: +mean(cpus).toFixed(2),
    cpuP50Ms: +percentile(cpus, 0.5).toFixed(2),
    gpuMeanMs: gpus.length > 0 ? +mean(gpus).toFixed(2) : null,
    gpuP50Ms: gpus.length > 0 ? +percentile(gpus, 0.5).toFixed(2) : null,
    calls: Math.round(params.callsPerFrame),
    tris: Math.round(params.trisPerFrame),
  };
}
