import type * as THREE from 'three';
import type { Env } from './env';
import { createLandmarkBuilder, finalizeLandmarkGroup, type GroundFn, type LandmarkBuilder } from './landmark-builder';
import { OUTLINES } from './landmark-outlines';
import { inRing, inset, ringOf } from './landmark-kit';
import { buildAbenoHarukas } from './abeno-harukas';
import { buildTsutenkaku } from './tsutenkaku-tower';
import { buildUsj, inUsjClearing, inUsjModel } from './osaka-usj';
import { buildHeijoPalace, inHeijoClearing, inHeijoModel } from './nara-heijo';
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
  const b = createLandmarkBuilder();
  buildAbenoHarukas(b, ground);
  buildTsutenkaku(b, ground);
  buildUsj(b, ground);
  buildHeijoPalace(b, ground);
  for (const addEnsemble of extras) addEnsemble(b, ground);
  return finalizeLandmarkGroup(b, env, 'osaka-skyline-landmarks');
}

/** Cooperative frame-paced builder so constructing Kansai's bespoke landmarks never spikes a live frame. */
export async function buildOsakaLandmarksAsync(
  env: Env,
  ground: GroundFn,
  extras: readonly ((b: LandmarkBuilder, ground: GroundFn) => void)[] = [],
): Promise<THREE.Group> {
  const b = createLandmarkBuilder();
  const tasks: (() => void)[] = [
    () => buildAbenoHarukas(b, ground),
    () => buildTsutenkaku(b, ground),
    () => buildUsj(b, ground),
    () => buildHeijoPalace(b, ground),
    ...extras.map(addEnsemble => () => addEnsemble(b, ground)),
  ];
  for (const task of tasks) {
    const start = performance.now();
    task();
    await yieldFrameWork(performance.now() - start);
  }
  return finalizeLandmarkGroup(b, env, 'osaka-skyline-landmarks');
}
