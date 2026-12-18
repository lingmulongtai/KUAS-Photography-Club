import * as THREE from 'three';
import { MeshBasicNodeMaterial, type WebGPURenderer } from 'three/webgpu';
import {
  Discard,
  Fn,
  If,
  abs,
  cameraPosition,
  clamp,
  dFdx,
  dFdy,
  dot,
  exp,
  float,
  floor,
  fract,
  fwidth,
  instancedBufferAttribute,
  int,
  length,
  max,
  min,
  mix,
  mod,
  modelWorldMatrix,
  normalize,
  positionLocal,
  select,
  smoothstep,
  step,
  texture,
  uniform,
  varying,
  varyingProperty,
  vec2,
  vec3,
  vec4,
} from 'three/tsl';
import { BAY_HANDOFF, BUILDINGS_BOX, toLocal, type Box } from '../geo.ts';
import { LINE, RAIL, type LineFeature } from '../lines-data.ts';
import { ROAD_WIDTH } from '../roads.ts';
import { RAIL_BALLAST } from '../rail-ballast.ts';
import { STROKES } from '../daimonji.ts';
import type { BasinSheet } from '../data.ts';
import type { Heightfield } from '../heightfield.ts';
import { packLocalNormals, type TerrainTextures } from '../terrain.ts';
import { terrainPositions } from '../terrain-grid.ts';
import { terrainTiles } from '../terrain-tiles.ts';
import {
  createPlaceholderDataTex,
  tslApplyHaze,
  tslBuiltAt,
  tslCityLightShimmer,
  tslHash12,
  tslShade,
  tslSkyBackground,
  tslSunShadow,
  tslVnoise,
  type TslEnv,
  type TslNode,
} from './tsl-env.ts';

const NEAR = 8;
const SPAN = 40;
const CENTRE_SPAN = 32;

/**
 * TSL/WebGPU port of buildRoadField (src/scripts/hero/roads.ts):
 * Bakes road & railway signed distance fields on the GPU using CustomBlending + MinEquation.
 */
