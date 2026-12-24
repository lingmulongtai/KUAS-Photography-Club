import * as THREE from 'three';
import { MeshBasicNodeMaterial } from 'three/webgpu';
import {
  Discard,
  Fn,
  If,
  abs,
  attribute,
  cameraPosition,
  clamp,
  cos,
  dFdx,
  dFdy,
  dot,
  exp,
  exp2,
  float,
  floor,
  fract,
  fwidth,
  log2,
  max,
  min,
  mix,
  mod,
  normalLocal,
  normalize,
  positionLocal,
  pow,
  reflect,
  select,
  sign,
  sin,
  smoothstep,
  step,
  texture,
  varying,
  varyingProperty,
  vec2,
  vec3,
  vec4,
} from 'three/tsl';
import {
  TSL_WARM_WINDOW,
  createPlaceholderDataTex,
  tslApplyHaze,
  tslBuiltAt,
  tslCityLightShimmer,
  tslCityWindowRadiance,
  tslFbm,
  tslHash12,
  tslSeasonalSurface,
  tslShade,
  tslSkyColor,
  tslSunShadow,
  tslVnoise,
  type TslEnv,
  type TslNode,
} from './tsl-env.ts';

const VOXEL = 0.75;
const FOOTING = 6.0;
const ROOF_STEPS = 3;

function tslPick4(r: TslNode, a: TslNode, b: TslNode, c: TslNode, d: TslNode): TslNode {
  return select(r.lessThan(0.25), a, select(r.lessThan(0.5), b, select(r.lessThan(0.75), c, d)));
}

function tslWallColor(kind: TslNode, seed: TslNode, H: TslNode): TslNode {
  const cls = mod(kind, 4.0);
  const use = floor(kind.div(4.0).add(0.01));
  const r1 = fract(seed.mul(13.17)).toVar();
  const r2 = fract(seed.mul(71.31));
  const woodPal = tslPick4(
    r1,
    vec3(0.36, 0.33, 0.28),
    vec3(0.09, 0.065, 0.045),
    vec3(0.24, 0.21, 0.18),
    vec3(0.17, 0.16, 0.15),
  );
  const tallPal = tslPick4(
    r1,
    vec3(0.3, 0.31, 0.32),
    vec3(0.2, 0.22, 0.24),
    vec3(0.36, 0.34, 0.31),
    vec3(0.14, 0.16, 0.19),
  );
  const midPal = tslPick4(
    r1,
    vec3(0.4, 0.37, 0.33),
    vec3(0.3, 0.27, 0.23),
    vec3(0.44, 0.43, 0.41),
    vec3(0.23, 0.2, 0.18),
  );
  const wall = select(
    cls.lessThan(0.5),
    woodPal,
    select(use.greaterThan(3.5).and(use.lessThan(4.5)).or(H.greaterThan(31.0)), tallPal, midPal),
  );
  return wall.mul(float(0.85).add(r2.mul(0.3)));
}

export interface TslInstanceOptions {
  stepped?: boolean;
  blockOverview?: boolean;
  districtHouses?: {
    nearbyTexture: THREE.DataTexture;
    detailBoxUniform: TslNode;
  };
  regionalOverviewDetailBox?: TslNode;
}

/**
 * Shared vertex displacement for INSTANCE_VS (flat, pitched, stepped, blockOverview, and districtHouses uNearby).
 * Returns { worldPos, worldNormal, wallUv, infoVec4 }.
 */
