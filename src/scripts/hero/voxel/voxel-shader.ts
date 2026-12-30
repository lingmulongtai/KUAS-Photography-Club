import * as THREE from 'three';
import { ENV_GLSL, SHADOW_GLSL, type Env } from '../env.ts';
import { SURFACE_WEATHER_GLSL, VALLEY_MIST_GLSL } from '../valley-mist-glsl.ts';
import { WET_ROAD_GLSL } from '../wet-road-glsl.ts';
import type { LinearRGB } from './voxel-types.ts';

/** Maximum nearest active local nocturnal pseudo-GI bounce lights per frame. */
export const MAX_VOXEL_LIGHTS = 12;

/** 2D spatial hash grid cell size (metres) for O(1) nearby bounce-light queries. */
export const VOXEL_LIGHT_CELL_SIZE = 128;

const lightCellKey = (gx: number, gz: number): number => (gx + 32768) * 65536 + (gz + 32768);

export interface VoxelPointLight {
  x: number;
  y: number;
  z: number;
  /** Influence radius in metres (e.g. lantern 6m, stall 5m, vending 3.5m, streetlamp 12m). */
  radius: number;
  /** Linear RGB × intensity (e.g. lantern [1.8, 0.45, 0.081]). */
  color: LinearRGB;
  /** Attenuation core radius r0 in metres (e.g. 0.4..1.5). */
  r0: number;
}

export interface VoxelLightUniforms {
  uVLPos: { value: THREE.Vector4[] };
  uVLCol: { value: THREE.Vector4[] };
  uVLN: { value: number };
  /** Bounding sphere `(anchorX, anchorY, anchorZ, maxReachSq)` enclosing all active `uVLPos` lights. */
  uVLBounds: { value: THREE.Vector4 };
}

/**
 * Shared manager for warm nocturnal pseudo-GI bounce lights (lanterns, stalls, vending machines, lamps).
 * Every voxel material references the exact same uniform objects, so calling `updateForCamera(x, y, z)`
 * once per frame illuminates nearby streets, stone paving, crosswalks, walls, and trees with warm bounce glow.
 */
export class VoxelLightRig {
  readonly uniforms: VoxelLightUniforms;
  private readonly sources = new Map<string, VoxelPointLight[]>();
  private flat: VoxelPointLight[] = [];
  private readonly grid = new Map<number, number[]>();
  private dirty = false;
  private cityActive = true;
  private readonly bestIdx = new Int32Array(MAX_VOXEL_LIGHTS);
  private readonly bestD2 = new Float64Array(MAX_VOXEL_LIGHTS);

  constructor() {
    const pos: THREE.Vector4[] = [];
    const col: THREE.Vector4[] = [];
    for (let i = 0; i < MAX_VOXEL_LIGHTS; i++) {
      pos.push(new THREE.Vector4(0, -9999, 0, 1));
      col.push(new THREE.Vector4(0, 0, 0, 1));
    }
    this.uniforms = {
      uVLPos: { value: pos },
      uVLCol: { value: col },
      uVLN: { value: 0 },
      uVLBounds: { value: new THREE.Vector4(0, 0, 0, 0) },
    };
  }

  /** Toggle nocturnal light evaluation globally (e.g. `setCityActive(env.uCity.value > 0.01)`). */
  setCityActive(active: boolean): void {
    this.cityActive = active;
    if (!active) {
      this.uniforms.uVLN.value = 0;
      this.uniforms.uVLBounds.value.w = 0;
    }
  }

  /** Register or replace a named batch of static bounce light sources (e.g. 'street-props', 'landmarks'). */
  setSource(key: string, lights: readonly VoxelPointLight[]): void {
    this.sources.set(key, lights.slice());
    this.dirty = true;
  }

  removeSource(key: string): void {
    if (this.sources.delete(key)) this.dirty = true;
  }

  private rebuildFlat(): void {
    const next: VoxelPointLight[] = [];
    this.grid.clear();
    const invCell = 1 / VOXEL_LIGHT_CELL_SIZE;
    for (const batch of this.sources.values()) {
      for (let i = 0; i < batch.length; i++) {
        const l = batch[i];
        const idx = next.length;
        next.push(l);
        const key = lightCellKey(Math.floor(l.x * invCell), Math.floor(l.z * invCell));
        let bucket = this.grid.get(key);
        if (!bucket) {
          bucket = [];
          this.grid.set(key, bucket);
        }
        bucket.push(idx);
      }
    }
    this.flat = next;
    this.dirty = false;
  }

  get lightCount(): number {
    if (this.dirty) this.rebuildFlat();
    return this.flat.length;
  }