export function buildTslRoadField(
  renderer: WebGPURenderer,
  lines: LineFeature[],
  size: number,
  box: Box = BUILDINGS_BOX,
) {
  const [minX, minZ, maxX, maxZ] = box;
  const segs: number[] = [];
  for (const f of lines) {
    let half: number;
    let kind: number;
    if (f.kind === LINE.road) {
      const rank = f.attr & 15;
      if (rank >= ROAD_WIDTH.length) continue;
      half = rank === 0 ? 1.15 : ROAD_WIDTH[rank] / 2;
      kind = rank >= 3 ? 1 : 0;
    } else if (f.kind === LINE.rail) {
      if (f.attr & RAIL.elevated) continue;
      half = f.attr & (RAIL.siding | RAIL.individual) ? 1.55 : f.attr & RAIL.multiple ? 5 : 2.6;
      kind = 2;
    } else continue;
    const p = f.pts;
    for (let i = 0; i < p.length - 2; i += 2) {
      if (p[i] === p[i + 2] && p[i + 1] === p[i + 3]) continue;
      segs.push(p[i], p[i + 1], p[i + 2], p[i + 3], half, kind);
    }
  }
  const count = segs.length / 6;
  const segArr = new Float32Array(count * 4);
  const halfArr = new Float32Array(count);
  const kindArr = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    const o = i * 6;
    segArr[i * 4] = segs[o];
    segArr[i * 4 + 1] = segs[o + 1];
    segArr[i * 4 + 2] = segs[o + 2];
    segArr[i * 4 + 3] = segs[o + 3];
    halfArr[i] = segs[o + 4];
    kindArr[i] = segs[o + 5];
  }

  const geo = new THREE.InstancedBufferGeometry();
  geo.setAttribute(
    'position',
    new THREE.Float32BufferAttribute([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, -1, 0, 1, 1, 0, -1, 1, 0], 3),
  );
  const segAttr = new THREE.InstancedBufferAttribute(segArr, 4);
  const halfAttr = new THREE.InstancedBufferAttribute(halfArr, 1);
  const kindAttr = new THREE.InstancedBufferAttribute(kindArr, 1);
  geo.setAttribute('iSeg', segAttr);
  geo.setAttribute('iHalf', halfAttr);
  geo.setAttribute('iKind', kindAttr);
  geo.instanceCount = count;

  const uBox = uniform(new THREE.Vector4(minX, minZ, maxX, maxZ));
  const iSeg: TslNode = instancedBufferAttribute(segAttr);
  const iHalf: TslNode = instancedBufferAttribute(halfAttr);
  const iKind: TslNode = instancedBufferAttribute(kindAttr);

  const vP: TslNode = varyingProperty('vec2', 'vRoadP');
  const vSeg: TslNode = varyingProperty('vec4', 'vRoadSeg');
  const vHalf: TslNode = varyingProperty('float', 'vRoadHalf');
  const vKind: TslNode = varyingProperty('float', 'vRoadKind');

  const mat = new MeshBasicNodeMaterial();
  mat.vertexNode = Fn(() => {
    const a = vec2(iSeg.xy).toVar();
    const b = vec2(iSeg.zw).toVar();
    const uDir = vec2(normalize(b.sub(a))).toVar();
    const nDir = vec2(uDir.y.negate(), uDir.x).toVar();
    const reach = float(iHalf.add(SPAN - NEAR)).toVar();
    const endPt = select(positionLocal.x.lessThan(0.0), a.sub(uDir.mul(reach)), b.add(uDir.mul(reach)));
    const p = endPt.add(nDir.mul(positionLocal.y).mul(reach)).toVar();

    vP.assign(p);
    vSeg.assign(iSeg);
    vHalf.assign(iHalf);
    vKind.assign(iKind);

    const uvClip = p.sub(uBox.xy).div(uBox.zw.sub(uBox.xy));
    return vec4(uvClip.x.mul(2.0).sub(1.0), float(1.0).sub(uvClip.y.mul(2.0)), 0.0, 1.0);
  })();

  mat.outputNode = Fn(() => {
    const segA = vec2(vSeg.xy).toVar();
    const segAb = vec2(vSeg.zw).sub(segA).toVar();
    const tProj = clamp(dot(vec2(vP).sub(segA), segAb).div(max(dot(segAb, segAb), 1e-6)), 0.0, 1.0);
    const centre = length(vec2(vP).sub(segA).sub(segAb.mul(tProj))).toVar();
    const edge = clamp(centre.sub(vHalf).add(NEAR).div(SPAN), 0.0, 1.0).toVar();
    const centreEnc = clamp(centre.div(CENTRE_SPAN), 0.0, 1.0);

    return select(
      vKind.greaterThan(1.5),
      vec4(1.0, 1.0, 1.0, edge),
      select(vKind.greaterThan(0.5), vec4(edge, edge, centreEnc, 1.0), vec4(edge, 1.0, 1.0, 1.0)),
    );
  })();
  mat.toneMapped = false;
  mat.blending = THREE.CustomBlending;
  mat.blendEquation = THREE.MinEquation;
  mat.blendSrc = THREE.OneFactor;
  mat.blendDst = THREE.OneFactor;
  mat.depthTest = false;
  mat.depthWrite = false;
  mat.side = THREE.DoubleSide;

  const mesh = new THREE.Mesh(geo, mat);
  mesh.frustumCulled = false;
  const bakeScene = new THREE.Scene();
  bakeScene.add(mesh);
  const bakeCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

  const target = new THREE.RenderTarget(size, size, {
    minFilter: THREE.LinearMipmapLinearFilter,
    magFilter: THREE.LinearFilter,
    generateMipmaps: true,
    depthBuffer: false,
  });
  target.texture.anisotropy = 8;

  const prevTarget = renderer.getRenderTarget();
  const prevColor = renderer.getClearColor(new THREE.Color());
  const prevAlpha = renderer.getClearAlpha();
  const prevAuto = renderer.autoClear;
  const prevTone = renderer.toneMapping;
  try {
    renderer.setClearColor(0xffffff, 1);
    renderer.autoClear = true;
    renderer.toneMapping = THREE.NoToneMapping;
    renderer.setRenderTarget(target);
    renderer.render(bakeScene, bakeCam);
  } finally {
    renderer.setRenderTarget(prevTarget);
    renderer.setClearColor(prevColor, prevAlpha);
    renderer.autoClear = prevAuto;
    renderer.toneMapping = prevTone;
    geo.dispose();
    mat.dispose();
  }

  return { texture: target.texture, segments: count, dispose: () => target.dispose() };
}

const v4 = (b: Box) => new THREE.Vector4(b[0], b[1], b[2], b[3]);

function boxUv(b: TslNode, p: TslNode): TslNode {
  return p.sub(b.xy).div(b.zw.sub(b.xy));
}

function boxInset(b: TslNode, p: TslNode): TslNode {
  const d = vec2(min(vec2(p).sub(vec2(b.xy)), vec2(b.zw).sub(vec2(p))));
  return min(d.x, d.y);
}

function insideBox(b: TslNode, p: TslNode, m: number): TslNode {
  return smoothstep(0.0, float(m), boxInset(b, p));
}