function buildTslInstanceVertex(opts: TslInstanceOptions) {
  const aRole = attribute('aRole', 'float');
  const aLevel = attribute('aLevel', 'float');
  const iPos = attribute('iPos', 'vec3');
  const iSize = attribute('iSize', 'vec3');
  const iRot = attribute('iRot', 'float');
  const iMeta = attribute('iMeta', 'vec4');

  const p = positionLocal.toVar();
  const face = normalLocal.toVar();
  const c = cos(iRot).toVar();
  const s = sin(iRot).toVar();

  if (opts.blockOverview) {
    If(aRole.lessThan(0.5), () => {
      const eye = cameraPosition.xz.sub(iPos.xz);
      const axis = select(face.x.greaterThan(0.5), vec2(c, s), vec2(s.negate(), c));
      If(dot(eye, axis).lessThan(0.0), () => {
        p.x.assign(p.x.negate());
        p.z.assign(p.z.negate());
        face.x.assign(face.x.negate());
        face.z.assign(face.z.negate());
      });
    });
  }

  const w = iSize.x.toVar();
  const h = iSize.y.toVar();
  const d = iSize.z.toVar();
  const roof = iMeta.z.toVar();
  const rh = iMeta.w.toVar();
  const hip = step(1.5, roof).toVar();
  const eave = select(roof.greaterThan(0.5), h.sub(rh.mul(0.5)), h).toVar();
  const n = face.toVar();
  const y = float(0.0).toVar();
  const xz = p.xz.mul(vec2(w, d)).toVar();

  if (opts.stepped) {
    y.assign(select(p.y.lessThan(0.5), float(-FOOTING), eave.add(max(p.y.sub(1.0), 0.0).mul(rh))));
    If(aRole.greaterThan(0.5), () => {
      const lvShift = select(abs(p.x).lessThan(0.4), float(0.5 / ROOF_STEPS), float(0.0));
      const lv = aLevel.sub(lvShift).toVar();
      const halfLen = max(w.mul(0.5).sub(hip.mul(float(0.5).sub(lv)).mul(d)), min(w.mul(0.5), lv.mul(d)));
      xz.x.assign(sign(p.x).mul(halfLen));
      const oh = min(float(0.55), d.mul(0.07)).mul(step(0.49, aLevel));
      xz.x.addAssign(sign(p.x).mul(oh));
      xz.y.addAssign(sign(p.z).mul(step(0.49, abs(p.z))).mul(oh));
    });
  } else {
    y.assign(
      select(p.y.lessThan(0.5), float(-FOOTING), select(p.y.lessThan(1.5), eave, eave.add(rh))),
    );
    If(p.y.greaterThan(1.5), () => {
      xz.assign(vec2(sign(p.x).mul(max(w.mul(0.5).sub(hip.mul(d).mul(0.5)), 0.0)), 0.0));
    });
    const oh = min(float(0.55), d.mul(0.07)).toVar();
    If(aRole.greaterThan(0.5).and(aRole.lessThan(1.5)), () => {
      If(p.y.lessThan(1.5), () => {
        xz.addAssign(sign(p.xz).mul(oh));
        y.subAssign(oh.mul(rh).div(max(d.mul(0.5), 1.0)));
      }).Else(() => {
        xz.x.addAssign(sign(p.x).mul(oh).mul(float(1.0).sub(hip)));
      });
      n.assign(normalize(vec3(0.0, d.mul(0.5), sign(p.z).mul(rh))));
    });
    If(aRole.greaterThan(1.5).and(aRole.lessThan(2.5)).and(hip.greaterThan(0.5)), () => {
      If(p.y.lessThan(1.5), () => {
        xz.addAssign(sign(p.xz).mul(oh));
        y.subAssign(oh.mul(rh).div(max(d.mul(0.5), 1.0)));
      });
      n.assign(normalize(vec3(sign(p.x).mul(rh), d.mul(0.5), 0.0)));
    });
  }

  // mat2(c, s, -s, c) * xz in column-major GLSL: col0=(c, s), col1=(-s, c) => x' = c*x - s*y, y' = s*x + c*y
  const wx = c.mul(xz.x).sub(s.mul(xz.y));
  const wz = s.mul(xz.x).add(c.mul(xz.y));
  const wnx = c.mul(n.x).sub(s.mul(n.z));
  const wnz = s.mul(n.x).add(c.mul(n.z));

  const world = vec3(iPos.x.add(wx), iPos.y.add(y), iPos.z.add(wz)).toVar();

  if (opts.districtHouses) {
    const iSlot = attribute('iSlot', 'float');
    const nearbyNode = texture(opts.districtHouses.nearbyTexture);
    const detailU = opts.districtHouses.detailBoxUniform;
    const slotUv = vec2(mod(iSlot, 16.0), floor(iSlot.div(16.0))).add(0.5).div(16.0);
    // Explicit level 0 inside vertex shader
    const nearHit = nearbyNode.sample(slotUv).level(float(0.0)).r.greaterThan(0.5);
    const inDetail = iPos.x
      .greaterThanEqual(detailU.x)
      .and(iPos.z.greaterThanEqual(detailU.y))
      .and(iPos.x.lessThan(detailU.z))
      .and(iPos.z.lessThan(detailU.w));
    // Collapse hidden instances to a single off-frustum point (zero-area degenerate triangles)
    If(nearHit.or(inDetail), () => {
      world.assign(vec3(0.0, -1e6, 0.0));
    });
  }

  const worldNormal = normalize(vec3(wnx, n.y, wnz));
  const along = select(
    abs(face.x).greaterThan(0.5),
    p.z.mul(d).add(sign(face.x).mul(31.0)),
    p.x.mul(w).add(sign(face.z).mul(17.0)),
  );
  const wallUv = select(abs(normalLocal.y).greaterThan(0.5), xz, vec2(along, y));
  const role = opts.stepped
    ? select(aRole.greaterThan(1.5).and(aRole.lessThan(2.5)).and(hip.greaterThan(0.5)), float(1.0), aRole)
    : aRole;
  const infoVec4 = vec4(iMeta.x, iMeta.y, h, role);

  return { worldPos: world, worldNormal, wallUv, infoVec4 };
}

