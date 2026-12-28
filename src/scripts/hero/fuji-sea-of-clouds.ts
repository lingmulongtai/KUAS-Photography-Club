import * as THREE from 'three';
import type { Env } from './env.ts';
import { toLocal } from './geo.ts';
import type { RenderOriginState } from './render-origin.ts';

const SUMMIT = toLocal(35.360626, 138.727363);
type Origin = Pick<RenderOriginState, 'ox' | 'oz' | 'sx' | 'sy'>;

const cloudNoise = /* glsl */ `
  float hashCloud(vec2 p) {
    vec3 q = fract(p.xyx * vec3(.1031, .1030, .0973));
    q += dot(q, q.yzx + 33.33);
    return fract((q.x + q.y) * q.z);
  }
  float cloudNoise(vec2 p) {
    vec2 i = floor(p), f = fract(p);
    f = f * f * (3. - 2. * f);
    return mix(mix(hashCloud(i), hashCloud(i + vec2(1., 0.)), f.x),
               mix(hashCloud(i + vec2(0., 1.)), hashCloud(i + 1.), f.x), f.y);
  }
  float billows(vec2 p) {
    vec2 q = mat2(1.72, 1.28, -1.28, 1.72) * p;
    return .56 * cloudNoise(p) + .29 * cloudNoise(q + 9.) + .15 * cloudNoise(q * 2.25);
  }
`;

const vertexShader = /* glsl */ `
  ${cloudNoise}
  uniform float uTime, uLayer;
  varying vec2 vOffset;
  varying vec3 vPuff;
  void main() {
    vOffset = position.xz;
    // Use summit-relative coordinates throughout so rebasing cannot slide the cloud field.
    vec2 p = (vOffset - vec2(6., 2.) * uTime) / 3100. + uLayer * 17.;
    float h = billows(p);
    vPuff = vec3(p, h);
    vec3 pos = vec3(position.x, 1320. + uLayer * 88. + h * 245., position.z);
    gl_Position = projectionMatrix * modelViewMatrix * vec4(pos, 1.);
  }
`;

const fragmentShader = /* glsl */ `
  ${cloudNoise}
  uniform float uLayer, uIntensity;
  uniform vec3 uSunDir, uSunLight, uSkyTop, uHorizon;
  varying vec2 vOffset;
  varying vec3 vPuff;
  void main() {
    float radius = length(vOffset);
    float edge = smoothstep(3100., 6200., radius) * (1. - smoothstep(30500., 42000., radius));
    float detail = billows(vPuff.xy * 6.2);
    float puff = billows(vPuff.xy * 15.0 + vec2(4.2, -7.1));
    float fine = cloudNoise(vPuff.xy * 32.0 - vec2(1.8, 5.4));
    // Sculpted billowing cauliflower domes over recessed troughs (breaks flat wavy mist into puffy cloud tops)
    float ridgePuff = 1. - abs(2. * puff - 1.);
    float heightField = vPuff.z * .34 + detail * .32 + mix(puff, ridgePuff, .42) * .24 + fine * .10;
    float crest = smoothstep(.28, .74, heightField);
    float ridge = smoothstep(.54, .84, heightField);
    float hollow = (1. - smoothstep(.18, .56, heightField));
    vec2 sun = uSunDir.xz / max(.1, length(uSunDir.xz));
    float slopeLit = max(0., detail - billows(vPuff.xy * 6.2 - sun * .34));
    float rim = max(0., puff - cloudNoise(vPuff.xy * 15.0 - sun * .48));
    float day = smoothstep(-.13, .08, uSunDir.y);
    // Catch early pre-dawn alpenglow & golden sunrise/sunset warmth across billowing cloud tops
    float dawn = smoothstep(-.125, .005, uSunDir.y) * (1. - smoothstep(.10, .30, uSunDir.y));
    vec3 shade = mix(vec3(.024, .036, .095), vec3(.30, .44, .66), day) + uSkyTop * .10;
    vec3 light = mix(vec3(.18, .20, .32), vec3(1.0, .98, .95), day) + uSunLight * .14;
    shade = mix(shade, vec3(.36, .24, .34), dawn);
    light = mix(light, vec3(1.0, .84, .58), dawn);
    vec3 color = mix(shade, light, crest);
    color = mix(color, shade * .72, hollow * (.26 + .18 * day));
    color = mix(color, vec3(1.0, .95, .84), ridge * (.28 * day + .48 * dawn));
    // Warm sunlit slope highlight + crisp backlit silver-gold cloud crest rim
    color += (slopeLit * 1.38 + rim * .88) * light * (.62 + 1.18 * dawn);
    color = mix(color, uHorizon, .06 + .20 * (1. - edge));
    float alpha = mix(.90, smoothstep(.18, .62, heightField), uLayer);
    gl_FragColor = vec4(color, clamp(edge * alpha * uIntensity, 0., .99));
  }
`;

/** Two independently contoured, back-to-front cloud sheets below the upper cone. */
export function createFujiSeaOfClouds(env: Env) {
  const group = new THREE.Group();
  group.name = 'fuji-sea-of-clouds';
  group.visible = false;
  const geometry = new THREE.RingGeometry(3100, 42000, 160, 64).rotateX(-Math.PI / 2);
  const intensity = { value: 0 };
  let forced: number | null = null;
  let disposed = false;
  const layers = [0, 1].map(layer => {
    const material = new THREE.ShaderMaterial({
      uniforms: {
        uSunDir: env.uSunDir, uSunLight: env.uSunLight, uSkyTop: env.uZenith,
        uHorizon: env.uHorizon, uTime: env.uTime, uLayer: { value: layer }, uIntensity: intensity,
      },
      vertexShader, fragmentShader, transparent: true, depthWrite: false,
    });
    const mesh = new THREE.Mesh(geometry, material);
    mesh.renderOrder = layer;
    mesh.frustumCulled = false;
    group.add(mesh);
    return mesh;
  });

  function update(camWx: number, camWz: number, camY: number, origin: Origin): void {
    if (disposed) return;
    const distance = Math.hypot(camWx - SUMMIT.x, camWz - SUMMIT.z);
    const visibility = THREE.MathUtils.smoothstep(camY, 1420, 1660)
      * (1 - THREE.MathUtils.smoothstep(distance, 54000, 70000));
    const sun = env.uSunDir.value.y;
    const golden = THREE.MathUtils.smoothstep(sun, -0.1, -0.01) * (1 - THREE.MathUtils.smoothstep(sun, 0.08, 0.28));
    intensity.value = visibility * (forced ?? (0.53 + 0.45 * golden));
    group.visible = intensity.value > 0.001;
    if (group.visible) {
      group.position.set((SUMMIT.x - origin.ox) * origin.sx, 0, (SUMMIT.z - origin.oz) * origin.sy);
    }
  }

  return {
    group, update,
    setForcedIntensity(v: number | null): void {
      forced = v !== null && Number.isFinite(v) ? THREE.MathUtils.clamp(v, 0, 1.5) : null;
    },
    getWarmupGroup(): THREE.Group {
      // The warmup pipeline disposes its geometry. Never lend it the live ring.
      return new THREE.Group().add(new THREE.Mesh(new THREE.PlaneGeometry(1, 1), layers[0].material));
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      group.visible = false;
      group.clear();
      geometry.dispose();
      for (const mesh of layers) mesh.material.dispose();
    },
  };
}