  /**
   * Select up to 12 nearest active bounce lights within `maxRange` metres of `(cx, cy, cz)`.
   * - O(1) early-out in broad daylight when `cityIntensity <= 0.01` (or `setCityActive(false)`).
   * - Scans only nearby 128 m spatial-hash cells in expanding rings with AABB distance pruning.
   * - Updates `uVLBounds` `(cx, cy, cz, maxReachSq)` so distant GPU fragments skip the 12-light loop.
   * Zero allocations on the hot loop.
   */
  updateForCamera(cx: number, cy: number, cz: number, maxRange = 280, cityIntensity?: number): void {
    if (cityIntensity !== undefined ? cityIntensity <= 0.01 : !this.cityActive) {
      this.uniforms.uVLN.value = 0;
      this.uniforms.uVLBounds.value.set(cx, cy, cz, 0);
      return;
    }
    if (this.dirty) this.rebuildFlat();
    const list = this.flat;
    if (list.length === 0) {
      this.uniforms.uVLN.value = 0;
      this.uniforms.uVLBounds.value.set(cx, cy, cz, 0);
      return;
    }

    const maxR2 = maxRange * maxRange;
    const bestIdx = this.bestIdx;
    const bestD2 = this.bestD2;
    bestIdx.fill(-1);
    bestD2.fill(Infinity);
    let count = 0;

    const considerLight = (idx: number) => {
      const l = list[idx];
      const dx = l.x - cx;
      const dy = l.y - cy;
      const dz = l.z - cz;
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 > maxR2) return;
      if (count < MAX_VOXEL_LIGHTS) {
        bestIdx[count] = idx;
        bestD2[count] = d2;
        count++;
        for (let k = count - 1; k > 0 && bestD2[k] < bestD2[k - 1]; k--) {
          const td = bestD2[k - 1]; bestD2[k - 1] = bestD2[k]; bestD2[k] = td;
          const ti = bestIdx[k - 1]; bestIdx[k - 1] = bestIdx[k]; bestIdx[k] = ti;
        }
      } else if (d2 < bestD2[MAX_VOXEL_LIGHTS - 1]) {
        bestIdx[MAX_VOXEL_LIGHTS - 1] = idx;
        bestD2[MAX_VOXEL_LIGHTS - 1] = d2;
        for (let k = MAX_VOXEL_LIGHTS - 1; k > 0 && bestD2[k] < bestD2[k - 1]; k--) {
          const td = bestD2[k - 1]; bestD2[k - 1] = bestD2[k]; bestD2[k] = td;
          const ti = bestIdx[k - 1]; bestIdx[k - 1] = bestIdx[k]; bestIdx[k] = ti;
        }
      }
    };

    const cellSize = VOXEL_LIGHT_CELL_SIZE;
    const maxRing = Math.ceil(maxRange / cellSize);
    const gridSpan = 2 * maxRing + 1;

    if (gridSpan * gridSpan > this.grid.size * 2) {
      // Pathologically huge `maxRange`: direct flat scan avoids probing empty cells.
      for (let i = 0; i < list.length; i++) considerLight(i);
    } else {
      const cgx = Math.floor(cx / cellSize);
      const cgz = Math.floor(cz / cellSize);
      const visitCell = (gx: number, gz: number) => {
        const bucket = this.grid.get(lightCellKey(gx, gz));
        if (!bucket) return;
        const cutoffD2 = count === MAX_VOXEL_LIGHTS ? bestD2[MAX_VOXEL_LIGHTS - 1] : maxR2;
        const minX = gx * cellSize;
        const maxX = minX + cellSize;
        const minZ = gz * cellSize;
        const maxZ = minZ + cellSize;
        const cdx = cx < minX ? minX - cx : cx > maxX ? cx - maxX : 0;
        const cdz = cz < minZ ? minZ - cz : cz > maxZ ? cz - maxZ : 0;
        if (cdx * cdx + cdz * cdz > cutoffD2) return;
        for (let i = 0; i < bucket.length; i++) considerLight(bucket[i]);
      };

      visitCell(cgx, cgz);
      for (let ring = 1; ring <= maxRing; ring++) {
        if (ring >= 2 && count === MAX_VOXEL_LIGHTS) {
          const ringMinDist = (ring - 1) * cellSize;
          if (ringMinDist * ringMinDist > bestD2[MAX_VOXEL_LIGHTS - 1]) break;
        }
        const zTop = cgz - ring;
        const zBot = cgz + ring;
        for (let dx = -ring; dx <= ring; dx++) {
          visitCell(cgx + dx, zTop);
          visitCell(cgx + dx, zBot);
        }
        const xLeft = cgx - ring;
        const xRight = cgx + ring;
        for (let dz = -ring + 1; dz <= ring - 1; dz++) {
          visitCell(xLeft, cgz + dz);
          visitCell(xRight, cgz + dz);
        }
      }
    }

    const posArr = this.uniforms.uVLPos.value;
    const colArr = this.uniforms.uVLCol.value;
    let maxReach = 0;
    for (let i = 0; i < count; i++) {
      const l = list[bestIdx[i]];
      const radius = Math.max(0.5, l.radius);
      posArr[i].set(l.x, l.y, l.z, radius);
      colArr[i].set(l.color[0], l.color[1], l.color[2], Math.max(0.15, l.r0));
      const reach = Math.sqrt(bestD2[i]) + radius;
      if (reach > maxReach) maxReach = reach;
    }
    this.uniforms.uVLN.value = count;
    const paddedReach = count > 0 ? maxReach + 0.01 : 0;
    this.uniforms.uVLBounds.value.set(cx, cy, cz, paddedReach * paddedReach);
  }
}

