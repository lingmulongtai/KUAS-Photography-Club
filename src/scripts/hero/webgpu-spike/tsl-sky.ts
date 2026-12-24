import * as THREE from 'three';
import { MeshBasicNodeMaterial, PointsNodeMaterial } from 'three/webgpu';
import {
  Discard,
  Fn,
  If,
  atan,
  cameraPosition,
  clamp,
  cos,
  dot,
  exp,
  float,
  instancedBufferAttribute,
  length,
  max,
  mix,
  modelWorldMatrix,
  normalize,
  positionLocal,
  pow,
  sin,
  smoothstep,
  sqrt,
  uniform,
  uv,
  varying,
  vec2,
  vec3,
  vec4,
} from 'three/tsl';
import { RADIUS } from '../sky.ts';
import { KYOTO, rng, tslFbm, tslSkyBackground, type StarCatalogBuffers, type TslEnv, type TslNode } from './tsl-env.ts';

/**
 * TSL port of buildSkyDome (src/scripts/hero/sky.ts):
 * Analytic sky dome, sun disc, and 3D sun-lit moon with procedural fbm maria & earthshine.
 */
export function buildTslSkyDome(tenv: TslEnv) {
  const uMoonVis = uniform(0);
  const uMoonIllum = uniform(0);
  const uMoonTint = uniform(new THREE.Vector3(1, 0.98, 0.95));

  const vDir = varying(positionLocal, 'vSkyDir');

  const material = new MeshBasicNodeMaterial();
  material.colorNode = Fn(() => {
    const dir = normalize(vDir).toVar();
    const c = tslSkyBackground(tenv, dir).toVar();

    // Sun disc
    const cosA = dot(dir, tenv.u.uSunDir);
    const sunR = 0.0072;
    c.addAssign(tenv.u.uSunLight.mul(smoothstep(Math.cos(sunR * 1.25), Math.cos(sunR), cosA)).mul(4.5));

    // Moon sphere lit in 3D by sun direction
    const m = normalize(tenv.u.uMoonDir).toVar();
    const mr = 0.0115;
    const along = dot(dir, m).toVar();
    const tp = dir.sub(m.mul(along)).toVar();
    const dd = length(tp).toVar();

    If(along.greaterThan(0.0).and(dd.lessThan(mr * 1.05)), () => {
      const z = sqrt(max(float(mr * mr).sub(dd.mul(dd)), 0.0)).div(mr);
      const nrm = normalize(tp.div(mr).sub(m.mul(z))).toVar();
      const lit = smoothstep(-0.04, 0.12, dot(nrm, tenv.u.uSunDir));
      const maria = tslFbm(nrm.xy.mul(2.6).add(nrm.z.mul(1.7)).add(3.0));
      const alb = vec3(0.92, 0.9, 0.85)
        .mul(float(0.62).add(smoothstep(0.38, 0.68, maria).mul(0.45)))
        .mul(uMoonTint);
      const edge = float(1.0).sub(smoothstep(mr * 0.97, mr * 1.03, dd));
      const earthshine = float(0.012)
        .mul(float(1.0).sub(uMoonIllum))
        .mul(smoothstep(0.3, 0.9, uMoonVis));
      c.addAssign(alb.mul(lit.mul(1.5).add(earthshine)).mul(uMoonVis).mul(edge));
    });

    c.addAssign(
      vec3(0.45, 0.5, 0.6)
        .mul(uMoonTint)
        .mul(pow(max(along, 0.0), 1800.0))
        .mul(0.09)
        .mul(uMoonIllum)
        .mul(uMoonVis),
    );
    return c;
  })();
  material.side = THREE.BackSide;
  material.depthWrite = false;

  const mesh = new THREE.Mesh(new THREE.SphereGeometry(RADIUS, 64, 32), material);
  mesh.renderOrder = -2;
  mesh.frustumCulled = false;

  return {
    mesh,
    uniforms: {
      uMoonVis,
      uMoonIllum,
      uMoonTint,
    },
  };
}

function equatorial(raDeg: number, decDeg: number) {
  const ra = (raDeg * Math.PI) / 180;
  const dec = (decDeg * Math.PI) / 180;
  return new THREE.Vector3(Math.cos(dec) * Math.cos(ra), Math.cos(dec) * Math.sin(ra), Math.sin(dec));
}

/**
 * TSL port of buildCelestial (src/scripts/hero/sky.ts):
 * Demonstrates the WebGPU 1px point-primitive limitation workaround:
 * THREE.Points + gl_PointSize is replaced by an instanced THREE.Sprite + PointsNodeMaterial.
 */
