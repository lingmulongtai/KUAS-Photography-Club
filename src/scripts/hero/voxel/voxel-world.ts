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
import type { TerrainTextures } from './voxel-terrain.ts';
import type { CreateVoxelForestOptions, ForestPhotoSource } from './voxel-trees.ts';
import { VoxelLightRig } from './voxel-shader.ts';
import { buildVoxelTerrain } from './voxel-terrain.ts';
import {
  buildVoxelRoads,
  buildVoxelRoadsAsync,
  type BuildVoxelRoadsAsyncOptions,
  type BuildVoxelRoadsOptions,
  type RoadHeightFn,
} from './voxel-roads.ts';
import { buildVoxelBridges, buildVoxelBiwaBridges, buildVoxelTransportSpans } from './voxel-bridges.ts';
import {
  buildVoxelCityAsync,
  buildVoxelCitySteps,
  buildVoxelResidentCity,
  type PanoramaEye,
  type VoxelCityBuildOptions,
  type VoxelCityData,
  type VoxelCityPredicate,
} from './voxel-buildings.ts';
import {
  buildVoxelStreetProps,
  buildVoxelStreetPropsAsync,
  type VoxelStreetPropsBakeOptions,
  type VoxelStreetPropsOptions,
} from './voxel-street-props.ts';
import { createVoxelForest, prewarmVoxelTreeTemplatesAsync } from './voxel-trees.ts';
import {
  buildVoxelCampusSteps,
  buildVoxelDeferredLandmarksAsync,
  buildVoxelOpeningLandmarksAsync,
  buildVoxelOsakaLandmarksAsync,
  loadVoxelStationFarAsync,
  voxelizeThreeObject,
  type VoxelLandmarkBakeOptions,
} from './voxel-landmarks.ts';
import { buildVoxelSacredLodSteps, type BuildVoxelSacredLodOptions } from './voxel-sacred.ts';
import {
  buildVoxelCarsSteps,
  buildVoxelRailways,
  buildVoxelRailwaysAsync,
  createTrafficAudioProbe,
  resetTrafficAudioProbe,
  type LiveTrainFleet,
  type TrafficAudioProbe,
} from './voxel-vehicles.ts';