/**
 * Shared GLSL fragment helpers for MagicaVoxel lighting (include AFTER `ENV_GLSL` and `SHADOW_GLSL`).
 * - Crisp voxel seam lines inside greedy-merged quads (fwidth-anti-aliased, fades smoothly at distance)
 * - Subtle per-voxel shade/hue jitter (fades before aliasing)
 * - Strong local-normal directional contrast (`faceK`) + baked 4-neighbor vertex AO (`ao`)
 * - Cool cyan-teal night shadow floor (`#151A1C`) vs warm nocturnal pseudo-GI bounce (`uVLPos`/`uVLCol`)
 * - Per-voxel crisp upward snow cap + `applySnowShading`
 */
export const VOXEL_SHADE_GLSL = /* glsl */ `
${WET_ROAD_GLSL}
${VALLEY_MIST_GLSL}
${SURFACE_WEATHER_GLSL}
uniform vec4 uVLPos[${MAX_VOXEL_LIGHTS}];
uniform vec4 uVLCol[${MAX_VOXEL_LIGHTS}];
uniform int uVLN;
uniform vec4 uVLBounds;
uniform float uVoxelToneAmp;
uniform float uVoxelHueAmp;
uniform float uVoxelSeamStrength;
uniform float uVoxelSnowEnable;
uniform float uVoxelStripeFade;

vec3 shadeVoxelSurfaceCore(
  vec3 baseAlbedo,
  vec3 worldPos,
  vec3 worldNormal,
  vec3 localNormal,
  vec2 voxelUv,
  float ao,
  float signedEmit,
  float sh,
  float fw,
  vec2 fwv,
  float worldFp,
  float preSnowCov
){
  vec3 n = normalize(worldNormal);
  vec3 nLoc = normalize(localNormal);
  // Keep strict Nyquist anti-moire pre-filtering on grazing roofs & crosswalks, while smoothly preserving crisp
  // vertical facade seams and material grain through mid-range with zero pop on converging roof-riser normals.
  float wallMask = (1. - smoothstep(.35, .65, abs(nLoc.y))) * (1. - step(.5, uVoxelStripeFade));
  vec2 detailLo = mix(vec2(.08), vec2(.14), wallMask);
  vec2 detailHi = mix(vec2(.22), vec2(.38), wallMask);
  vec2 axisDetail = 1. - smoothstep(detailLo, detailHi, fwv);
  float detail = min(axisDetail.x, axisDetail.y);

  // Subtle per-voxel micro-variation (even across greedy-merged quads), faded before sub-pixel shimmer.
  vec3 faceCell = vec3(floor(voxelUv), dot(nLoc, vec3(13.7, 29.3, 47.1)));
  float h1 = hash13(faceCell * 1.13 + .37);
  float h2 = hash13(faceCell * 1.71 + 7.13);
  float varFade = mix(1. - smoothstep(.14, .34, fw), 1. - smoothstep(.24, .62, fw), wallMask);
  float nonEmit = step(abs(signedEmit), .01);
  // Night-only emissive cells (windows/lanterns, signedEmit > 0) read as dark architectural glass
  // or muted washi paper in daylight instead of glowing neon-orange; blend to baseAlbedo at night.
  vec3 dayEmitBase = mix(vec3(.042, .060, .088), vec3(.34, .29, .22), smoothstep(1.45, 2.30, signedEmit));
  vec3 albedo = signedEmit > .001
    ? mix(dayEmitBase, baseAlbedo, smoothstep(.06, .42, uCity))
    : baseAlbedo;
  albedo *= 1. + (h1 * 2. - 1.) * uVoxelToneAmp * varFade * nonEmit;
  albedo *= 1. + vec3(.5, 0., -.5) * (h2 * 2. - 1.) * uVoxelHueAmp * varFade * nonEmit;
  // Subtle linear chroma richness on daytime non-emissive architecture so AgX never renders walls chalky.
  if (nonEmit > .5) {
    float alLuma = dot(albedo, vec3(.2126, .7152, .0722));
    albedo = max(mix(vec3(alLuma), albedo, mix(1.09, 1.0, uCity)), vec3(0.));
  }

  // Bandwidth-limited anti-aliasing for high-contrast road paint (crosswalk zebra bars / lane dashes)
  // plus subtle weathered Japanese asphalt aggregate & tire-wear modulation on 3D road decks.
  if (uVoxelStripeFade > .5 && nonEmit > .5) {
    float paintLuma = dot(albedo, vec3(.2126, .7152, .0722));
    float isBrightPaint = smoothstep(.28, .45, paintLuma);
    float stripeAtten = smoothstep(.24, .72, fw) * isBrightPaint;
    albedo = mix(albedo, vec3(.145, .148, .156), stripeAtten * .78);
    if (n.y > .70 && paintLuma < .14) {
      float roadFine = 1. - smoothstep(.20, 1.4, worldFp);
      float roadPatch = 1. - smoothstep(2.5, 10., worldFp);
      float patchN = vnoise(worldPos.xz * .075 + 2.3);
      float grainN = vnoise(worldPos.xz * 1.55 + 7.1);
      float wearBand = vnoise(worldPos.xz * .26 + 4.8);
      albedo *= (.88 + .18 * mix(.5, patchN, roadPatch) + .12 * mix(.5, grainN, roadFine) - .07 * smoothstep(.58, .88, wearBand) * roadFine);
    }
  }

  // Crisp anti-aliased voxel block seam lines + subtle top-edge sheen on convex voxel rims.
  vec2 cellF = fract(voxelUv);
  vec2 e2 = min(cellF, 1. - cellF);
  vec2 s2 = (1. - smoothstep(vec2(.032) - fwv, vec2(.032) + fwv, e2)) * axisDetail;
  float seam = max(s2.x, s2.y) * uVoxelSeamStrength;
  float edgeBevel = (1. - smoothstep(vec2(.08) - fwv, vec2(.08) + fwv, e2)).y * detail * step(abs(nLoc.y), .5);

  // Preserve open dark-blue/teal canal, river, moat & shallow-sea voxel water in winter snow
  // (never paint snowy checkerboard patches onto unfrozen water; add subtle sky Fresnel sheen).
  // Bounds r<=0.055, b in [0.04,0.25], g/b in [0.45,1.30] reject copper domes, painted trains,
  // Lawson/awning signs, Cosmo Clock gondolas, and aircraft livery while catching all voxel water.
  float isWaterSurface = step(baseAlbedo.r * 2.05, baseAlbedo.b)
    * step(baseAlbedo.r * 1.4, baseAlbedo.g)
    * step(baseAlbedo.r, .055)
    * step(.04, baseAlbedo.b)
    * step(baseAlbedo.b, .25)
    * step(baseAlbedo.b * .45, baseAlbedo.g)
    * step(baseAlbedo.g, baseAlbedo.b * 1.30)
    * step(.70, n.y)
    * nonEmit;

  // Crisp voxel snow on upward-facing tops (n.y > 0.7); on 3D road decks (uVoxelStripeFade > 0.5),
  // align organic meandering winter slush & dark wet tire paths strictly to real car lanes
  // (never painting tire stripes onto sidewalks, curbs, yellow medians, or straight across intersections).
  vec3 dryAlbedo = albedo;
  float snowCov = 0.;
  float roadSnowWetRut = 0.;
  if (uVoxelSnowEnable > .5 && uSnow > .001 && isWaterSurface < .5) {
    if (uVoxelStripeFade > .5 && n.y > .70) {
      float snowRoadAmt = smoothstep(.22, .75, uSnow * uSnowLatScale) * nonEmit;
      if (snowRoadAmt > .01) {
        float surfLuma = dot(baseAlbedo, vec3(.2126, .7152, .0722));
        float slushBroad = vnoise(worldPos.xz * .028 + 41.3);
        float slushMid = vnoise(worldPos.xz * .095 + 13.7);
        float slushFine = mix(.5, vnoise(worldPos.xz * .38 + 27.1), 1. - smoothstep(.35, 2.2, worldFp));
        float slushField = slushBroad * .52 + slushMid * .32 + slushFine * .16;
        float farAtten = 1. - smoothstep(2.5, 14., worldFp) * .35;

        if (surfLuma < .085 && voxelUv.x > 420. && voxelUv.x < 580.) {
          // Intersection pad (crossroads): crossing & turning traffic churns the center into wide dark wet slush,
          // leaving organic drifted snow banks only around the 4 outer corners.
          vec2 jLocal = vec2(voxelUv.x - 500., voxelUv.y);
          float jRad = length(jLocal) + (slushField - .5) * 3.6;
          float jClear = (1. - smoothstep(5.5, 13.5, jRad)) * (.72 + .24 * slushMid);
          float jBase = snowRoadAmt * (.58 + .28 * slushField) * farAtten;
          snowCov = clamp(jBase * (1. - jClear * .88), 0., .84);
          roadSnowWetRut = clamp(jClear * snowRoadAmt * .72, 0., .75);
          albedo = snowMixAlbedo(albedo, worldPos, snowCov);
          albedo *= 1. - roadSnowWetRut * .28;
        } else if (surfLuma < .085 && voxelUv.x > -45. && voxelUv.x < 245.) {
          // Straight carriageway asphalt deck: decode exact rank band & centerline-relative lateral metres.
          float isRank2 = step(150., voxelUv.x);
          float isRank3 = step(50., voxelUv.x) * (1. - isRank2);
          float bandOrigin = isRank2 > .5 ? 200. : (isRank3 > .5 ? 100. : 0.);
          float absLat = abs(voxelUv.x - bandOrigin);
          float sideId = step(0., voxelUv.x - bandOrigin);

          // Continuous world-space organic steering wander & longitudinal traffic-melt patches
          // so snowy lanes read as natural wet travel bands with slushy breaks, never rigid parallel rails.
          float wA = (vnoise(worldPos.xz * .022 + vec2(3.1 + sideId * 7.3, 1.7)) - .5) * .56
                   + (vnoise(worldPos.xz * .068 + vec2(11.4, 5.2 + sideId * 4.1)) - .5) * .20;
          float wB = (vnoise(worldPos.xz * .020 + vec2(19.7 + sideId * 5.9, 8.3)) - .5) * .58
                   + (vnoise(worldPos.xz * .064 + vec2(6.2, 14.9 + sideId * 3.7)) - .5) * .20;
          float wC = (vnoise(worldPos.xz * .018 + vec2(31.2 + sideId * 6.1, 2.9)) - .5) * .60;
          float meltPatchA = .72 + .28 * vnoise(worldPos.xz * .034 + vec2(5.7, 23.1 + sideId * 8.3));
          float meltPatchB = .56 + .44 * vnoise(worldPos.xz * .030 + vec2(17.3, 9.4 + sideId * 6.7));

          // Wide soft wheel tracks + strong under-chassis slush clearing (reduces "8 narrow stripes"
          // into realistic wide melted travel lanes with subtle dual-wheel wet sheen inside each lane).
          float tireSig = .50 + min(worldFp * .32, .52);
          float bellySig = 1.18 + min(worldFp * .36, .58);
          float rutFade = 1. - smoothstep(2.4, 11.0, worldFp);

          // Helper profile per travel lane: dual wheel tracks (+/-0.68 m) + realistic under-body melt
          // (strictly squared via u*u so negative signed offsets never trigger pow NaN UB on ANGLE/D3D11)
          float clearMask = 0.;
          float tireOnly = 0.;
          if (isRank2 > .5) {
            // 2-lane street: single lane per direction centered at +/-2.05 m (only 1 melted lane per side)
            float d1 = absLat - (2.05 + wA);
            float u1L = (d1 + .66) / tireSig;
            float u1R = (d1 - .66) / tireSig;
            float u1B = d1 / bellySig;
            float wheels1 = max(exp(-(u1L * u1L)), exp(-(u1R * u1R)));
            float belly1 = exp(-(u1B * u1B)) * (.62 + .24 * slushMid);
            float laneW1 = (.74 + .26 * slushBroad) * meltPatchA;
            clearMask = max(wheels1 * .92, belly1) * laneW1;
            tireOnly = wheels1 * laneW1;
          } else {
            // 4-lane & 6-lane Kyoto avenues: inner lane (+/-1.85 m) & middle lane (+/-5.45 m) melt into
            // broad wet dark-asphalt travel corridors; outer curb lane stays largely snow-covered with sparse slush.
            float d1 = absLat - (1.85 + wA);
            float u1L = (d1 + .68) / tireSig;
            float u1R = (d1 - .68) / tireSig;
            float u1B = d1 / bellySig;
            float w1 = max(exp(-(u1L * u1L)), exp(-(u1R * u1R)));
            float b1 = exp(-(u1B * u1B)) * (.78 + .16 * slushMid);
            float c1 = max(w1, b1) * meltPatchA;

            float d2 = absLat - (5.45 + wB);
            float u2L = (d2 + .68) / tireSig;
            float u2R = (d2 - .68) / tireSig;
            float u2B = d2 / bellySig;
            float w2 = max(exp(-(u2L * u2L)), exp(-(u2R * u2R)));
            float b2 = exp(-(u2B * u2B)) * (.68 + .20 * slushMid);
            float outerScale = isRank3 > .5 ? .58 : .82;
            float c2 = max(w2, b2) * outerScale * meltPatchB;

            float c3 = 0.;
            float w3 = 0.;
            if (isRank3 < .5) {
              float d3 = absLat - (9.15 + wC);
              float s3 = tireSig * 1.15;
              float u3L = (d3 + .70) / s3;
              float u3R = (d3 - .70) / s3;
              float u3B = d3 / (bellySig * 1.12);
              w3 = max(exp(-(u3L * u3L)), exp(-(u3R * u3R)));
              float b3 = exp(-(u3B * u3B)) * .45;
              float curbTraffic = smoothstep(.46, .84, vnoise(worldPos.xz * .018 + 9.4)) * .42;
              c3 = max(w3, b3) * curbTraffic;
              w3 *= curbTraffic;
            }
            clearMask = max(c1, max(c2, c3));
            tireOnly = max(w1 * .92 * meltPatchA, max(w2 * outerScale * meltPatchB, w3));
          }

          // Break up lane margins with organic slush mottling; keep bright plowed snow on median & gutters
          float edgeBreakup = .70 + .40 * (slushMid * .55 + slushFine * .45);
          clearMask = clamp(clearMask * edgeBreakup * rutFade, 0., .94);
          float medianSnow = (1. - smoothstep(.30, 1.05, absLat)) * .34;
          float gutterStart = isRank2 > .5 ? 3.2 : (isRank3 > .5 ? 6.2 : 8.6);
          float gutterBank = smoothstep(gutterStart, gutterStart + 2.2, absLat) * .40;

          float baseSlush = snowRoadAmt * (.52 + .28 * slushField + medianSnow + gutterBank) * farAtten;
          snowCov = clamp(baseSlush * (1. - clearMask * .92), 0., .90);
          roadSnowWetRut = clamp(tireOnly * rutFade * snowRoadAmt * (.74 + .26 * slushFine), 0., .88);

          // Dirty cold-grey road slush transition along wet track borders (pure white stays on medians/gutters)
          float slushRim = clamp(clearMask * (1. - clearMask) * 3.6, 0., 1.) * snowCov;
          albedo = snowMixAlbedo(albedo, worldPos, snowCov);
          albedo = mix(albedo, albedo * vec3(.68, .72, .77), slushRim * .72);
          albedo *= 1. - roadSnowWetRut * .26;
        } else {
          // Sidewalks, curbs, cobblestones & road markings: soft trodden snow with ZERO car tire stripes!
          float isRoadPaint = smoothstep(.32, .50, surfLuma);
          float walkSnow = snowRoadAmt * (.44 + .36 * slushField) * mix(1.0, .42, isRoadPaint) * farAtten;
          snowCov = clamp(walkSnow, 0., .84);
          albedo = snowMixAlbedo(albedo, worldPos, snowCov);
        }
      }
    } else {
      float rawSnow = snowCoverFrom(n, worldPos, 0., hash13(faceCell * 1.37 + 3.1));
      snowCov = smoothstep(.42, .58, rawSnow) * step(.70, n.y) * nonEmit;
      if (snowCov > .01) albedo = snowMixAlbedo(albedo, worldPos, snowCov);
    }
  }

  // Slight outward tilt on upper bevels catches crisp sunlit edge glints without altering shadows.
  vec3 nLit = normalize(n + vec3(0., .28 * edgeBevel, 0.));
  vec3 lit = shade(albedo, nLit, worldPos, sh);
  if (isWaterSurface > .5) {
    vec3 viewDirW = normalize(cameraPosition - worldPos);
    float fresW = pow(1. - max(dot(n, viewDirW), 0.), 3.2);
    lit += mix(uZenith, uHorizon, .55) * fresW * mix(.34, .22, uCity);
  }

  // Local-axis face contrast & crisp daytime shadow separation: keeps sunlit facets bright and shaded walls
  // grounded in cool architectural shadow so cities read with sculptural 3D volume instead of milky flat blocks.
  float sunT = max(dot(n, uSunDir), 0.) * sh;
  vec3 an = abs(nLoc);
  float faceK = nLoc.y > .5 ? 1.0 : (nLoc.y < -.5 ? .46 : (an.x > .5 ? .84 : .70));
  float faceStrength = mix(
    mix(.48, .26, smoothstep(.20, .55, fw)),
    mix(.56, .38, smoothstep(.24, .70, fw)),
    wallMask
  );
  lit *= mix(1., faceK, faceStrength * (1. - .58 * sunT));

  // Baked 4-neighbor vertex AO + grounded daytime shadow contrast against additive sky wash.
  float aoFactor = clamp(ao, .26, 1.);
  float dayAo = smoothstep(-.02, .22, uSunDir.y) * (1. - uCity);
  vec3 aoTint = mix(vec3(aoFactor), mix(vec3(.84, .91, 1.05), vec3(1.), aoFactor) * aoFactor, dayAo);
  lit *= mix(vec3(1.), aoTint, 1. - .30 * sunT);
  float inDayShade = (1. - smoothstep(.04, .42, sunT)) * dayAo * nonEmit;
  lit *= mix(vec3(1.), vec3(.78, .82, .88), inDayShade * .36);
  lit *= 1. - mix(.075, .105, wallMask) * seam;

  if (snowCov > .01) {
    lit = applySnowShading(lit, n, worldPos, sh, snowCov);
  }

  // Cool cyan-teal nocturnal shadow floor (#151A1C) contrasting warm amber lantern glow.
  lit += albedo * vec3(.020, .026, .040) * uCity * aoFactor * faceK;

  // Dynamic warm/cool nocturnal pseudo-GI bounce from up to 12 nearby lanterns/vending/streetlamps.
  vec3 localBounce = vec3(0.);
  vec3 vlDelta = worldPos - uVLBounds.xyz;
  if (uCity > .01 && uVLN > 0 && dot(vlDelta, vlDelta) < uVLBounds.w) {
    for (int i = 0; i < ${MAX_VOXEL_LIGHTS}; i++) {
      if (i >= uVLN) break;
      vec3 L = uVLPos[i].xyz - worldPos;
      float d2 = dot(L, L);
      float R = uVLPos[i].w;
      if (d2 >= R * R) continue;
      float wrap = clamp((dot(n, L * inversesqrt(max(d2, 1e-4))) + .42) / 1.42, 0., 1.);
      float win = 1. - d2 / (R * R);
      float r0 = uVLCol[i].w;
      localBounce += uVLCol[i].rgb * wrap / (1. + d2 / (r0 * r0)) * (win * win);
    }
    lit += albedo * localBounce * aoFactor * uCity;
  }

  // Gently compress diffuse non-emissive peak highlights for AgX (knee 0.94, asymptote 1.045)
  // so sunlit faces keep bright sculptural pop over cool shadows while staying strictly below daytime bloom (1.05).
  float litPeak = max(max(lit.r, lit.g), lit.b);
  if (litPeak > .94) {
    float compressed = .94 + .105 * (1. - exp(-(litPeak - .94) * 2.2));
    lit *= compressed / litPeak;
  }

  // Rain-wet reflective 3D Kyoto voxel street decks, cobbles & crosswalk puddles,
  // plus icy-slush grazing sheen inside winter carved tire ruts and unified rain darkening on roofs/walls.
  // Evaluated AFTER diffuse compression with exact metric worldFp so sun glints & puddle ripples match terrain.
  if (roadSnowWetRut > .01 && nonEmit > .5) {
    vec3 toCamRut = cameraPosition - worldPos;
    vec3 vDirRut = toCamRut * inversesqrt(max(dot(toCamRut, toCamRut), 1e-6));
    vec3 reflRut = reflect(-vDirRut, n);
    float omvRut = 1. - clamp(dot(n, vDirRut), 0., 1.);
    float fresRut = .05 + .55 * (omvRut * omvRut * omvRut);
    vec3 skyRut = min(skyColor(normalize(vec3(reflRut.x, max(reflRut.y, .05), reflRut.z))), vec3(1.1));
    lit = mix(lit, skyRut * .84, clamp(fresRut * roadSnowWetRut * .48, 0., .45));
  }
  if (uWetness > .004 && nonEmit > .5 && isWaterSurface < .5) {
    if (uVoxelStripeFade > .5 && n.y > .70) {
      lit = applyWetRoadShading(lit, n, worldPos, worldPos.xz, sh, worldFp, 1.0, .25, localBounce * .85 * uCity);
    } else {
      lit = applySurfaceRainWeather(lit, dryAlbedo, n, worldPos, sh, max(snowCov, preSnowCov));
    }
  }

  // Emissive radiance: signedEmit > 0 scales with uCity (night lanterns/windows); < 0 stays always lit.
  vec3 emit = vec3(0.);
  if (signedEmit > .001) {
    float shimmer = mix(1., cityLightShimmer(worldPos), smoothstep(900., 2400., length(worldPos - cameraPosition)));
    emit = baseAlbedo * signedEmit * uCity * shimmer;
  } else if (signedEmit < -.001) {
    emit = baseAlbedo * (-signedEmit);
  }

  return applyValleyMistEmit(applyHaze(lit, emit, worldPos), emit, worldPos);
}

vec3 shadeVoxelSurfaceEx(
  vec3 baseAlbedo,
  vec3 worldPos,
  vec3 worldNormal,
  vec3 localNormal,
  vec2 voxelUv,
  float ao,
  float signedEmit,
  float sh,
  float fw,
  vec2 fwv,
  float worldFp
){
  return shadeVoxelSurfaceCore(baseAlbedo, worldPos, worldNormal, localNormal, voxelUv, ao, signedEmit, sh, fw, fwv, worldFp, 0.);
}

vec3 shadeVoxelSurfaceSnow(
  vec3 baseAlbedo,
  vec3 worldPos,
  vec3 worldNormal,
  vec3 localNormal,
  vec2 voxelUv,
  float ao,
  float signedEmit,
  float sh,
  float fw,
  vec2 fwv,
  float preSnowCov
){
  return shadeVoxelSurfaceCore(baseAlbedo, worldPos, worldNormal, localNormal, voxelUv, ao, signedEmit, sh, fw, fwv, fw, preSnowCov);
}

vec3 shadeVoxelSurface(
  vec3 baseAlbedo,
  vec3 worldPos,
  vec3 worldNormal,
  vec3 localNormal,
  vec2 voxelUv,
  float ao,
  float signedEmit,
  float sh,
  float fw,
  vec2 fwv
){
  return shadeVoxelSurfaceEx(baseAlbedo, worldPos, worldNormal, localNormal, voxelUv, ao, signedEmit, sh, fw, fwv, fw);
}
`;

