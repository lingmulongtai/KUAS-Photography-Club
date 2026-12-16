import type * as THREE from 'three';
import type { Env } from './env';
import { createLandmarkBuilder, finalizeLandmarkClusters, type GroundFn, type LandmarkBuilder } from './landmark-builder';
import { OUTLINES } from './landmark-outlines';
import { inRing, inset, ringOf } from './landmark-kit';
import { buildAbenoHarukas } from './abeno-harukas';
import { buildTsutenkaku } from './tsutenkaku-tower';
import { buildUsj, buildUsjSteps, inUsjClearing, inUsjModel } from './osaka-usj';
import { buildHeijoPalace, buildHeijoPalaceSteps, inHeijoClearing, inHeijoModel } from './nara-heijo';
import { yieldFrameWork } from './task-yield';

// Generic survey buildings inside these outlines give way to the bespoke models.
const MODELLED = [OUTLINES.harukasTower, OUTLINES.harukasWing, OUTLINES.tsutenkaku].map(o => inset(ringOf(o), -3));


/** True when a generic skyline/regional building sits inside any bespoke Kansai landmark footprint. */
export function inOsakaLandmarkMask(x: number, z: number): boolean {
  return MODELLED.some(r => inRing(r, x, z)) || inUsjModel(x, z) || inHeijoModel(x, z);
}

/** True when wild procedural trees should yield to landscaped plazas, water basins, or palace gravel courts. */
export function inLandmarkTreeExclusion(x: number, z: number): boolean {
  return inUsjClearing(x, z) || inHeijoClearing(x, z);
}

export function buildOsakaLandmarks(
  env: Env,
  ground: GroundFn,
  extras: readonly ((b: LandmarkBuilder, ground: GroundFn) => void)[] = [],
): THREE.Group {
  // Keep spatially distant sites in separate frustum-culled meshes sharing one shader material
  // so flying over Kyoto culls Osaka Bay, Tennoji, and Nara cleanly.
  const usj = createLandmarkBuilder();
  buildUsj(usj, ground);
  const heijo = createLandmarkBuilder();
  buildHeijoPalace(heijo, ground);
  const tennoji = createLandmarkBuilder();
  buildAbenoHarukas(tennoji, ground);
  buildTsutenkaku(tennoji, ground);
  for (const addEnsemble of extras) addEnsemble(tennoji, ground);
  return finalizeLandmarkClusters(
    [
      { name: 'osaka-usj', builder: usj },
      { name: 'nara-heijo-palace', builder: heijo },
      { name: 'osaka-tennoji', builder: tennoji },
    ],
    env,
    'osaka-skyline-landmarks',
  );
}

/** Cooperative frame-paced builder so constructing Kansai's bespoke landmarks never spikes a live frame. */
export async function buildOsakaLandmarksAsync(
  env: Env,
  ground: GroundFn,
  extras: readonly ((b: LandmarkBuilder, ground: GroundFn) => void)[] = [],
): Promise<THREE.Group> {
  const usj = createLandmarkBuilder();
  const heijo = createLandmarkBuilder();
  const tennoji = createLandmarkBuilder();
  const runStep = async (fn: () => void) => {
    const start = performance.now();
    fn();
    await yieldFrameWork(performance.now() - start);
  };
  const usjSteps = buildUsjSteps(usj, ground);
  for (;;) {
    const start = performance.now();
    const step = usjSteps.next();
    await yieldFrameWork(performance.now() - start);
    if (step.done) break;
  }
  const heijoSteps = buildHeijoPalaceSteps(heijo, ground);
  for (;;) {
    const start = performance.now();
    const step = heijoSteps.next();
    await yieldFrameWork(performance.now() - start);
    if (step.done) break;
  }
  await runStep(() => buildAbenoHarukas(tennoji, ground));
  await runStep(() => buildTsutenkaku(tennoji, ground));
  for (const addEnsemble of extras) await runStep(() => addEnsemble(tennoji, ground));
  return finalizeLandmarkClusters(
    [
      { name: 'osaka-usj', builder: usj },
      { name: 'nara-heijo-palace', builder: heijo },
      { name: 'osaka-tennoji', builder: tennoji },
    ],
    env,
    'osaka-skyline-landmarks',
  );
}