export function buildTslCelestial(tenv: TslEnv, quality: number) {
  const group = new THREE.Group();
  const r = rng(1969);
  const bright = Math.round(2600 * quality + 600);
  const initialCount = bright + Math.round(3200 * quality + 400);
  const pos = new Float32Array(initialCount * 3);
  const col = new Float32Array(initialCount * 3);
  const mag = new Float32Array(initialCount);
  const faint = new Float32Array(initialCount);
  const R = RADIUS * 0.9;

  for (let i = 0; i < initialCount; i++) {
    const u = r() * 2 - 1;
    const th = r() * Math.PI * 2;
    const s = Math.sqrt(1 - u * u);
    pos.set([s * Math.cos(th) * R, s * Math.sin(th) * R, u * R], i * 3);
    const warm = r();
    col.set(warm < 0.2 ? [0.75, 0.85, 1] : warm > 0.85 ? [1, 0.78, 0.55] : [1, 0.96, 0.9], i * 3);
    mag[i] = Math.pow(r(), 7);
    faint[i] = i < bright ? 0 : 1;
  }

  const uDpr = uniform(1);
  const uStarBoost = uniform(0);

  function buildStarSprite(positions: Float32Array, colors: Float32Array, magnitudes: Float32Array, faintFlags: Float32Array) {
    const n = magnitudes.length;
    const posAttr = new THREE.InstancedBufferAttribute(positions, 3);
    const colAttr = new THREE.InstancedBufferAttribute(colors, 3);
    const magAttr = new THREE.InstancedBufferAttribute(magnitudes, 1);
    const faintAttr = new THREE.InstancedBufferAttribute(faintFlags, 1);

    const aPos: TslNode = instancedBufferAttribute(posAttr);
    const aColor: TslNode = instancedBufferAttribute(colAttr);
    const aMag: TslNode = instancedBufferAttribute(magAttr);
    const aFaint: TslNode = instancedBufferAttribute(faintAttr);

    const wp = modelWorldMatrix.mul(vec4(aPos, 1.0)).xyz;
    const dir = normalize(wp.sub(cameraPosition));
    const horizon = smoothstep(0.015, 0.18, dir.y);
    const lowAir = float(1.0).sub(smoothstep(0.02, 0.35, dir.y));
    const phase = aPos.x.mul(0.37).add(aPos.y.mul(0.19)).add(aPos.z.mul(0.29));
    const twRate = mix(float(1.8), float(6.2), lowAir);
    const tw = mix(
      float(0.84).add(sin(tenv.u.uTime.mul(1.9).add(phase)).mul(0.16)),
      float(0.62).add(
        sin(tenv.u.uTime.mul(twRate).add(phase))
          .mul(cos(tenv.u.uTime.mul(twRate.mul(0.71)).sub(phase.mul(0.6))))
          .mul(0.38),
      ),
      lowAir,
    );

    const visible0 = smoothstep(0.0, 0.38, tenv.u.uStars.add(uStarBoost.mul(0.38)).sub(float(1.0).sub(aMag).mul(0.45)));
    const visible = visible0.mul(
      mix(
        float(1.0),
        smoothstep(0.55, 1.15, tenv.u.uStars.add(uStarBoost.mul(0.62))).mul(mix(float(0.48), float(1.18), uStarBoost)),
        aFaint,
      ),
    );
    const scintSin = sin(tenv.u.uTime.mul(7.1).add(phase)).mul(0.18);
    const scint = mix(
      vec3(1.0),
      vec3(float(1.0).add(scintSin), 1.0, float(1.0).sub(scintSin)),
      lowAir.mul(smoothstep(0.45, 0.85, aMag)),
    );

    const vA: TslNode = varying(
      float(0.18)
        .add(pow(aMag, 1.4).mul(3.1))
        .mul(tw)
        .mul(horizon)
        .mul(tenv.u.uStars)
        .mul(float(1.0).add(uStarBoost.mul(0.35)))
        .mul(visible),
      'vStarA',
    );
    const vHalo: TslNode = varying(smoothstep(0.48, 0.92, aMag).mul(float(1.0).sub(aFaint)), 'vStarHalo');
    const vColor: TslNode = varying(aColor.mul(scint), 'vStarCol');

    const pointPx = clamp(
      float(1.15)
        .add(pow(aMag, 1.5).mul(3.0).mul(float(1.0).sub(aFaint.mul(0.55))))
        .add(uStarBoost.mul(0.35).mul(aMag))
        .mul(uDpr),
      1.0,
      9.0,
    );

    const starMat = new PointsNodeMaterial();
    starMat.positionNode = aPos;
    starMat.sizeNode = pointPx;
    starMat.sizeAttenuation = false;
    starMat.transparent = true;
    starMat.depthWrite = false;
    starMat.blending = THREE.AdditiveBlending;

    starMat.colorNode = Fn(() => {
      const rCoord = length(uv().sub(0.5)).mul(2.0).toVar();
      const core = exp(rCoord.mul(rCoord).mul(-7.2));
      const halo = exp(rCoord.mul(rCoord).mul(-2.1)).mul(0.22).mul(vHalo);
      const a = core.add(halo).mul(vA).toVar();
      If(a.lessThan(0.002), () => {
        Discard();
      });
      return vColor.mul(a);
    })();

    const sprite = new THREE.Sprite(starMat);
    sprite.count = n;
    sprite.frustumCulled = false;
    sprite.renderOrder = -1;
    return sprite;
  }

  let starsSprite = buildStarSprite(pos, col, mag, faint);

  // Milky Way dome
  const uNgp = uniform(equatorial(192.86, 27.13));
  const uGc = uniform(equatorial(266.4, -28.94));
  const vLocal = varying(normalize(positionLocal), 'vMwLocal');
  const vWorldDir = varying(normalize(modelWorldMatrix.mul(vec4(positionLocal, 1.0)).xyz.sub(cameraPosition)), 'vMwDir');

  const mwMat = new MeshBasicNodeMaterial();
  mwMat.colorNode = Fn(() => {
    const b = dot(vLocal, uNgp).toVar();
    const band = exp(b.mul(b).div(-0.018));
    const off = max(float(1.0).sub(dot(vLocal, uGc)), 0.0);
    const coreMw = exp(off.mul(off).mul(-1.6));
    const q = vec2(atan(vLocal.y, vLocal.x).mul(3.0), vLocal.z.mul(6.0)).toVar();
    const dust = smoothstep(0.35, 0.75, tslFbm(q.mul(2.2)));
    const lane = float(1.0).sub(
      exp(b.mul(b).div(-0.0012))
        .mul(0.7)
        .mul(smoothstep(0.45, 0.7, tslFbm(q.mul(4.0).add(7.0)))),
    );
    const strength = tenv.u.uStars.mul(tenv.u.uStars.mul(0.045).add(uStarBoost.mul(0.06)));
    const mwAlpha = band
      .mul(float(0.35).add(dust.mul(0.65)))
      .mul(lane)
      .mul(float(0.5).add(coreMw))
      .mul(strength)
      .mul(smoothstep(0.04, 0.28, vWorldDir.y));
    return vec3(0.62, 0.66, 0.8).mul(mwAlpha);
  })();
  mwMat.side = THREE.BackSide;
  mwMat.transparent = true;
  mwMat.depthWrite = false;
  mwMat.blending = THREE.AdditiveBlending;

  const milky = new THREE.Mesh(new THREE.SphereGeometry(RADIUS * 0.92, 48, 32), mwMat);
  milky.frustumCulled = false;
  milky.renderOrder = -1;
  group.add(milky, starsSprite);

  const phi = (KYOTO.lat * Math.PI) / 180;
  const basis = new THREE.Matrix4().makeBasis(
    new THREE.Vector3(0, Math.cos(phi), Math.sin(phi)),
    new THREE.Vector3(1, 0, 0),
    new THREE.Vector3(0, Math.sin(phi), -Math.cos(phi)),
  );
  const spin = new THREE.Matrix4();
  const mat = new THREE.Matrix4();

  const setSidereal = (lst: number) => {
    spin.makeRotationZ(-lst);
    mat.multiplyMatrices(basis, spin);
    group.quaternion.setFromRotationMatrix(mat);
  };

  const setCatalog = (cat: StarCatalogBuffers) => {
    group.remove(starsSprite);
    starsSprite.material.dispose();
    starsSprite.geometry.dispose();
    starsSprite = buildStarSprite(cat.positions, cat.colors, cat.magnitudes, cat.faint);
    group.add(starsSprite);
  };

  const setBoost = (boost: number) => {
    uStarBoost.value = THREE.MathUtils.clamp(boost, 0, 1);
  };

  return { group, setSidereal, setCatalog, setBoost, starUniforms: { uDpr } };
}