export interface CreateVoxelMaterialOptions {
  /** Per-voxel brightness jitter amplitude (0..0.12; default 0.05). */
  toneAmp?: number;
  /** Per-voxel warm/cool hue jitter amplitude (0..0.06; default 0.02). */
  hueAmp?: number;
  /** Voxel seam darkening multiplier (0..1.5; default 1.0). */
  seamStrength?: number;
  /** Enable winter snow caps on upward voxel faces (default true). */
  snow?: boolean;
  /** Enable grazing Nyquist attenuation for high-contrast road stripes / crosswalks (default false). */
  stripeFade?: boolean;
  /** Enable Three.js InstancedMesh support (`instanceMatrix` + optional `instanceColor`). */
  instanced?: boolean;
  /** Render both sides (default false; voxel meshes are closed CCW outward). */
  doubleSided?: boolean;
  /** Optional smooth alpha fade-in start time (`uFadeStart`). */
  fadeIn?: boolean;
  /** Optional debug label applied to `material.name` (does not split the WebGL program cache). */
  cacheKey?: string;
}

/**
 * Create a Three.js `ShaderMaterial` for any `voxelMeshToGeometry()` voxel mesh.
 * Integrates seamlessly with `ENV_GLSL`, `SHADOW_GLSL`, `applyHaze`, and `VoxelLightRig`.
 */