/**
 * 1:1 TSL port of BUILDING_FS (src/scripts/hero/buildings.ts):
 * Uses flat varying interpolation (@interpolate(flat, either) in WGSL / flat in GLSL) for vInfo
 * so per-building kind/seed/height/role never suffer perspective ULP drift across triangles.
 */
function buildTslBuildingFragment(
  tenv: TslEnv,
  vWorldIn: TslNode,
  vNormalIn: TslNode,
  vWallIn: TslNode,
  vInfoIn: TslNode,
  regionalDetailBox?: TslNode,
): TslNode {
  const vWorld = vec3(vWorldIn);
  const vWall = vec2(vWallIn);
  const vInfo = vec4(vInfoIn);
  const n = vec3(normalize(vec3(vNormalIn))).toVar();

  // Screen-space derivatives and sunShadow run FIRST in uniform control flow
  const sh = tslSunShadow(tenv, vWorld, n).toVar();
  const fwWall = vec2(fwidth(vWall)).toVar();
  const across = vec3(normalize(vec3(n.z.negate(), 0.0, n.x).add(vec3(1e-5, 1e-5, 1e-5)))).toVar();
  const dWall = vec2(dFdx(vWall.x), dFdy(vWall.x)).toVar();
  const dWorldX = vec3(dFdx(vWorld));
  const dWorldY = vec3(dFdy(vWorld));
  const alongDot = dot(dWorldX, across).mul(dWall.x).add(dot(dWorldY, across).mul(dWall.y));
  const alongSign = select(alongDot.lessThan(0.0), float(-1.0), float(1.0)).toVar();

  // Built-footprint AO uses explicit mip level (log2), safe anywhere
  const blockAo = smoothstep(0.15, 0.65, tslBuiltAt(tenv, vWorld.xz, 30.0)).toVar();

  if (regionalDetailBox) {
    If(
      vWorld.x
        .greaterThanEqual(regionalDetailBox.x)
        .and(vWorld.z.greaterThanEqual(regionalDetailBox.y))
        .and(vWorld.x.lessThan(regionalDetailBox.z))
        .and(vWorld.z.lessThan(regionalDetailBox.w)),
      () => {
        Discard();
      },
    );
  }

  If(vInfo.x.greaterThan(767.5).and(tenv.u.uCampusDetail.greaterThan(0.5)), () => {
    Discard();
  });

  const campus = step(255.5, vInfo.x).mul(tenv.u.uHighlight).toVar();
  const code = floor(vInfo.x.add(0.5)).toVar();
  const kind = mod(code, 256.0).toVar();
  const cls = mod(kind, 4.0).toVar();
  const use = floor(kind.div(4.0).add(0.01)).toVar();
  const seed = vInfo.y.toVar();
  const H = vInfo.z.toVar();
  const role = floor(vInfo.w.add(0.5)).toVar();
  const v = normalize(vWorld.sub(cameraPosition)).toVar();
  const r1 = fract(seed.mul(13.17)).toVar();
  const r2 = fract(seed.mul(71.31)).toVar();
  const wooden = cls.lessThan(0.5);
  const woodenMask = select(wooden, float(1.0), float(0.0)).toVar();
  const isRoof = role
    .greaterThan(2.5)
    .or(role.greaterThan(0.5).and(role.lessThan(1.5)))
    .or(role.greaterThan(0.5).and(n.y.greaterThan(0.2)));

  // Voxel finish (0.75 m micro-blocks fading smoothly when sub-pixel)
  const vq = vec2(vWall.div(VOXEL)).toVar();
  const vcell = vec2(floor(vq)).toVar();
  const ve = vec2(min(fract(vq), vec2(1.0).sub(fract(vq))));
  const vfw = vec2(fwWall.div(VOXEL)).toVar();
  const vox = float(1.0).sub(smoothstep(0.1, 0.34, max(vfw.x, vfw.y))).toVar();
  const vjit = tslHash12(vcell.add(vec2(seed.mul(57.3).add(n.x.mul(7.1)), n.y.mul(19.3).add(n.z.mul(3.7))))).sub(0.5);
  const vedge = smoothstep(float(0.0), float(0.08).add(max(vfw.x, vfw.y)), min(ve.x, ve.y));
  const voxShade = float(1.0).add(vox.mul(vjit.mul(0.18).sub(float(1.0).sub(vedge).mul(0.1)))).toVar();
  const wallAt = vec2(mix(vWall, vcell.add(0.5).mul(VOXEL), woodenMask.mul(vox))).toVar();

  const albedo = vec3(0.2).toVar();
  const emit = vec3(0.0).toVar();
  const specRefl = vec3(0.0).toVar();

  If(isRoof, () => {
    If(wooden.or(role.lessThan(2.5)), () => {
      // Kawara blue-grey roof tiles
      const tileCol = tslPick4(
        r1,
        vec3(0.055, 0.06, 0.068),
        vec3(0.075, 0.078, 0.085),
        vec3(0.045, 0.046, 0.05),
        vec3(0.09, 0.065, 0.05),
      ).toVar();
      const rows = float(1.0).sub(smoothstep(0.15, 0.4, max(fwWall.x.mul(0.6), fwWall.y.mul(3.0))));
      tileCol.mulAssign(float(0.9).add(mix(float(0.5), tslVnoise(vWall.mul(vec2(0.6, 3.0))), rows).mul(0.25)));
      albedo.assign(tileCol);
    }).Else(() => {
      // Flat concrete roofs with membrane seams & mechanical pads
      const flatCol = tslPick4(
        r1,
        vec3(0.12, 0.13, 0.145),
        vec3(0.175, 0.165, 0.148),
        vec3(0.095, 0.118, 0.135),
        vec3(0.22, 0.208, 0.185),
      ).toVar();
      const rFoot = max(fwWall.x, fwWall.y).toVar();
      const fineR = float(1.0).sub(smoothstep(0.2, 0.55, rFoot.mul(0.15)));
      const medR = float(1.0).sub(smoothstep(0.25, 0.85, rFoot.mul(0.055))).toVar();
      const roofCell = vWorld.xz.mul(0.085).add(vec2(seed.mul(19.3), seed.mul(37.1))).toVar();
      const equip = step(0.72, tslHash12(floor(roofCell)))
        .mul(smoothstep(0.15, 0.32, min(fract(roofCell.x), float(1.0).sub(fract(roofCell.x)))))
        .mul(smoothstep(0.15, 0.32, min(fract(roofCell.y), float(1.0).sub(fract(roofCell.y)))));
      const patchVar = mix(float(0.5), tslVnoise(vWorld.xz.mul(0.045).add(seed.mul(11.0))), medR);
      const fineVar = mix(float(0.5), tslVnoise(vWorld.xz.mul(0.16).add(seed)), fineR);
      flatCol.mulAssign(float(0.78).add(patchVar.mul(0.26)).add(fineVar.mul(0.18)));
      flatCol.assign(
        mix(flatCol, flatCol.mul(float(0.68).add(r2.mul(0.55))).add(vec3(0.03)), equip.mul(medR).mul(0.65)),
      );
      albedo.assign(flatCol);
    });
  }).Else(() => {
    const wall = tslWallColor(kind, seed, H).toVar();
    If(wooden.not(), () => {
      const archStyle = fract(seed.mul(23.71)).toVar();
      const archTint = select(
        archStyle.lessThan(0.22),
        vec3(0.9, 0.95, 1.04),
        select(
          archStyle.lessThan(0.46),
          vec3(1.06, 1.0, 0.91),
          select(
            archStyle.lessThan(0.66),
            vec3(1.04, 0.92, 0.83),
            select(archStyle.lessThan(0.84), vec3(0.84, 0.88, 0.92), vec3(1.02, 1.01, 0.98)),
          ),
        ),
      );
      wall.mulAssign(archTint);
    });

    const hNorm = clamp(vWall.y.div(max(H, 4.0)), 0.0, 1.0);
    const podiumH = min(float(5.2), max(float(2.2), H.mul(0.16)));
    wall.mulAssign(mix(float(0.64), float(1.0), smoothstep(float(0.0), podiumH, vWall.y)));
    wall.mulAssign(mix(float(0.86), float(1.08), hNorm));
    const crownH = clamp(H.mul(0.065), 1.2, 3.8).toVar();
    const inCrown = smoothstep(H.sub(crownH), H.sub(crownH.mul(0.35)), vWall.y).toVar();
    const corniceLine = smoothstep(H.sub(crownH).sub(1.4), H.sub(crownH).sub(0.2), vWall.y).mul(float(1.0).sub(inCrown));
    wall.mulAssign(float(1.0).sub(corniceLine.mul(0.28)));
    wall.assign(
      mix(wall, wall.mul(float(0.78).add(r2.mul(0.32))), inCrown.mul(mix(float(0.85), float(0.35), woodenMask))),
    );
    wall.mulAssign(float(1.0).sub(blockAo.mul(0.38).mul(float(1.0).sub(smoothstep(1.0, 11.0, vWall.y)))));

    // Directional anti-aliased floor/window grid
    const isOffice = use.greaterThan(3.5).and(use.lessThan(4.5));
    const isApt = use.greaterThan(1.5).and(use.lessThan(2.5));
    const floorH = select(wooden, float(2.9), select(isOffice.or(H.greaterThan(28.0)), float(3.6), float(3.15))).toVar();
    const cellW = select(wooden, float(2.4), select(isApt, float(3.4), float(2.85))).toVar();
    const g = vec2(wallAt.x.div(cellW), wallAt.y.sub(0.5).div(floorH)).toVar();
    const id = floor(g).toVar();
    const f = fract(g).toVar();
    const fw = fwWall.div(vec2(cellW, floorH)).toVar();
    const wx = smoothstep(float(0.16).sub(fw.x), float(0.16).add(fw.x), f.x)
      .mul(float(1.0).sub(smoothstep(float(0.84).sub(fw.x), float(0.84).add(fw.x), f.x)))
      .toVar();
    const wy = smoothstep(float(0.28).sub(fw.y), float(0.28).add(fw.y), f.y)
      .mul(float(1.0).sub(smoothstep(float(0.86).sub(fw.y), float(0.86).add(fw.y), f.y)))
      .toVar();
    const tinyX = smoothstep(0.16, 0.46, fw.x).toVar();
    const tinyY = smoothstep(0.16, 0.46, fw.y).toVar();
    const tiny = tinyX.mul(tinyY).toVar();
    const valid = mix(
      step(0.0, id.y).mul(step(id.y.add(1.0).mul(floorH), H.sub(crownH.mul(0.45)).add(0.5))),
      step(1.2, vWall.y).mul(float(1.0).sub(inCrown.mul(0.85))),
      tinyY,
    ).toVar();
    const pane = mix(wx, float(0.62), tinyX).mul(mix(wy, float(0.52), tinyY)).mul(valid).toVar();
    If(wooden, () => {
      pane.mulAssign(mix(step(0.45, tslHash12(id.add(seed.mul(7.0)))), float(0.55), max(tinyX, tinyY)));
    });

    // Concrete window recesses (parallax reveal, head shade, mullion)
    const deep = select(wooden, float(0.0), float(1.0).sub(smoothstep(0.05, 0.16, max(fw.x, fw.y)))).toVar();
    const reveal = float(0.0).toVar();
    const head = float(0.0).toVar();
    const mullion = float(0.0).toVar();
    If(deep.greaterThan(0.0), () => {
      const vn = max(dot(v.negate(), n), 0.15);
      const slide = vec2(dot(v, across).mul(alongSign), v.y).mul(0.3).div(vn).div(vec2(cellW, floorH));
      const q = g.sub(id).add(slide).toVar();
      const seen = step(0.16, q.x).mul(step(q.x, 0.84)).mul(step(0.28, q.y)).mul(step(q.y, 0.86)).toVar();
      const hole = wx.mul(wy).mul(valid);
      reveal.assign(hole.mul(float(1.0).sub(seen)).mul(deep));
      head.assign(smoothstep(0.66, 0.86, q.y).mul(seen).mul(deep));
      mullion.assign(float(1.0).sub(smoothstep(0.008, 0.02, abs(q.x.sub(0.5)))).mul(seen).mul(deep));
      pane.assign(mix(pane, pane.mul(seen), deep));
    });

    // Modern glass curtain walls
    const inferredModern = smoothstep(14.0, 36.0, H).mul(float(0.35).add(step(0.42, fract(seed.mul(19.37))).mul(0.65)));
    const useGlass = select(isOffice, float(0.86), select(isApt, float(0.52), float(0.0)));
    const modernGlass = select(
      wooden,
      float(0.0),
      clamp(max(useGlass.add(smoothstep(16.0, 42.0, H).mul(0.55)), inferredModern), 0.0, 1.0),
    ).toVar();
    const curtain = modernGlass.mul(smoothstep(0.18, 0.82, modernGlass)).toVar();
    If(curtain.greaterThan(0.01), () => {
      const cwX = mix(
        smoothstep(float(0.04).sub(fw.x), float(0.04).add(fw.x), f.x).mul(
          float(1.0).sub(smoothstep(float(0.96).sub(fw.x), float(0.96).add(fw.x), f.x)),
        ),
        float(0.82),
        tinyX,
      );
      const cwY = mix(
        smoothstep(float(0.15).sub(fw.y), float(0.15).add(fw.y), f.y).mul(
          float(1.0).sub(smoothstep(float(0.93).sub(fw.y), float(0.93).add(fw.y), f.y)),
        ),
        float(0.68),
        tinyY,
      );
      pane.assign(mix(pane, cwX.mul(cwY).mul(valid), curtain.mul(0.85)));
    });

    // Gaussian-prefiltered mid/far architectural spandrel bands
    If(wooden.not(), () => {
      const d2y = fw.y.mul(0.5);
      const d4y = fw.y.mul(0.25);
      const d3x = fw.x.mul(0.333);
      const ribbon2 = cos(vWall.y.sub(0.5).div(floorH.mul(2.0)).mul(6.283185)).mul(exp(d2y.mul(d2y).mul(-7.5)));
      const ribbon4 = cos(vWall.y.sub(0.5).div(floorH.mul(4.0)).mul(6.283185)).mul(exp(d4y.mul(d4y).mul(-7.5))).toVar();
      const colBay = cos(vWall.x.div(cellW.mul(3.0)).mul(6.283185)).mul(exp(d3x.mul(d3x).mul(-7.5))).toVar();
      const midMask = smoothstep(0.14, 0.44, max(fw.x, fw.y)).mul(valid).toVar();
      const macroPane = clamp(
        float(0.52)
          .add(ribbon2.mul(0.24))
          .add(ribbon4.mul(0.14))
          .sub(colBay.mul(0.13).mul(float(1.0).sub(curtain.mul(0.5)))),
        0.15,
        0.92,
      );
      pane.assign(mix(pane, macroPane.mul(valid), midMask.mul(0.62)));
      wall.mulAssign(float(1.0).add(midMask.mul(colBay.mul(0.08).add(ribbon4.mul(0.07)))));
    });

    const paneVar = mix(
      float(0.85).add(tslHash12(id.add(seed.mul(19.3))).mul(0.3)),
      float(0.92).add(tslHash12(floor(id.mul(vec2(0.25, 0.5))).add(seed.mul(13.7))).mul(0.16)),
      tiny,
    ).toVar();
    const towerGlass = tslPick4(
      fract(seed.mul(37.9)),
      vec3(0.018, 0.036, 0.056),
      vec3(0.024, 0.034, 0.042),
      vec3(0.036, 0.032, 0.028),
      vec3(0.016, 0.044, 0.052),
    );
    const glassTint = mix(vec3(0.022, 0.028, 0.036), towerGlass, modernGlass);
    const glass = glassTint.mul(paneVar).toVar();
    glass.mulAssign(float(1.0).sub(head.mul(0.52).mul(float(1.0).sub(curtain.mul(0.65)))));
    glass.assign(mix(glass, wall.mul(0.52), mullion.mul(float(1.0).sub(curtain.mul(0.55)))));
    const paneCoverage = pane
      .mul(mix(float(0.68).sub(tiny.mul(0.16)), float(0.88).sub(tiny.mul(0.1)), modernGlass))
      .toVar();
    const wallAlb = mix(wall, glass, paneCoverage).toVar();
    wallAlb.assign(
      mix(wallAlb, wall.mul(float(0.42).add(max(n.y, 0.0).mul(0.2))), reveal.mul(float(1.0).sub(curtain.mul(0.7)))),
    );
    albedo.assign(wallAlb);

    // Fresnel sky, cloud, and solar/lunar specular glass reflections
    If(paneCoverage.greaterThan(0.001), () => {
      const ndotv = clamp(dot(v.negate(), n), 0.0, 1.0);
      const fresnel = pow(float(1.0).sub(ndotv), 3.4);
      const reflRaw = vec3(reflect(v, n));
      const rNorm = vec3(normalize(vec3(reflRaw.x, clamp(reflRaw.y.add(0.06), -0.1, 1.0), reflRaw.z))).toVar();
      const skyRefl = tslSkyColor(tenv, rNorm).toVar();
      If(rNorm.y.greaterThan(0.04), () => {
        const cUv = vWorld.xz
          .mul(0.000045)
          .add(rNorm.xz.div(max(rNorm.y.add(0.22), 0.24)).mul(0.65))
          .add(vec2(tenv.u.uTime.mul(0.0014), 0.0));
        const cBand = smoothstep(0.46, 0.78, tslFbm(cUv.mul(2.1))).mul(smoothstep(0.04, 0.32, rNorm.y));
        skyRefl.assign(
          mix(
            skyRefl,
            mix(tenv.u.uCloudLight.mul(0.88).add(tenv.u.uHorizon.mul(0.24)), tenv.u.uHorizon.mul(0.45), tenv.u.uCity),
            cBand.mul(0.38),
          ),
        );
      }).Else(() => {
        skyRefl.assign(
          mix(skyRefl, tenv.u.uHorizon.mul(0.42).add(vec3(0.03, 0.035, 0.04)), smoothstep(0.04, -0.08, rNorm.y).mul(0.65)),
        );
      });
      const skyscraperBoost = float(1.0).add(smoothstep(46.0, 110.0, H).mul(modernGlass).mul(0.38));
      const reflAmt = mix(float(0.06).add(fresnel.mul(0.24)), float(0.18).add(fresnel.mul(0.64)), modernGlass)
        .mul(paneCoverage)
        .mul(float(1.0).sub(mullion.mul(0.7)))
        .mul(skyscraperBoost);
      const sunGlint = pow(max(dot(rNorm, tenv.u.uSunDir), 0.0), mix(float(90.0), float(42.0), modernGlass))
        .mul(float(0.16).add(modernGlass.mul(0.58)))
        .mul(skyscraperBoost);
      const moonGlint = pow(max(dot(rNorm, tenv.u.uMoonDir), 0.0), 60.0).mul(float(1.1).add(modernGlass.mul(1.8)));
      specRefl.assign(
        skyRefl
          .mul(reflAmt)
          .mul(paneVar)
          .mul(mix(float(1.0), float(0.86), tiny))
          .add(
            tenv.u.uSunLight
              .mul(sunGlint)
              .add(tenv.u.uMoonLight.mul(moonGlint))
              .mul(paneCoverage)
              .mul(float(1.0).sub(mullion.mul(0.7)))
              .mul(sh),
          ),
      );
    });

    // Multi-scale nocturnal lit-window LOD
    If(tenv.u.uCity.greaterThan(0.001), () => {
      const awake = step(0.16, fract(seed.mul(5.31)));
      const urbanTall = smoothstep(14.0, 38.0, H);
      const effLit = max(tenv.u.uLit, 0.22);
      const baseRate = select(wooden, float(0.48), float(0.56).add(urbanTall.mul(0.22)));
      const useMult = select(isOffice, float(1.18), float(1.0));
      const cells = max(fw.x, fw.y).toVar();
      const rate = effLit
        .mul(baseRate)
        .mul(useMult)
        .mul(awake)
        .mul(mix(float(1.0), float(0.36), smoothstep(0.2, 1.4, cells)))
        .toVar();
      const lod = clamp(log2(max(cells.mul(2.8), 1.0)), 0.0, 3.0).toVar();
      const k0x = exp2(floor(lod)).toVar();
      const k1x = min(k0x.mul(2.0), 8.0).toVar();
      const k0 = vec2(k0x, max(float(1.0), min(float(2.0), k0x.mul(0.5))));
      const k1 = vec2(k1x, max(float(1.0), min(float(2.0), k1x.mul(0.5))));
      const lit0 = step(
        tslHash12(floor(id.div(k0)).mul(vec2(1.7, 3.1)).add(seed.mul(31.0)).add(k0x.sub(1.0).mul(0.37))),
        rate,
      );
      const lit1 = step(
        tslHash12(floor(id.div(k1)).mul(vec2(1.7, 3.1)).add(seed.mul(31.0)).add(k1x.sub(1.0).mul(0.37))),
        rate,
      );
      const lit = mix(mix(lit0, lit1, fract(lod)), rate.mul(0.52), smoothstep(3.0, 6.5, cells));
      const coolBase = select(isOffice.or(urbanTall.greaterThan(0.45)), float(0.68), float(0.18));
      const coolMix = coolBase.mul(mix(step(0.38, tslHash12(id.add(seed))), float(0.58), tiny));
      const litPane = mix(pane, max(pane, valid.mul(0.64)), smoothstep(0.18, 0.55, cells));
      const farBoost = float(1.0).add(
        smoothstep(0.25, 1.2, cells).mul(0.16).mul(mix(float(0.75), float(0.2), woodenMask)),
      );
      emit.addAssign(
        tslCityWindowRadiance(tenv, coolMix, woodenMask)
          .mul(lit)
          .mul(litPane)
          .mul(float(1.0).sub(mullion))
          .mul(farBoost)
          .mul(0.58),
      );

      const groundFloor = float(1.0).sub(
        smoothstep(floorH.mul(1.1).sub(fwWall.y), floorH.mul(1.1).add(fwWall.y), vWall.y.sub(0.4)),
      );
      const isShopOrHotel = use
        .greaterThan(2.5)
        .and(use.lessThan(3.5))
        .or(use.greaterThan(4.5).and(use.lessThan(5.5)));
      const commercialFront = isShopOrHotel.or(wooden.not().and(H.greaterThanEqual(7.0)).and(fract(seed.mul(11.37)).greaterThan(0.42)));
      If(commercialFront, () => {
        const shopFade = mix(float(0.42), float(0.09), smoothstep(0.2, 1.6, cells));
        emit.addAssign(
          TSL_WARM_WINDOW.mul(groundFloor)
            .mul(mix(smoothstep(0.1, 0.5, f.y), float(0.75), tinyY))
            .mul(step(0.0, vWall.y))
            .mul(shopFade)
            .mul(tenv.u.uCity),
        );
      });

      If(wooden.not().and(H.greaterThanEqual(52.0)).and(fract(seed.mul(17.31)).greaterThan(0.56)), () => {
        const crownAccent = smoothstep(H.sub(2.6), H.sub(0.5), vWall.y);
        const crownCol = select(fract(seed.mul(41.7)).greaterThan(0.45), vec3(0.86, 0.92, 1.0), vec3(1.0, 0.82, 0.56));
        emit.addAssign(crownCol.mul(crownAccent).mul(0.18).mul(tenv.u.uCity));
      });
      emit.mulAssign(tslCityLightShimmer(tenv, vWorld));
    });
  });

  albedo.mulAssign(voxShade);

  If(campus.greaterThan(0.0), () => {
    albedo.assign(mix(albedo, vec3(0.62, 0.66, 0.66), campus.mul(0.55)));
    const roofMask = select(isRoof, float(0.0), float(1.0));
    const roofline = smoothstep(H.sub(1.2), H.sub(0.2), vWall.y).mul(roofMask);
    const teal = vec3(0.39, 0.86, 0.9);
    emit.addAssign(teal.mul(roofline).mul(campus).mul(float(1.2).add(tenv.u.uCity.mul(2.0))));
    emit.addAssign(
      teal
        .mul(0.25)
        .mul(campus)
        .mul(select(isRoof, float(0.4), float(1.0)))
        .mul(float(0.4).add(tenv.u.uCity)),
    );
  });

  const col = tslShade(tenv, tslSeasonalSurface(tenv, albedo, n, vWorld), n, vWorld, sh).add(specRefl);
  return tslApplyHaze(tenv, col, emit, vWorld);
}

