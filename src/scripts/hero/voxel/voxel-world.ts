import * as THREE from 'three';
import type { Env } from '../env.ts';
import type { Heightfield } from '../heightfield.ts';
import type { LineFeature } from '../lines-data.ts';
import type { KamoChannel } from '../kamo-channel.ts';
import type { Box } from '../geo.ts';
import type { BoxBuilding, PolyBuilding } from '../buildings-data.ts';
import type { Part } from '../landmarks.ts';
import type { TransportSpan } from '../transport-spans.ts';
import type { Bridge } from '../bridges.ts';
import type { RailwayRoute } from '../railway-path.ts';
import type { SacredBuilding } from '../../kansai/sacred-models.ts';
import type { GroundFn, LandmarkBuilder } from '../landmark-builder.ts';
import type { BuildVoxelTerrainOptions, TerrainTextures } from './voxel-terrain.ts';
import type { CreateVoxelForestOptions, ForestPhotoSource, PrewarmVoxelTreeTemplatesOptions } from './voxel-trees.ts';
import type { BuildVoxelRoadsAsyncOptions, RoadHeightFn } from './voxel-roads.ts';
import type { VoxelStreetPropsBakeOptions } from './voxel-street-props.ts';
import type { BuildVoxelSacredLodOptions } from './voxel-sacred.ts';
import type { LiveTrainFleet } from './voxel-vehicles.ts';
import { VoxelLightRig } from './voxel-shader.ts';
import { buildVoxelTerrain } from './voxel-terrain.ts';
import {
  buildVoxelCityAsync,
  buildVoxelCitySteps,
  buildVoxelResidentCity,
  type PanoramaEye,
  type VoxelCityBuildOptions,
  type VoxelCityData,
  type VoxelCityPredicate,
} from './voxel-buildings.ts';
import { createVoxelForest, prewarmVoxelTreeTemplatesAsync } from './voxel-trees.ts';
import {
  buildVoxelOpeningLandmarksAsync,
  type VoxelLandmarkBakeOptions,
} from './voxel-landmarks-vxb.ts';
import {
  createTrafficAudioProbe,
  resetTrafficAudioProbe,
  type TrafficAudioProbe,
} from './voxel-traffic-probe.ts';

export {
  createTrafficAudioProbe,
  resetTrafficAudioProbe,
  type LiveTrainFleet,
  type TrafficAudioProbe,
};

export interface VoxelizeObjectInPlaceOptions {
  preserveNames?: RegExp;
  name?: string;
  maxDim?: number;
  chunkSpan?: number;
}

type VoxelizeThreeObjectFn = typeof import('./voxel-landmarks.ts').voxelizeThreeObject;

function voxelizeObjectInPlaceWith(
  voxelizeFn: VoxelizeThreeObjectFn,
  lights: VoxelLightRig,
  root: THREE.Object3D,
  env: Env,
  voxelSize = 1.0,
  opts?: VoxelizeObjectInPlaceOptions,
): { object: THREE.Object3D; dispose: () => void } {
  const toConvert = new THREE.Group();
  root.updateMatrixWorld(true);

  // Handle a standalone THREE.Mesh (e.g. buildKameokaCampus) cleanly by wrapping into a Group
  if (root instanceof THREE.Mesh && root.children.length === 0) {
    const voxelGroup = voxelizeFn(root, env, lights, voxelSize, {
      maxDim: opts?.maxDim ?? 160,
      chunkSpan: opts?.chunkSpan ?? 140,
      name: opts?.name ?? `voxel-${root.name || 'mesh'}`,
    });
    root.geometry?.dispose();
    if (Array.isArray(root.material)) {
      for (const m of root.material) m.dispose();
    } else {
      root.material?.dispose();
    }
    const dispose = () => {
      const mats = new Set<THREE.Material>();
      voxelGroup.traverse((o) => {
        if (o instanceof THREE.Mesh) {
          o.geometry?.dispose();
          if (Array.isArray(o.material)) o.material.forEach((m) => mats.add(m));
          else if (o.material) mats.add(o.material);
        }
      });
      mats.forEach((m) => m.dispose());
    };
    return { object: voxelGroup, dispose };
  }

  const children = root.children.slice();
  for (const child of children) {
    if (opts?.preserveNames && opts.preserveNames.test(child.name)) continue;
    root.remove(child);
    toConvert.add(child);
  }

  let voxelGroup: THREE.Group | null = null;
  if (toConvert.children.length > 0) {
    voxelGroup = voxelizeFn(toConvert, env, lights, voxelSize, {
      maxDim: opts?.maxDim ?? 160,
      chunkSpan: opts?.chunkSpan ?? 140,
      name: opts?.name ?? `voxel-${root.name || 'object'}`,
    });
    toConvert.traverse((obj) => {
      if (obj instanceof THREE.Mesh) {
        obj.geometry?.dispose();
        if (Array.isArray(obj.material)) {
          for (const m of obj.material) m.dispose();
        } else {
          obj.material?.dispose();
        }
      }
    });
    root.add(voxelGroup);
  }

  const dispose = () => {
    if (!voxelGroup) return;
    const mats = new Set<THREE.Material>();
    voxelGroup.traverse((o) => {
      if (o instanceof THREE.Mesh) {
        o.geometry?.dispose();
        if (Array.isArray(o.material)) o.material.forEach((m) => mats.add(m));
        else if (o.material) mats.add(o.material);
      }
    });
    mats.forEach((m) => m.dispose());
  };
  return { object: root, dispose };
}