function segmentDist(p: TslNode, s: TslNode): TslNode {
  const ab = s.zw.sub(s.xy).toVar();
  return length(p.sub(s.xy).sub(ab.mul(clamp(dot(p.sub(s.xy), ab).div(max(dot(ab, ab), 1e-4)), 0.0, 1.0))));
}

function forestEvergreenMask(p: TslNode, elev: TslNode, nz: TslNode): TslNode {
  const grove = smoothstep(0.3, 0.7, tslVnoise(p.mul(0.004545)).mul(0.72).add(tslVnoise(p.mul(0.01333)).mul(0.28)));
  const elevBias = smoothstep(180.0, 580.0, elev).mul(0.34);
  const northBias = float(1.0).sub(smoothstep(-0.32, 0.18, nz)).mul(0.16);
  return clamp(grove.mul(0.48).add(elevBias).add(northBias), 0.06, 0.94);
}

/**
 * TSL port of buildTerrain (src/scripts/hero/terrain.ts)
 */
export function buildTslTerrain(
  tenv: TslEnv,
  hf: Heightfield,
  center: { x: number; z: number },
  tex: TerrainTextures,
  segments = 576,
) {
  const kinkaku = toLocal(35.0395092, 135.7284548);
  const kiyomizu = toLocal(34.9946668, 135.7849382);
  const pos = terrainPositions(hf, center, segments);
  const localNormals = packLocalNormals(tex.normalNear, tex.regional?.normal);
  const sheets: BasinSheet[] = tex.sheets ?? [{ id: 'city', box: tex.aerialCityBox, uv: [0, 0, 1, 1] as Box }];
  const fallbackRoad = createPlaceholderDataTex([255, 255, 255, 255]);
  const fallbackKamo = createPlaceholderDataTex([0, 0, 0, 255]);

  const uTerrainBounds = uniform(v4(hf.bounds));
  const uAerialWideBox = uniform(v4(tex.aerialWideBox));
  const uCityOn = uniform(tex.aerialCity ? 1 : 0);
  const uWoodlandBox = uniform(v4(tex.aerialWideBox));
  const uWoodlandOn = uniform(0);
  const uTempleGrounds = uniform(new THREE.Vector4(kinkaku.x, kinkaku.z, kiyomizu.x, kiyomizu.z));
  const uNormalFarBox = uniform(v4(tex.normalFarBox));
  const uNormalNearBox = uniform(v4(tex.normalNearBox));
  const uRegionalBox = uniform(v4(tex.regional?.box ?? tex.normalFarBox));
  const uRegionalOn = uniform(tex.regional ? 1 : 0);
  const uOuterBox = uniform(v4(tex.outer?.box ?? tex.normalFarBox));
  const uOuterOn = uniform(tex.outer ? 1 : 0);
  const uBayHandoff = uniform(0);
  const uKamoBox = uniform(new THREE.Vector4(0, 0, 1, 1));
  const uKamoOn = uniform(0);
  const uRoadBox = uniform(v4(BUILDINGS_BOX));
  const uRoadsOn = uniform(0);
  const sheetBoxUniforms = sheets.map((s) => uniform(v4(s.box)));
  const sheetUvUniforms = sheets.map((s) => uniform(v4(s.uv)));
  const strokeUniforms = STROKES.map((s) => uniform(new THREE.Vector4(...s)));

  const aerialWideNode = texture(tex.aerialWide);
  const aerialCityNode = texture(tex.aerialCity ?? tex.aerialWide);
  const woodlandNode = texture(tex.aerialWide);
  const normalFarNode = texture(tex.normalFar);
  const localNormalsNode = texture(localNormals);
  const outerNormalNode = texture(tex.outer?.normal ?? tex.normalFar);
  const outerPhotoNode = texture(tex.outer?.photo ?? tex.aerialWide);
  const kamoMaskNode = texture(fallbackKamo);
  const roadsNode = texture(fallbackRoad);

  const vWorld = varying(modelWorldMatrix.mul(vec4(positionLocal, 1.0)).xyz, 'vTerrainWorld');

  const material = new MeshBasicNodeMaterial();
  material.colorNode = Fn(() => {
    const p = vWorld.xz.toVar();
    const dist = length(vWorld.sub(cameraPosition)).toVar();

    // Compute all screen-space derivatives in uniform control flow first
    const dx = dFdx(p).toVar();
    const dy = dFdy(p).toVar();
    const fp = max(length(dx), length(dy)).toVar();

    const bayDiscard = uBayHandoff
      .greaterThan(0.5)
      .and(p.x.lessThan(BAY_HANDOFF.x))
      .and(p.y.greaterThan(BAY_HANDOFF.z));

    const riverUv = boxUv(uKamoBox, p);
    const river = kamoMaskNode.sample(clamp(riverUv, 0.0, 1.0)).rg.mul(insideBox(uKamoBox, p, 1.0)).mul(uKamoOn).toVar();

    // Elevation normal blending
    const basinSurface = normalFarNode.sample(clamp(boxUv(uNormalFarBox, p), 0.0, 1.0)).toVar();
    const outerSurface = outerNormalNode.sample(clamp(boxUv(uOuterBox, p), 0.0, 1.0)).toVar();
    const nf0 = basinSurface.xyz.mul(2.0).sub(1.0);
    const nn = localNormalsNode.sample(clamp(boxUv(uNormalNearBox, p), 0.0, 1.0)).depth(int(0)).xyz.mul(2.0).sub(1.0);
    const no = outerSurface.xyz.mul(2.0).sub(1.0);
    const basin = insideBox(uNormalFarBox, p, 300.0).toVar();
    const nf = mix(nf0, mix(no, nf0, basin), uOuterOn);
    const n = normalize(mix(nf, nn, insideBox(uNormalNearBox, p, 300.0))).toVar();
    const regional = insideBox(uRegionalBox, p, 120.0).mul(uRegionalOn);
    const nr = localNormalsNode.sample(clamp(boxUv(uRegionalBox, p), 0.0, 1.0)).depth(int(1)).xyz.mul(2.0).sub(1.0);
    n.assign(normalize(mix(n, nr, regional)));

    // Sun shadow evaluated in uniform control flow before any branches/discards
    const sh = tslSunShadow(tenv, vWorld, n).toVar();

    // Multi-sheet basin aerial atlas composite (front-to-back with explicit textureGrad)
    const photo = vec3(0.0).toVar();
    const remaining = float(1.0).toVar();
    for (let i = sheets.length - 1; i >= 0; i--) {
      const sBox = sheetBoxUniforms[i];
      const sRect = sheetUvUniforms[i];
      const weight = insideBox(sBox, p, 160.0).mul(uCityOn).toVar();
      const sUv = mix(sRect.xy, sRect.zw, boxUv(sBox, p).mul(vec2(1.0, -1.0)).add(vec2(0.0, 1.0)));
      const sScale = sRect.zw.sub(sRect.xy).div(sBox.zw.sub(sBox.xy)).mul(vec2(1.0, -1.0));
      const sampleRgb = aerialCityNode.sample(clamp(sUv, 0.0, 1.0)).grad(dx.mul(sScale), dy.mul(sScale)).rgb;
      photo.addAssign(sampleRgb.mul(remaining).mul(weight));
      remaining.mulAssign(float(1.0).sub(weight));
    }

    const blockPhoto = (texNode: TslNode, boxU: TslNode) => {
      const scale = vec2(1.0, -1.0).div(boxU.zw.sub(boxU.xy));
      const pUv = boxUv(boxU, p).mul(vec2(1.0, -1.0)).add(vec2(0.0, 1.0));
      return texNode.sample(clamp(pUv, 0.0, 1.0)).grad(dx.mul(scale), dy.mul(scale)).rgb;
    };

    const outerW = uOuterOn.mul(float(1.0).sub(insideBox(uAerialWideBox, p, 300.0))).toVar();
    const wideRgb = blockPhoto(aerialWideNode, uAerialWideBox);
    const outerMapped = insideBox(uOuterBox, p, 1000.0);
    const outerRgb = mix(vec3(0.22, 0.25, 0.22), blockPhoto(outerPhotoNode, uOuterBox), outerMapped);
    photo.addAssign(remaining.mul(mix(wideRgb, outerRgb, outerW)));

    const forestUV = p.sub(uWoodlandBox.xy).div(uWoodlandBox.zw.sub(uWoodlandBox.xy));
    const mappedForest = woodlandNode
      .sample(clamp(forestUV, 0.0, 1.0))
      .r.mul(uWoodlandOn)
      .mul(insideBox(uWoodlandBox, p, 5.0))
      .toVar();

    const photoGreen = smoothstep(0.0, 0.05, photo.g.sub(max(photo.r, photo.b.mul(0.9))))
      .mul(float(1.0).sub(smoothstep(0.05, 0.2, dot(photo, vec3(0.33)))))
      .toVar();
    const green = max(photoGreen, mappedForest).toVar();
    photo.assign(mix(photo, mix(photo, vec3(0.12, 0.17, 0.075), mix(float(0.6), float(0.35), photoGreen)), mappedForest));

    const near = float(1.0).sub(smoothstep(600.0, 3500.0, dist)).toVar();
    If(near.greaterThan(0.0), () => {
      const k1 = float(1.0).sub(smoothstep(0.2, 0.45, fp.mul(0.22)));
      const k2 = float(1.0).sub(smoothstep(0.2, 0.45, fp.mul(0.55)));
      const c1 = tslVnoise(p.mul(0.22)).toVar();
      const c2 = tslVnoise(p.mul(0.55).add(7.0));
      const canopy = mix(float(0.5), c1, k1).mul(0.65).add(mix(float(0.5), c2, k2).mul(0.35));
      const synthetic = green.mul(near);
      photo.mulAssign(mix(float(1.0), float(0.72).add(canopy.mul(0.56)), synthetic));
      const gx = tslVnoise(p.mul(0.22).add(vec2(0.6, 0.0))).sub(c1);
      const gy = tslVnoise(p.mul(0.22).add(vec2(0.0, 0.6))).sub(c1);
      n.assign(normalize(n.add(vec3(gx.negate(), 0.0, gy.negate()).mul(0.9).mul(synthetic).mul(k1))));
    });

    const albedo = photo.mul(0.68).mul(mix(vec3(1.0), vec3(1.07, 1.0, 0.9), green)).toVar();
    albedo.assign(mix(vec3(dot(albedo, vec3(0.3, 0.55, 0.15))), albedo, 0.9));

    const bank = clamp(river.y.sub(river.x).mul(2.2), 0.0, 0.9).toVar();
    albedo.assign(mix(albedo, vec3(0.24, 0.22, 0.17), bank));

    const garden = max(
      float(1.0).sub(smoothstep(120.0, 240.0, length(p.sub(uTempleGrounds.xy)))),
      float(1.0).sub(smoothstep(100.0, 220.0, length(p.sub(uTempleGrounds.zw)))),
    ).toVar();
    const chroma = max(albedo.r, max(albedo.g, albedo.b)).sub(min(albedo.r, min(albedo.g, albedo.b)));
    const neutral = float(1.0).sub(smoothstep(0.025, 0.095, chroma)).toVar();
    const lum0 = dot(albedo, vec3(0.3, 0.55, 0.15));
    albedo.assign(mix(albedo, albedo.div(float(1.0).add(lum0.mul(2.8))), neutral.mul(garden)));

    const dense = tslBuiltAt(tenv, p, 40.0);
    const urban = smoothstep(0.04, 0.3, dense).toVar();
    const lum1 = dot(albedo, vec3(0.3, 0.55, 0.15));
    const squeeze = mix(float(2.6), float(5.5), urban);
    albedo.assign(mix(albedo, albedo.div(float(1.0).add(lum1.mul(squeeze))).mul(vec3(1.06, 1.0, 0.9)), neutral));

    const groundNear = float(1.0).sub(smoothstep(450.0, 1800.0, dist)).toVar();
    If(groundNear.greaterThan(0.0), () => {
      const mossPatch = tslVnoise(p.mul(0.035).add(vec2(13.0, 27.0))).toVar();
      const grain = mix(float(0.5), tslVnoise(p.mul(1.8)), float(1.0).sub(smoothstep(0.16, 0.5, fp.mul(1.8)))).toVar();
      const moss = smoothstep(0.34, 0.72, mossPatch).mul(smoothstep(0.55, 0.95, n.y));
      const earth = vec3(0.075, 0.048, 0.026).mul(float(0.85).add(grain.mul(0.3)));
      const floorColor = mix(earth, vec3(0.04, 0.075, 0.025), moss);
      const floorSlope = smoothstep(0.9, 0.985, n.y);
      const forestFloor = float(1.0).sub(smoothstep(80.0, 240.0, dist));
      const cover = clamp(
        green.mul(0.86).mul(floorSlope).mul(forestFloor).add(garden.mul(float(0.32).add(green.mul(0.34)))),
        0.0,
        0.96,
      ).mul(groundNear);
      albedo.assign(mix(albedo, floorColor, cover));
      n.assign(normalize(n.add(vec3(grain.sub(0.5).mul(0.035), 0.0, mossPatch.sub(0.5).mul(0.045)).mul(cover))));
    });

    // Daimonji fire beds
    const fireBed = float(0.0).toVar();
    If(length(p.sub(strokeUniforms[0].xy)).lessThan(260.0), () => {
      const bedDist = min(
        min(segmentDist(p, strokeUniforms[0]), segmentDist(p, strokeUniforms[1])),
        min(segmentDist(p, strokeUniforms[2]), segmentDist(p, strokeUniforms[3])),
      );
      fireBed.assign(float(1.0).sub(smoothstep(float(4.5), float(7.5).add(fp), bedDist)));
      albedo.assign(
        mix(albedo, vec3(0.2, 0.17, 0.1).mul(float(0.85).add(tslVnoise(p.mul(0.4)).mul(0.3))), fireBed.mul(0.9)),
      );
    });

    // Road distance field sampling (WebGPURenderer RenderTarget UVs run top-left north-to-south on both backends)
    const roadSpan = uRoadBox.zw.sub(uRoadBox.xy).toVar();
    const roadGradX = dx.div(roadSpan).toVar();
    const roadGradY = dy.div(roadSpan).toVar();
    const sampleRoadField = (pt: TslNode) => {
      const rUv = pt.sub(uRoadBox.xy).div(roadSpan).toVar();
      const raw = roadsNode.sample(clamp(rUv, 0.0, 1.0)).grad(roadGradX, roadGradY);
      const valid = step(0.5, uRoadsOn)
        .mul(step(0.0001, rUv.x))
        .mul(step(rUv.x, 0.9999))
        .mul(step(0.0001, rUv.y))
        .mul(step(rUv.y, 0.9999));
      return mix(vec4(1.0), raw, valid);
    };

    const fRoad = sampleRoadField(p).toVar();
    const rdEdge = fRoad.r.mul(SPAN).sub(NEAR).toVar();
    const rdAvenue = fRoad.g.mul(SPAN).sub(NEAR).toVar();
    const rdCentre = fRoad.b.mul(CENTRE_SPAN).toVar();
    const rdRail = fRoad.a.mul(SPAN).sub(NEAR).toVar();

    const aa = max(fp.mul(0.6), 0.12).toVar();
    const onRoad = float(1.0).sub(smoothstep(aa.negate(), aa, rdEdge)).toVar();
    const onAve = float(1.0).sub(smoothstep(aa.negate(), aa, rdAvenue)).toVar();
    const walk = float(1.0).sub(smoothstep(aa.negate(), aa, rdAvenue.sub(3.2))).mul(float(1.0).sub(onAve)).toVar();
    const railAA = clamp(fwidth(rdRail).mul(0.6), 0.12, 6.0);
    const onRail = float(1.0).sub(smoothstep(railAA.negate(), railAA, rdRail)).toVar();
    const fine = float(1.0).sub(smoothstep(0.6, 2.5, fp));

    const patchy = mix(float(0.5), tslVnoise(p.mul(0.07)), float(1.0).sub(smoothstep(4.0, 12.0, fp))).toVar();
    const asphaltGrain = mix(float(0.5), tslVnoise(p.mul(1.45)), float(1.0).sub(smoothstep(0.18, 0.65, fp.mul(1.45))));
    const asphalt = vec3(0.084, 0.087, 0.093)
      .mul(float(0.84).add(patchy.mul(0.22)).add(asphaltGrain.mul(0.14)))
      .toVar();
    asphalt.assign(mix(asphalt, asphalt.mul(1.22), onAve));

    const halfW = max(rdCentre.sub(rdAvenue), 1.0);
    const cPx = sampleRoadField(p.add(vec2(1.5, 0.0))).b.mul(CENTRE_SPAN);
    const cMx = sampleRoadField(p.sub(vec2(1.5, 0.0))).b.mul(CENTRE_SPAN);
    const cPy = sampleRoadField(p.add(vec2(0.0, 1.5))).b.mul(CENTRE_SPAN);
    const cMy = sampleRoadField(p.sub(vec2(0.0, 1.5))).b.mul(CENTRE_SPAN);
    const grad = vec2(cPx.sub(cMx), cPy.sub(cMy)).toVar();
    const along = normalize(vec2(grad.y.negate(), grad.x).add(vec2(1e-5, 1e-5))).toVar();
    If(along.x.lessThan(0.0).or(abs(along.x).lessThan(1e-4).and(along.y.lessThan(0.0))), () => {
      along.assign(along.negate());
    });
    If(abs(along.x).greaterThan(0.985), () => {
      along.assign(vec2(1.0, 0.0));
    }).ElseIf(abs(along.y).greaterThan(0.985), () => {
      along.assign(vec2(0.0, 1.0));
    });

    const sRoad = dot(p, along).toVar();
    const fwS = fwidth(sRoad);
    const straight = smoothstep(0.75, 0.95, length(grad).div(3.0))
      .mul(float(1.0).sub(smoothstep(1.6, 3.0, fwS.div(max(fp, 0.05)))))
      .toVar();
    const dash = smoothstep(0.45, 0.5, fract(sRoad.div(10.0))).mul(
      float(1.0).sub(smoothstep(0.95, 1.0, fract(sRoad.div(10.0)))),
    );
    const lane = abs(fract(rdCentre.div(3.4).add(0.5)).sub(0.5)).mul(3.4);
    const mark0 = float(1.0)
      .sub(smoothstep(float(0.12).sub(aa), float(0.12).add(aa), rdCentre))
      .add(
        float(1.0)
          .sub(smoothstep(float(0.08).sub(aa), float(0.08).add(aa), lane))
          .mul(dash)
          .mul(straight)
          .mul(step(2.5, rdCentre))
          .mul(step(rdCentre, halfW.sub(2.0))),
      )
      .add(float(1.0).sub(smoothstep(float(0.08).sub(aa), float(0.08).add(aa), abs(rdAvenue.add(0.7)))));
    const mark = clamp(mark0, 0.0, 1.0).mul(onAve).mul(fine).mul(min(float(1.0), float(0.25).div(aa))).toVar();
    const street = mix(asphalt, vec3(0.5, 0.5, 0.48), mark);
    const paving = mix(vec3(0.27, 0.26, 0.24), vec3(0.16, 0.145, 0.12), garden);
    albedo.assign(mix(albedo, paving.mul(float(0.9).add(patchy.mul(0.2))), walk.mul(0.85)));
    albedo.assign(mix(albedo, street, onRoad.mul(0.98)));
    albedo.assign(mix(albedo, vec3(RAIL_BALLAST[0], RAIL_BALLAST[1], RAIL_BALLAST[2]), onRail.mul(0.9)));

    const contact = tslBuiltAt(tenv, p, 9.0);
    albedo.mulAssign(float(1.0).sub(smoothstep(0.05, 0.6, contact).mul(0.5)).sub(urban.mul(0.22)));

    // Distant mapped forest seasonal tone
    const farForest = smoothstep(0.18, 0.55, mappedForest)
      .mul(float(1.0).sub(max(max(onRoad, onRail), max(bank, fireBed))))
      .mul(float(1.0).sub(urban))
      .mul(smoothstep(850.0, 3400.0, dist))
      .toVar();
    If(farForest.greaterThan(0.001), () => {
      const evg = forestEvergreenMask(p, vWorld.y, n.z);
      const conAlb = vec3(0.019, 0.05, 0.018);
      const decAlb = vec3(0.042, 0.081, 0.019);
      const m1 = mix(float(0.5), tslVnoise(p.mul(0.045).add(3.1)), float(1.0).sub(smoothstep(6.0, 22.0, fp)));
      const m2 = mix(float(0.5), tslVnoise(p.mul(0.014).add(11.7)), float(1.0).sub(smoothstep(18.0, 65.0, fp)));
      const farCanopyAlb = mix(decAlb, conAlb, evg).mul(float(0.84).add(m1.mul(0.55).add(m2.mul(0.45)).mul(0.32)));
      const farW = farForest.mul(mix(float(0.45), float(0.78), smoothstep(2600.0, 11000.0, dist)));
      albedo.assign(mix(albedo, farCanopyAlb, farW));
    });

    const litLift = float(1.0).add(smoothstep(0.64, 0.96, sh).mul(tenv.u.uSunbreak).mul(0.13));
    albedo.mulAssign(litLift);
    const col = tslShade(tenv, albedo, n, vWorld, sh).toVar();

    // Nocturnal streetlamps & distant basin overview light
    const emit = vec3(0.0).toVar();
    If(tenv.u.uCity.greaterThan(0.01), () => {
      const inKerb = max(rdAvenue.negate(), 0.0);
      const ph = fract(sRoad.div(28.0)).sub(0.5);
      const pool0 = exp(inKerb.mul(inKerb).div(-14.0)).mul(exp(ph.mul(ph).mul(-40.0)));
      const pool = mix(float(0.3), pool0.mul(1.7), float(1.0).sub(smoothstep(3.0, 9.0, fp)).mul(straight));
      emit.addAssign(vec3(1.0, 0.66, 0.36).mul(0.03).mul(onRoad.sub(onAve.mul(onRoad))));
      emit.addAssign(
        vec3(1.0, 0.84, 0.62).mul(onAve).mul(float(0.012).add(pool.mul(0.1))).mul(float(1.0).add(mark.mul(0.6))),
      );
      emit.addAssign(vec3(1.0, 0.85, 0.66).mul(walk).mul(float(0.01).add(pool.mul(0.05))));
      const halo = smoothstep(900.0, 4000.0, dist);
      emit.addAssign(
        vec3(1.0, 0.74, 0.46)
          .mul(exp(max(rdAvenue, 0.0).div(-14.0)))
          .mul(float(1.0).sub(smoothstep(16.0, 30.0, rdAvenue)))
          .mul(halo)
          .mul(0.18),
      );

      const distantLight = float(1.0)
        .sub(basinSurface.a)
        .mul(basin)
        .add(float(1.0).sub(outerSurface.a).mul(float(1.0).sub(basin)).mul(uOuterOn).mul(insideBox(uOuterBox, p, 120.0)));
      const coreInset = boxInset(tenv.u.uBuiltBox, p);
      const core = uRoadsOn.mul(smoothstep(0.0, 180.0, coreInset));
      const detailed = uRoadsOn.mul(smoothstep(-30.0, 0.0, coreInset));
      const resolved = float(1.0).sub(smoothstep(30.0, 110.0, fp));
      emit.mulAssign(mix(float(1.0), resolved, max(core, detailed)));

      const overviewGain = mix(float(0.08), float(1.0), smoothstep(1200.0, 4000.0, dist));
      const lampCell = p.div(18.0).toVar();
      const lampSeed = tslHash12(floor(lampCell)).toVar();
      const lampAt = fract(lampCell)
        .sub(0.5)
        .sub(vec2(lampSeed, fract(lampSeed.mul(7.13))).sub(0.5).mul(0.5));
      const lampAA = max(fp.div(18.0), 0.02);
      const lampDot = float(1.0).sub(smoothstep(float(0.22).sub(lampAA), float(0.22).add(lampAA), length(lampAt)));
      const lamps = mix(
        lampDot.mul(step(lampSeed, 0.7)).div(0.7 * 3.1416 * 0.22 * 0.22),
        float(1.0),
        smoothstep(0.35, 1.0, lampAA.mul(2.0)),
      );
      const overview0 = distantLight.mul(overviewGain).mul(float(1.0).sub(max(core.mul(resolved), detailed.mul(resolved))));
      const overview = float(1.0).sub(exp(overview0.mul(-1.6))).div(1.6).mul(0.62);
      emit.assign(max(emit, vec3(0.65, 0.47, 0.29).mul(overview).mul(lamps)));
      emit.mulAssign(tenv.u.uCity.mul(tslCityLightShimmer(tenv, vWorld)));
    });

    // Campus pulse ring
    If(tenv.u.uHighlight.greaterThan(0.0).and(tenv.u.uCampusDetail.lessThan(0.5)), () => {
      const dCamp = length(p.sub(tenv.u.uCampus));
      const wave = mod(tenv.u.uTime.mul(40.0), 160.0);
      const r0 = dCamp.sub(175.0).div(3.5);
      const r1 = dCamp.sub(175.0).sub(wave).div(6.0);
      const ring = exp(r0.mul(r0).negate()).add(exp(r1.mul(r1).negate()).mul(0.5).mul(float(1.0).sub(wave.div(160.0))));
      emit.addAssign(vec3(0.39, 0.86, 0.9).mul(ring).mul(tenv.u.uHighlight).mul(2.5));
    });

    // Discard river/bay pixels AFTER all screen derivatives and shadow taps
    If(river.x.greaterThan(0.5).or(bayDiscard), () => {
      Discard();
    });

    const ground = tslApplyHaze(tenv, col, emit, vWorld).toVar();
    const inset = boxInset(uTerrainBounds, p);
    const edgeWidth = clamp(dist.mul(0.08), 40.0, 1500.0);
    If(inset.lessThan(edgeWidth), () => {
      ground.assign(
        mix(tslSkyBackground(tenv, normalize(vWorld.sub(cameraPosition))), ground, smoothstep(0.0, edgeWidth, inset)),
      );
    });
    return ground;
  })();
  material.depthFunc = THREE.LessDepth;

  const { mesh, position } = terrainTiles(pos, segments, material);
  mesh.renderOrder = 1;

  return {
    mesh,
    position,
    setWoodland(woodlandTex: THREE.Texture, box: Box) {
      woodlandNode.value = woodlandTex;
      uWoodlandBox.value.set(...box);
      uWoodlandOn.value = 1;
    },
    setRoads(roadTex: THREE.Texture, box: Box = BUILDINGS_BOX) {
      roadsNode.value = roadTex;
      uRoadBox.value.set(...box);
      uRoadsOn.value = 1;
    },
    setChannelMask(maskTex: THREE.Texture, box: Box) {
      kamoMaskNode.value = maskTex;
      uKamoBox.value.set(...box);
      uKamoOn.value = 1;
    },
    dispose() {
      localNormals.dispose();
      fallbackRoad.dispose();
      fallbackKamo.dispose();
      material.dispose();
      mesh.traverse((o) => {
        if (o instanceof THREE.Mesh) o.geometry.dispose();
      });
    },
  };
}