export function createTslInstanceBuildingMaterial(tenv: TslEnv, opts: TslInstanceOptions = {}) {
  const vWorld: TslNode = varyingProperty('vec3', 'vBldWorld');
  const vNormal: TslNode = varyingProperty('vec3', 'vBldNormal');
  const vWall: TslNode = varyingProperty('vec2', 'vBldWall');

  const aRole = attribute('aRole', 'float');
  const iSize = attribute('iSize', 'vec3');
  const iMeta = attribute('iMeta', 'vec4');
  const hip = step(1.5, iMeta.z);
  // Pure arithmetic expression (no select/CondNode) so GLSLNodeBuilder never calls addToStack outside Fn()
  const hipEnd = step(1.5, aRole).mul(float(1.0).sub(step(2.5, aRole))).mul(hip);
  const roleExpr = opts.stepped ? mix(aRole, float(1.0), hipEnd) : aRole;
  const vInfo: TslNode = varying(vec4(iMeta.x, iMeta.y, iSize.y, roleExpr), 'vBldInfo').setInterpolation(
    'flat',
    'either',
  );

  const mat = new MeshBasicNodeMaterial();
  mat.positionNode = Fn(() => {
    const { worldPos, worldNormal, wallUv } = buildTslInstanceVertex(opts);
    vWorld.assign(worldPos);
    vNormal.assign(worldNormal);
    vWall.assign(wallUv);
    return worldPos;
  })();
  mat.colorNode = Fn(() =>
    buildTslBuildingFragment(tenv, vWorld, vNormal, vWall, vInfo, opts.regionalOverviewDetailBox),
  )();
  return mat;
}