export function createVoxelMaterial(
  env: Env,
  voxelLights: VoxelLightRig,
  opts: CreateVoxelMaterialOptions = {},
): THREE.ShaderMaterial {
  const instanced = opts.instanced ?? false;
  const fadeIn = opts.fadeIn ?? false;
  const doubleSided = opts.doubleSided ?? false;
  const uniforms: Record<string, THREE.IUniform> = {
    ...env,
    ...voxelLights.uniforms,
    uVoxelToneAmp: { value: opts.toneAmp ?? 0.05 },
    uVoxelHueAmp: { value: opts.hueAmp ?? 0.02 },
    uVoxelSeamStrength: { value: opts.seamStrength ?? 1.0 },
    uVoxelSnowEnable: { value: opts.snow === false ? 0 : 1 },
    uVoxelStripeFade: { value: opts.stripeFade ? 1 : 0 },
    ...(fadeIn ? { uFadeStart: { value: -999 } } : {}),
  };

  const vertexShader = /* glsl */ `
    attribute vec3 aColor;
    attribute vec4 aVoxel;
    varying vec3 vWorld;
    varying vec3 vNormalW;
    varying vec3 vNormalL;
    varying vec3 vColor;
    varying vec4 vVoxel;

    void main() {
      vNormalL = normal;
      vVoxel = aVoxel;
      vec3 col = aColor;
      ${instanced ? `
        #ifdef USE_INSTANCING_COLOR
          col *= instanceColor;
        #endif
        vec4 localPos = instanceMatrix * vec4(position, 1.);
        vec4 worldPos = modelMatrix * localPos;
        mat3 instNrm = mat3(instanceMatrix);
        vNormalW = normalize(mat3(modelMatrix) * (instNrm * normal));
      ` : `
        vec4 worldPos = modelMatrix * vec4(position, 1.);
        vNormalW = normalize(mat3(modelMatrix) * normal);
      `}
      vColor = col;
      vWorld = worldPos.xyz;
      gl_Position = projectionMatrix * viewMatrix * worldPos;
    }
  `;

  const fragmentShader = /* glsl */ `
    ${ENV_GLSL}
    ${SHADOW_GLSL}
    ${VOXEL_SHADE_GLSL}
    ${fadeIn ? `
      uniform float uFadeStart;
      float voxelBayer4(vec2 p) {
        vec2 c = mod(floor(p), 4.);
        int x = int(c.x), y = int(c.y);
        int i = y * 4 + x;
        float m = 0.;
        if (i==0) m=0.; else if (i==1) m=8.; else if (i==2) m=2.; else if (i==3) m=10.;
        else if (i==4) m=12.; else if (i==5) m=4.; else if (i==6) m=14.; else if (i==7) m=6.;
        else if (i==8) m=3.; else if (i==9) m=11.; else if (i==10) m=1.; else if (i==11) m=9.;
        else if (i==12) m=15.; else if (i==13) m=7.; else if (i==14) m=13.; else m=5.;
        return (m + .5) / 16.;
      }
    ` : ''}
    varying vec3 vWorld;
    varying vec3 vNormalW;
    varying vec3 vNormalL;
    varying vec3 vColor;
    varying vec4 vVoxel;

    void main() {
      // Derivatives and sunShadow MUST run in uniform control flow before any fragment branch.
      vec2 fwv = fwidth(vVoxel.xy);
      float fw = max(fwv.x, fwv.y);
      float worldFp = max(length(dFdx(vWorld.xz)), length(dFdy(vWorld.xz)));
      vec3 n = normalize(vNormalW);
      float sh = sunShadow(vWorld, n);

      vec3 col = shadeVoxelSurfaceEx(
        vColor,
        vWorld,
        n,
        vNormalL,
        vVoxel.xy,
        vVoxel.z,
        vVoxel.w,
        sh,
        fw,
        fwv,
        worldFp
      );
      ${fadeIn ? `
        if (uFadeStart >= -100.) {
          float fade = clamp((uTime - uFadeStart) * 2.2, 0., 1.);
          if (fade < .999 && voxelBayer4(gl_FragCoord.xy) > fade) discard;
        }
        gl_FragColor = vec4(col, 1.);
      ` : `
        gl_FragColor = vec4(col, 1.);
      `}
    }
  `;

  const mat = new THREE.ShaderMaterial({
    uniforms,
    vertexShader,
    fragmentShader,
    side: doubleSided ? THREE.DoubleSide : THREE.FrontSide,
    transparent: false,
  });
  const programKey = `voxel-std-${instanced ? 'inst' : 'static'}-${fadeIn ? 'fade' : 'opaque'}${doubleSided ? '-ds' : ''}`;
  if (opts.cacheKey) mat.name = opts.cacheKey;
  mat.customProgramCacheKey = () => programKey;
  return mat;
}