/**
 * Integrated MagicaVoxel-inspired 3D Kyoto/Kansai world builder (#1-#6: terrain, buildings,
 * forests, landmarks/sacred/campus/station, 3D roads/street-props/nocturnal GI, bridges/vehicles/rail).
 * Airliner (#7), water (#8), eagle+flock (#9), and sky/clouds/starbursts (#10) remain realistic.
 */
export function createVoxelWorldRuntime() {
  const lights = new VoxelLightRig();
  let lastLightX = NaN;
  let lastLightY = NaN;
  let lastLightZ = NaN;
  let lastLightCount = -1;
  let lastCityActive: boolean | null = null;

  return {
    lights,

    /** Update the 12 nearest active nocturnal pseudo-GI lights when the camera moves or sources change. */
    updateLightsForCamera(camPos: THREE.Vector3, cityIntensity?: number): void {
      const cityActive = cityIntensity === undefined ? true : cityIntensity > 0.01;
      if (!cityActive) {
        if (lastCityActive !== false) {
          lastCityActive = false;
          lights.updateForCamera(camPos.x, camPos.y, camPos.z, 280, cityIntensity);
        }
        return;
      }
      const n = lights.lightCount;
      const dx = camPos.x - lastLightX;
      const dy = camPos.y - lastLightY;
      const dz = camPos.z - lastLightZ;
      if (lastCityActive === true && n === lastLightCount && dx * dx + dy * dy + dz * dz < 4) return;
      lastCityActive = true;
      lastLightX = camPos.x;
      lastLightY = camPos.y;
      lastLightZ = camPos.z;
      lastLightCount = n;
      lights.updateForCamera(camPos.x, camPos.y, camPos.z, 280, cityIntensity);
    },

    buildTerrain(
      env: Env,
      hf: Heightfield,
      initialEye: { x: number; y?: number; z: number },
      tex: TerrainTextures,
      segments = 640,
      initialPositions?: Float32Array,
      options?: BuildVoxelTerrainOptions,
    ) {
      return buildVoxelTerrain(env, lights, hf, initialEye, tex, segments, initialPositions, options);
    },

    loadVoxelRoads() {
      return import('./voxel-roads.ts');
    },

    async buildRoadsAsync(
      env: Env,
      hf: Heightfield,
      lines: LineFeature[],
      roadHeight?: RoadHeightFn,
      options?: BuildVoxelRoadsAsyncOptions,
    ) {
      const { buildVoxelRoadsAsync } = await import('./voxel-roads.ts');
      return buildVoxelRoadsAsync(env, lights, hf, lines, roadHeight, options);
    },

    loadVoxelStreetProps() {
      return import('./voxel-street-props.ts');
    },

    async buildStreetPropsAsync(
      env: Env,
      hf: Pick<Heightfield, 'height'>,
      lines: LineFeature[],
      buildings: { boxes: BoxBuilding[]; polys: PolyBuilding[] },
      roadHeight?: (x: number, z: number, dx: number, dz: number) => number,
      options?: VoxelStreetPropsBakeOptions,
    ) {
      const { buildVoxelStreetPropsAsync } = await import('./voxel-street-props.ts');
      return buildVoxelStreetPropsAsync(env, lights, hf, lines, buildings, roadHeight, options);
    },

    loadVoxelBridges() {
      return import('./voxel-bridges.ts');
    },

    async buildBridgesAsync(env: Env, hf: Heightfield, lines: LineFeature[], channel: KamoChannel) {
      const { buildVoxelBridges: build } = await import('./voxel-bridges.ts');
      return build(env, lights, hf, lines, channel);
    },

    async buildBiwaBridgesAsync(env: Env) {
      const { buildVoxelBiwaBridges: build } = await import('./voxel-bridges.ts');
      return build(env, lights);
    },

    async buildTransportSpans(
      env: Env,
      source: TransportSpan[],
      ground: (x: number, z: number) => number,
      custom: Bridge[],
      options?: import('./voxel-bridges.ts').BuildVoxelTransportSpansOptions,
    ) {
      const { buildVoxelTransportSpans } = await import('./voxel-bridges.ts');
      return buildVoxelTransportSpans(env, lights, source, ground, custom, options);
    },

    buildCityAsync(
      env: Env,
      hf: Pick<Heightfield, 'height'> & { snapshot?: () => ReturnType<Heightfield['snapshot']> },
      data: VoxelCityData,
      keep: (b: BoxBuilding) => boolean,
      quality: number,
      current: () => boolean,
      dressed: VoxelCityPredicate = () => false,
      panoramaEye?: PanoramaEye,
      replaceable?: ReadonlySet<BoxBuilding | PolyBuilding>,
      emitBeacons = true,
      onProgress?: (fraction: number) => void,
      options?: VoxelCityBuildOptions,
    ) {
      return buildVoxelCityAsync(
        env,
        lights,
        hf,
        data,
        keep,
        quality,
        current,
        dressed,
        panoramaEye,
        replaceable,
        emitBeacons,
        onProgress,
        options,
      );
    },

    buildCitySteps(
      env: Env,
      hf: Pick<Heightfield, 'height'>,
      data: VoxelCityData,
      keep: (b: BoxBuilding) => boolean = () => true,
      quality = 1,
      dressed: VoxelCityPredicate = () => false,
      panoramaEye?: PanoramaEye,
      replaceable?: ReadonlySet<BoxBuilding | PolyBuilding>,
      emitBeacons = true,
      onProgress?: (fraction: number) => void,
      options?: VoxelCityBuildOptions,
    ) {
      return buildVoxelCitySteps(
        env,
        lights,
        hf,
        data,
        keep,
        quality,
        dressed,
        panoramaEye,
        replaceable,
        emitBeacons,
        onProgress,
        options,
      );
    },

    buildResidentCity(
      env: Env,
      hf: Pick<Heightfield, 'height'>,
      data: VoxelCityData,
      detailBox?: Box,
      yieldStep?: () => Promise<void>,
      options?: VoxelCityBuildOptions,
    ) {
      return buildVoxelResidentCity(env, lights, hf, data, detailBox, yieldStep, options);
    },

    prewarmTreeTemplatesAsync(
      yieldOrOptions?: (() => Promise<void>) | PrewarmVoxelTreeTemplatesOptions,
      maybeOptions?: { nearOnly?: boolean },
    ) {
      return prewarmVoxelTreeTemplatesAsync(yieldOrOptions, maybeOptions);
    },

    createForest(
      env: Env,
      hf: Pick<Heightfield, 'height' | 'bounds'> & Partial<Pick<Heightfield, 'normal'>>,
      quality: number,
      photos: ForestPhotoSource[],
      coverage: (x: number, z: number) => number,
      excluded: (x: number, z: number) => boolean = () => false,
      extra: { x: number; y: number; z: number; cherry?: boolean }[] = [],
      photoFallback = false,
      evergreenAt?: (x: number, z: number) => number | null,
      onChunkChange?: (shadowTouched: boolean) => void,
      options?: CreateVoxelForestOptions,
    ) {
      return createVoxelForest(
        env,
        lights,
        hf,
        quality,
        photos,
        coverage,
        excluded,
        extra,
        photoFallback,
        evergreenAt,
        onChunkChange,
        options,
      );
    },

    loadVoxelLandmarks() {
      return import('./voxel-landmarks.ts');
    },

    buildOpeningLandmarksAsync(env: Env, hf: Heightfield, options?: VoxelLandmarkBakeOptions) {
      return buildVoxelOpeningLandmarksAsync(env, lights, hf, options);
    },

    async buildDeferredLandmarksAsync(
      env: Env,
      hf: Heightfield,
      extraParts: Part[] = [],
      fadeStart = -10,
      options?: VoxelLandmarkBakeOptions,
    ) {
      const { buildVoxelDeferredLandmarksAsync } = await import('./voxel-landmarks.ts');
      return buildVoxelDeferredLandmarksAsync(env, lights, hf, extraParts, fadeStart, options);
    },

    async loadStationFarAsync(
      env: Env,
      hf: Pick<Heightfield, 'height'>,
      station: THREE.Vector3,
      loadBinary: (file: string, priority?: RequestPriority) => Promise<Uint8Array>,
    ) {
      const { loadVoxelStationFarAsync } = await import('./voxel-landmarks.ts');
      return loadVoxelStationFarAsync(env, lights, hf, station, loadBinary);
    },

    async buildCampusStepsAsync(env: Env, hf: Heightfield) {
      const { buildVoxelCampusSteps: build } = await import('./voxel-landmarks.ts');
      return build(env, lights, hf);
    },

    async buildOsakaLandmarksAsync(
      env: Env,
      ground: GroundFn,
      extras: readonly ((b: LandmarkBuilder, ground: GroundFn) => void)[] = [],
    ) {
      const { buildVoxelOsakaLandmarksAsync } = await import('./voxel-landmarks.ts');
      return buildVoxelOsakaLandmarksAsync(env, lights, ground, extras);
    },

    loadVoxelSacred() {
      return import('./voxel-sacred.ts');
    },

    async buildSacredLodStepsAsync(
      sites: readonly SacredBuilding[],
      ground: (x: number, z: number) => number,
      env: Env,
      options?: BuildVoxelSacredLodOptions,
    ) {
      const { buildVoxelSacredLodSteps: build } = await import('./voxel-sacred.ts');
      return build(sites, ground, env, lights, options);
    },

    loadVoxelVehicles() {
      return import('./voxel-vehicles.ts');
    },

    async buildCarsStepsAsync(
      env: Env,
      hf: Heightfield,
      lines: LineFeature[],
      quality: number,
      roadHeight?: (x: number, z: number, dx: number, dz: number) => number,
    ) {
      const { buildVoxelCarsSteps: build } = await import('./voxel-vehicles.ts');
      return build(env, lights, hf, lines, quality, roadHeight);
    },

    async buildRailwaysAsync(
      env: Env,
      ground: (x: number, z: number) => number,
      routes: RailwayRoute[],
      katsuraModeled = false,
      network: LineFeature[] = [],
      trackBox?: Box,
      options?: { yieldSlice?: () => Promise<void> },
    ) {
      const { buildVoxelRailwaysAsync } = await import('./voxel-vehicles.ts');
      return buildVoxelRailwaysAsync(env, lights, ground, routes, katsuraModeled, network, trackBox, options);
    },

    /**
     * Convert smooth meshes inside a loaded Three.js object or single Mesh (e.g. Kyoto Station glTF,
     * Kameoka campus, airport structures) into Greedy-Meshed voxel meshes while optionally preserving
     * named light/glow sub-objects. Also returns a clean `dispose()` callback for voxel GPU buffers.
     */
    async voxelizeObjectInPlaceAsync(
      root: THREE.Object3D,
      env: Env,
      voxelSize = 1.0,
      opts?: VoxelizeObjectInPlaceOptions,
    ): Promise<{ object: THREE.Object3D; dispose: () => void }> {
      const { voxelizeThreeObject: voxelize } = await import('./voxel-landmarks.ts');
      return voxelizeObjectInPlaceWith(voxelize, lights, root, env, voxelSize, opts);
    },
  };
}

export type VoxelWorldRuntime = ReturnType<typeof createVoxelWorldRuntime>;