export {
  createTrafficAudioProbe,
  resetTrafficAudioProbe,
  type LiveTrainFleet,
  type TrafficAudioProbe,
};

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
      options?: { tier?: number },
    ) {
      return buildVoxelTerrain(env, lights, hf, initialEye, tex, segments, initialPositions, options);
    },

    buildRoads(
      env: Env,
      hf: Heightfield,
      lines: LineFeature[],
      roadHeight?: RoadHeightFn,
      options?: BuildVoxelRoadsOptions,
    ) {
      return buildVoxelRoads(env, lights, hf, lines, roadHeight, options);
    },

    buildRoadsAsync(
      env: Env,
      hf: Heightfield,
      lines: LineFeature[],
      roadHeight?: RoadHeightFn,
      options?: BuildVoxelRoadsAsyncOptions,
    ) {
      return buildVoxelRoadsAsync(env, lights, hf, lines, roadHeight, options);
    },

    buildStreetProps(
      env: Env,
      hf: Pick<Heightfield, 'height'>,
      lines: LineFeature[],
      buildings: { boxes: BoxBuilding[]; polys: PolyBuilding[] },
      roadHeight?: (x: number, z: number, dx: number, dz: number) => number,
      options?: VoxelStreetPropsOptions,
    ) {
      return buildVoxelStreetProps(env, lights, hf, lines, buildings, roadHeight, options);
    },

    buildStreetPropsAsync(
      env: Env,
      hf: Pick<Heightfield, 'height'>,
      lines: LineFeature[],
      buildings: { boxes: BoxBuilding[]; polys: PolyBuilding[] },
      roadHeight?: (x: number, z: number, dx: number, dz: number) => number,
      options?: VoxelStreetPropsBakeOptions,
    ) {
      return buildVoxelStreetPropsAsync(env, lights, hf, lines, buildings, roadHeight, options);
    },

    buildBridges(env: Env, hf: Heightfield, lines: LineFeature[], channel: KamoChannel) {
      return buildVoxelBridges(env, lights, hf, lines, channel);
    },

    buildBiwaBridges(env: Env) {
      return buildVoxelBiwaBridges(env, lights);
    },

    buildTransportSpans(
      env: Env,
      source: TransportSpan[],
      ground: (x: number, z: number) => number,
      custom: Bridge[],
    ) {
      return buildVoxelTransportSpans(env, lights, source, ground, custom);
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

    prewarmTreeTemplatesAsync(yieldSlice?: () => Promise<void>) {
      return prewarmVoxelTreeTemplatesAsync(yieldSlice);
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

    buildOpeningLandmarksAsync(env: Env, hf: Heightfield, options?: VoxelLandmarkBakeOptions) {
      return buildVoxelOpeningLandmarksAsync(env, lights, hf, options);
    },

    buildDeferredLandmarksAsync(
      env: Env,
      hf: Heightfield,
      extraParts: Part[] = [],
      fadeStart = -10,
      options?: VoxelLandmarkBakeOptions,
    ) {
      return buildVoxelDeferredLandmarksAsync(env, lights, hf, extraParts, fadeStart, options);
    },

    loadStationFarAsync(
      env: Env,
      hf: Pick<Heightfield, 'height'>,
      station: THREE.Vector3,
      loadBinary: (file: string, priority?: RequestPriority) => Promise<Uint8Array>,
    ) {
      return loadVoxelStationFarAsync(env, lights, hf, station, loadBinary);
    },

    buildCampusSteps(env: Env, hf: Heightfield) {
      return buildVoxelCampusSteps(env, lights, hf);
    },

    buildOsakaLandmarksAsync(
      env: Env,
      ground: GroundFn,
      extras: readonly ((b: LandmarkBuilder, ground: GroundFn) => void)[] = [],
    ) {
      return buildVoxelOsakaLandmarksAsync(env, lights, ground, extras);
    },

    buildSacredLodSteps(
      sites: readonly SacredBuilding[],
      ground: (x: number, z: number) => number,
      env: Env,
      options?: BuildVoxelSacredLodOptions,
    ) {
      return buildVoxelSacredLodSteps(sites, ground, env, lights, options);
    },

    buildCarsSteps(
      env: Env,
      hf: Heightfield,
      lines: LineFeature[],
      quality: number,
      roadHeight?: (x: number, z: number, dx: number, dz: number) => number,
    ) {
      return buildVoxelCarsSteps(env, lights, hf, lines, quality, roadHeight);
    },

    buildRailways(
      env: Env,
      ground: (x: number, z: number) => number,
      routes: RailwayRoute[],
      katsuraModeled = false,
      network: LineFeature[] = [],
      trackBox?: Box,
    ) {
      return buildVoxelRailways(env, lights, ground, routes, katsuraModeled, network, trackBox);
    },

    buildRailwaysAsync(
      env: Env,
      ground: (x: number, z: number) => number,
      routes: RailwayRoute[],
      katsuraModeled = false,
      network: LineFeature[] = [],
      trackBox?: Box,
      options?: { yieldSlice?: () => Promise<void> },
    ) {
      return buildVoxelRailwaysAsync(env, lights, ground, routes, katsuraModeled, network, trackBox, options);
    },

    /**
     * Convert smooth meshes inside a loaded Three.js object or single Mesh (e.g. Kyoto Station glTF,
     * Kameoka campus, airport structures) into Greedy-Meshed voxel meshes while optionally preserving
     * named light/glow sub-objects. Also returns a clean `dispose()` callback for voxel GPU buffers.
     */
    voxelizeObjectInPlace(
      root: THREE.Object3D,
      env: Env,
      voxelSize = 1.0,
      opts?: { preserveNames?: RegExp; name?: string; maxDim?: number; chunkSpan?: number },
    ): { object: THREE.Object3D; dispose: () => void } {
      const toConvert = new THREE.Group();
      root.updateMatrixWorld(true);

      // Handle a standalone THREE.Mesh (e.g. buildKameokaCampus) cleanly by wrapping into a Group
      if (root instanceof THREE.Mesh && root.children.length === 0) {
        const voxelGroup = voxelizeThreeObject(root, env, lights, voxelSize, {
          maxDim: opts?.maxDim ?? 192,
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
        voxelGroup = voxelizeThreeObject(toConvert, env, lights, voxelSize, {
          maxDim: opts?.maxDim ?? 192,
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
    },
  };
}

export type VoxelWorldRuntime = ReturnType<typeof createVoxelWorldRuntime>;
