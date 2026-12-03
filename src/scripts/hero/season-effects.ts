import * as THREE from 'three';
import { ENV_GLSL, type Env } from './env.ts';
import { rng } from './util.ts';

/**
 * Seasonal snow anchored in world space using a two-tier toroidal wrap around the camera,
 * so camera flights, orbits and free exploration pass realistically through suspended flakes
 * rather than dragging snow like a screen overlay.
 */
export function buildSnow(env: Env, quality: number) {
  const random = rng(1842);
  const count = quality > 0.75 ? 3200 : 1400;
  const positions: number[] = [];
  for (let i = 0; i < count; i++) positions.push(random(), random(), random());
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  const uniforms = { ...env, uSnowScale: { value: 600 } };
  const material = new THREE.ShaderMaterial({
    uniforms,
    transparent: true,
    depthWrite: false,
    vertexShader: /* glsl */ `
      uniform float uTime;
      uniform float uSnow;
      uniform float uSnowScale;
      varying vec3 vWorld;
      varying float vFade;
      void main(){
        float h1 = fract(position.x * 91.7 + position.z * 37.3);
        float h2 = fract(position.y * 53.1 + position.x * 19.9);
        vFade = step(h1, uSnow);
        bool nearTier = fract(position.y * 17.3 + position.z * 43.9) < .36;
        vec3 box = nearTier ? vec3(220., 160., 220.) : vec3(860., 440., 860.);
        float fallSpeed = mix(3.4, 6.2, h2);
        float phase = uTime * (.65 + h1 * .55) + h2 * 6.2831853;
        vec3 flutter = vec3(sin(phase), 0., cos(phase * .83 + 1.1)) * mix(2.2, 4.6, h1);
        vec3 wind = vec3(1.55, -fallSpeed, .45) * uTime;
        vec3 worldSeed = position * box + wind + flutter;
        // Wrap toroidally in world space so each flake holds its 3D coordinate as the camera moves.
        vec3 rel = mod(worldSeed - cameraPosition + .5 * box, box) - .5 * box;
        vWorld = cameraPosition + rel;

        vec3 edge = abs(rel) / (.5 * box);
        float boxFade = 1. - smoothstep(.72, 1., max(edge.x, max(edge.y, edge.z)));
        float altFade = smoothstep(-8., 14., vWorld.y) * smoothstep(1150., 820., vWorld.y);
        vec4 mv = viewMatrix * vec4(vWorld, 1.);
        float nearFade = smoothstep(21., 42., -mv.z);
        vFade *= boxFade * altFade * nearFade;
        float flakeSize = nearTier ? (.13 + h2 * .16) : (.17 + h2 * .22);
        gl_PointSize = clamp(uSnowScale * flakeSize / max(20., -mv.z), 1., nearTier ? 6.5 : 5.5);
        gl_Position = projectionMatrix * mv;
      }
    `,
    fragmentShader: /* glsl */ `
      ${ENV_GLSL}
      varying vec3 vWorld;
      varying float vFade;
      void main(){
        float r = length(gl_PointCoord - .5);
        if (r > .5 || vFade < .01) discard;
        float tr = hazeTransmittance(vWorld);
        vec3 skyAmb = skyLight(vec3(0., 1., 0.)) * .75;
        vec3 direct = uSunLight * (.35 + .45 * max(uSunDir.y, 0.));
        vec3 lampGlow = vec3(1., .68, .36) * (.18 * uCity * smoothstep(220., 30., vWorld.y));
        vec3 col = clamp(vec3(.55, .64, .76) * skyAmb + direct * .65 + mix(vec3(.45, .54, .66), vec3(.95), clamp(uSunDir.y * 2., 0., 1.)) * .45 + lampGlow, 0., 2.2);
        col = mix(hazeColor(normalize(vWorld - cameraPosition + vec3(0., 0., 1e-4))), col, mix(.35, 1., tr));
        float alpha = (1. - smoothstep(.08, .5, r)) * vFade * (.52 + .28 * tr);
        gl_FragColor = vec4(col, clamp(alpha, 0., .85));
      }
    `,
  });
  const points = new THREE.Points(geometry, material);
  points.frustumCulled = false;
  return { points, uniforms };
}