export function createTslInstanceDepthMaterial(opts: TslInstanceOptions = {}) {
  const mat = new MeshBasicNodeMaterial();
  mat.positionNode = Fn(() => buildTslInstanceVertex(opts).worldPos)();
  mat.colorNode = vec3(1.0);
  mat.toneMapped = false;
  return mat;
}

export function createTslPolyBuildingMaterial(
  tenv: TslEnv,
  regionalDetailBox?: TslNode,
) {
  const aWall = attribute('aWall', 'vec2');
  const aInfo = attribute('aInfo', 'vec4');
  const vWorld = varying(positionLocal, 'vPolyWorld');
  const vNormal = varying(normalLocal, 'vPolyNormal');
  const vWall = varying(aWall, 'vPolyWall');
  const vInfo: TslNode = varying(aInfo, 'vPolyInfo').setInterpolation('flat', 'either');

  const mat = new MeshBasicNodeMaterial();
  mat.colorNode = Fn(() => buildTslBuildingFragment(tenv, vWorld, vNormal, vWall, vInfo, regionalDetailBox))();
  return mat;
}

/**
 * Create a TSL district-houses material matching residentHouseBatch (uNearby 16x16 DataTexture + uDetail box).
 */
export function createTslDistrictHouseMaterial(
  tenv: TslEnv,
  nearby: THREE.DataTexture | null,
  detailBoxUniform: TslNode,
) {
  const tex = nearby ?? createPlaceholderDataTex([0, 0, 0, 255]);
  return createTslInstanceBuildingMaterial(tenv, {
    blockOverview: true,
    districtHouses: {
      nearbyTexture: tex,
      detailBoxUniform,
    },
  });
}
