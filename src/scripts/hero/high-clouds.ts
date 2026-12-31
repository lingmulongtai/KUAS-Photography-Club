/** Upper-cloud lighting and shape, shared by direct rendering and the full-resolution composite. */
export const CIRRUS_Y = 8200;
const ALTO_Y = 4600;

/**
 * Shared GLSL helpers for analytic scene-depth occlusion in volumetric & composite cloud passes.
 * Reconstructs linear camera ray distance to the nearest opaque surface so distant mountains stay
 * behind foreground clouds while closer ridges cleanly occlude clouds behind them.
 */
export const CLOUD_DEPTH_GLSL = /* glsl */ `
  uniform sampler2D uSceneDepth;
  uniform mat4 uViewFromClip;
  uniform vec2 uDepthRes;
  uniform bool uUseDepth;

  float cloudSceneDist(){
    if (!uUseDepth) return 1e9;
    vec2 uv = clamp(gl_FragCoord.xy / max(uDepthRes, vec2(1.)), vec2(.0001), vec2(.9999));
    float raw = textureLod(uSceneDepth, uv, 0.).r;
    if (raw >= .99999) return 1e9;
    vec4 vp = uViewFromClip * vec4(uv * 2. - 1., raw * 2. - 1., 1.);
    return length(vp.xyz) / max(abs(vp.w), 1e-6);
  }

  float cloudSlabEntry(vec3 ro, vec3 rd, float baseY, float topY){
    if (abs(rd.y) > 1e-7) {
      float bHit = (baseY - ro.y) / rd.y;
      float tHit = (topY - ro.y) / rd.y;
      if (max(bHit, tHit) <= 0.) return 1e9;
      return max(0., min(bHit, tHit));
    }
    return (ro.y >= baseY && ro.y <= topY) ? 0. : 1e9;
  }
`;

export const HIGH_CLOUD_GLSL = /* glsl */ `
  uniform float uCirrus, uAlto;
  uniform vec2 uOffset, uWind;
  /** Henyey-Greenstein phase, times 4π so isotropic scattering is 1. */
  float hg(float mu, float g){
    float d = max(1. + g * g - 2. * g * mu, 1e-5);
    return (1. - g * g) / (d * sqrt(d));
  }

  // High cloud cells share their exact corner values, even when a GPU optimizes
  // the arithmetic differently across the two sides of a distant cell boundary.
  float puffHash(ivec2 cell){
    uint h = uint(cell.x) * 0x9e3779b9u ^ uint(cell.y) * 0x85ebca6bu;
    h = (h ^ (h >> 16u)) * 0x7feb352du;
    h = (h ^ (h >> 15u)) * 0x846ca68bu;
    return float((h ^ (h >> 16u)) >> 8u) * (1. / 16777216.);
  }

  float puffNoise(vec2 p){
    ivec2 cell = ivec2(floor(p));
    vec2 f = fract(p);
    f = f * f * (3. - 2. * f);
    return mix(
      mix(puffHash(cell), puffHash(cell + ivec2(1, 0)), f.x),
      mix(puffHash(cell + ivec2(0, 1)), puffHash(cell + ivec2(1, 1)), f.x), f.y);
  }

  /** One of the thin high layers at height y, premultiplied colour + alpha. */
  vec4 highLayer(vec3 ro, vec3 rd, float y, bool cirrus, float maxDist){
    if (rd.y < .002 || ro.y > y || (cirrus ? uCirrus : uAlto) <= 0.) return vec4(0.);
    float t = (y - ro.y) / rd.y;
    if (t >= maxDist) return vec4(0.);
    vec3 pos = ro + rd * t;
    float dist = length(pos.xz - ro.xz);
    if (dist > 70000.) return vec4(0.);
    vec2 p = pos.xz * K * .6 - uWind * 1.6 + uOffset * 1.7;
    float a;
    if (cirrus){
      // Feathery curved cirrus wisps: delicate fibrous filaments without heavy painted ribbons.
      vec2 s = mat2(.92, -.39, .39, .92) * p;
      vec2 w0 = vec2(vnoise(p * 1.45 + 3.1), vnoise(p * 1.45 - 5.2)) - .5;
      vec2 w1 = vec2(vnoise(s * 4.2 + w0 * 1.4 + 7.4), vnoise(s * 4.2 - w0 * 1.2 - 2.9)) - .5;
      vec2 q = s + w0 * .48 + w1 * .24;
      float wisps = fbm(q * vec2(1.6, 5.2));
      float fibers = fbm(q * vec2(4.8, 15.5) + w1 * .75);
      float patchy = smoothstep(.30, .78, vnoise(p * 1.25 + w0 * .45 + 11.));
      float veil = smoothstep(.48, .86, wisps * .55 + fibers * .45);
      a = veil * patchy * uCirrus * .38;
    } else {
      // mackerel sky: rows of small delicate puffs, thinning out at the edges of the field
      vec2 s = mat2(.8, -.6, .6, .8) * p;
      float field = smoothstep(.38, .78, vnoise(p * 1.7 + 4.));
      // Rotate the finer detail so its cell edges do not align with the larger puffs.
      vec2 detail = mat2(.8, .6, -.6, .8) * s;
      float puffs = puffNoise(s * vec2(52., 34.)) * .62 + puffNoise(detail * 125.) * .38;
      a = smoothstep(.64 - .24 * field, .92 - .18 * field, puffs) * field * uAlto * .56;
    }
    // seen edge-on far away, a sheet thins to nothing in the haze
    a *= 1. - smoothstep(30000., 70000., dist);
    if (a < .002) return vec4(0.);
    float mu = dot(rd, uSunDir);
    // high clouds stay lit after sunset: the sun lights them from below the horizon
    vec3 sun = uCloudLight * (.75 + .25 * hg(mu, .5)) * (cirrus ? 1.15 : 1.);
    vec3 amb = mix(uHorizon, uZenith, .6) * .9 + vec3(.012, .007, .003) * uCity;
    vec3 col = sun + amb;
    col = mix(col, hazeColor(rd), smoothstep(12000., 60000., dist) * .7);
    return vec4(col * a, a);
  }

  vec4 highClouds(vec3 ro, vec3 rd, float maxDist){
    vec4 alto = highLayer(ro, rd, ${ALTO_Y.toFixed(1)}, false, maxDist);
    return alto + highLayer(ro, rd, ${CIRRUS_Y.toFixed(1)}, true, maxDist) * (1. - alto.a);
  }

  vec4 highClouds(vec3 ro, vec3 rd){
    return highClouds(ro, rd, 1e9);
  }
`;

/**
 * Enhanced v2 high-cloud shader chunk (kept separate from frozen `HIGH_CLOUD_GLSL` so legacy
 * `clouds.ts` (`v2 = false`) stays 100% SHA-256 byte-identical):
 * - Two-sided plane intersection so high-altitude flights (> 4.6 km / > 8.2 km) see sunlit
 *   altocumulus & cirrus decks beneath their wings with smooth altitude-crossing fade.
 * - Golden-hour / civil-twilight coral-rose underside afterglow & cirrus forward solar aureole.
 * - Physically ordered front-to-back compositing helper `compositeHighClouds()` for FL180+ cruise.
 */
export const HIGH_CLOUD_V2_GLSL = /* glsl */ `
  uniform float uCirrus, uAlto;
  uniform vec2 uOffset, uWind;
  /** Henyey-Greenstein phase, times 4π so isotropic scattering is 1. */
  float hg(float mu, float g){
    float d = max(1. + g * g - 2. * g * mu, 1e-5);
    return (1. - g * g) / (d * sqrt(d));
  }

  float puffHash(ivec2 cell){
    uint h = uint(cell.x) * 0x9e3779b9u ^ uint(cell.y) * 0x85ebca6bu;
    h = (h ^ (h >> 16u)) * 0x7feb352du;
    h = (h ^ (h >> 15u)) * 0x846ca68bu;
    return float((h ^ (h >> 16u)) >> 8u) * (1. / 16777216.);
  }

  float puffNoise(vec2 p){
    ivec2 cell = ivec2(floor(p));
    vec2 f = fract(p);
    f = f * f * (3. - 2. * f);
    return mix(
      mix(puffHash(cell), puffHash(cell + ivec2(1, 0)), f.x),
      mix(puffHash(cell + ivec2(0, 1)), puffHash(cell + ivec2(1, 1)), f.x), f.y);
  }

  /** One of the thin high layers at height y, two-sided for FL150-FL380 cruise, premultiplied RGBA. */
  vec4 highLayer(vec3 ro, vec3 rd, float y, bool cirrus, float maxDist){
    float dy = y - ro.y;
    if (dy * rd.y <= 0. || abs(rd.y) < .002 || (cirrus ? uCirrus : uAlto) <= 0.) return vec4(0.);
    float t = dy / rd.y;
    if (t <= 1. || t >= maxDist) return vec4(0.);
    vec3 pos = ro + rd * t;
    float dist = length(pos.xz - ro.xz);
    float maxHoriz = mix(70000., 155000., smoothstep(2500., 6500., ro.y));
    if (dist > maxHoriz) return vec4(0.);
    // Upper tropospheric cirrus (~8.2 km) shears serenely along a ~32° cross-wind jet axis (~1.97x cirrus, ~1.47x alto)
    vec2 upperWind = cirrus ? (mat2(.848, -.530, .530, .848) * uWind * 1.18) : (uWind * .88);
    vec2 p = pos.xz * K * .6 - upperWind + uOffset * 1.7;
    // Dual-velocity cross-shear drift makes upper filaments stretch, curl & evolve organically instead of sliding rigidly
    vec2 shearDrift = vec2(-upperWind.y, upperWind.x) * .32 + upperWind * .38;
    float a;
    float selfShade = 1.;
    if (cirrus){
      vec2 s = mat2(.92, -.39, .39, .92) * p;
      vec2 sMorph = s + mat2(.92, -.39, .39, .92) * shearDrift;
      vec2 pW0 = p + shearDrift * .22;
      vec2 w0 = vec2(vnoise(pW0 * 1.45 + 3.1), vnoise(pW0 * 1.45 - 5.2)) - .5;
      vec2 w1 = vec2(vnoise(sMorph * 4.2 + w0 * 1.4 + 7.4), vnoise(sMorph * 4.2 - w0 * 1.2 - 2.9)) - .5;
      vec2 q = s + w0 * .52 + w1 * .26;
      vec2 qFib = sMorph + w0 * .38 + w1 * .30;
      float wisps = fbm(q * vec2(1.5, 5.4));
      float fibers = fbm(qFib * vec2(4.6, 16.5) + w1 * .78);
      float patchy = smoothstep(.24, .74, vnoise(p * 1.25 + w0 * .45 + shearDrift * .35 + 11.));
      float veil = smoothstep(.38, .82, wisps * .52 + fibers * .48);
      // 1-tap directional sun ridge relief locked to evolving cirrus filaments
      vec2 pShade = p + shearDrift * .35;
      float wSun = vnoise((pShade + uSunDir.xz * .032) * 2.1 + w0 * .6);
      float wHere = vnoise(pShade * 2.1 + w0 * .6);
      selfShade = clamp(.84 + (wHere - wSun) * 1.05, .60, 1.22);
      a = veil * patchy * uCirrus * .62;
    } else {
      // Wind-sheared organic altocumulus floccus & feathery virga wisps that continuously morph as they drift
      vec2 s = mat2(.8, -.6, .6, .8) * p;
      vec2 sMorph = s + mat2(.8, -.6, .6, .8) * (shearDrift * 1.15);
      vec2 pW0 = p + shearDrift * .22;
      vec2 w0 = vec2(vnoise(pW0 * 2.2 + 4.3), vnoise(pW0 * 2.2 - 6.1)) - .5;
      vec2 w1 = vec2(vnoise(sMorph * 6.4 + w0 * 1.1), vnoise(sMorph * 6.4 - w0 * 1.1 + 5.3)) - .5;
      float field = smoothstep(.28, .74, vnoise(p * 1.65 + w0 * .55 + shearDrift * .45 + 4.));
      vec2 qFloc = s + w0 * .42 + w1 * .18;
      float tufts = fbm(qFloc * vec2(5.2, 8.8));
      float wisps = fbm((sMorph + w0 * .35) * vec2(3.2, 11.5) + w1 * .55);
      vec2 detail = mat2(.8, .6, -.6, .8) * (sMorph + w0 * .22);
      float micro = puffNoise(detail * 92.) * .42 + tufts * .58;
      float body = smoothstep(.48 - .24 * field, .84 - .16 * field, micro * .58 + wisps * .42);
      // 1-tap sun-edge sculpting locked to evolving altocumulus filaments
      vec2 pShade = p + shearDrift * .45;
      float fSun = vnoise((pShade + uSunDir.xz * .022) * 3.4 + w0 * .5);
      float fHere = vnoise(pShade * 3.4 + w0 * .5);
      selfShade = clamp(.74 + (fHere - fSun) * 1.55, .46, 1.26);
      a = body * field * uAlto * .74;
    }
    // Fade gently when passing right through the layer altitude, near horizontal graze, and toward the horizon
    float sheetFade = smoothstep(25., 260., abs(dy));
    a *= sheetFade * smoothstep(.002, .012, abs(rd.y)) * (1. - smoothstep(maxHoriz * .45, maxHoriz, dist));
    if (a < .002) return vec4(0.);
    float mu = dot(rd, uSunDir);
    float aboveLayer = smoothstep(0., 350., ro.y - y);
    // High clouds stay lit luminous salmon-gold at golden hour & after ground sunset while illuminated from below
    float afterglow = smoothstep(-.10, -.01, uSunDir.y) * (1. - smoothstep(.05, .24, uSunDir.y)) * (1. - uCity * .38);
    float sunDirWarm = mix(.68, 1.32, clamp(mu * .5 + .5, 0., 1.));
    vec3 sunsetTint = mix(vec3(1.0), vec3(1.26, .70, .44), afterglow * (cirrus ? .78 : .64));
    float sunsetLumaBoost = 1.0 + afterglow * (cirrus ? .36 : .28) * sunDirWarm;
    // Forward ice-crystal solar aureole when thin cirrus or high alto crosses the sun (stronger & warmer at golden hour)
    float muPos = clamp(mu, 0., 1.);
    float icePhase = muPos > 1e-4 ? pow(muPos, cirrus ? 8.0 : 12.0) : 0.;
    float iceGlint = icePhase * smoothstep(-.01, .18, uSunDir.y) * mix(cirrus ? .42 : .14, cirrus ? .76 : .34, afterglow);
    vec3 sun = uCloudLight * sunsetTint * ((.75 + .25 * hg(mu, .5) + iceGlint) * selfShade * sunsetLumaBoost * (cirrus ? 1.15 : 1.) * mix(1.0, 1.14, aboveLayer));
    vec3 coolShadowAmb = mix(vec3(1.0), vec3(.78, .84, 1.10), afterglow * (1. - clamp(mu * .5 + .5, 0., 1.)) * .55);
    vec3 amb = mix(uHorizon, uZenith, mix(.6, .75, aboveLayer)) * coolShadowAmb * mix(.82, .98, clamp(selfShade, .5, 1.)) + vec3(.012, .007, .003) * uCity;
    vec3 col = sun + amb;
    col = mix(col, hazeColor(rd), smoothstep(12000., 60000., dist) * .7);
    return vec4(col * a, a);
  }

  vec4 highClouds(vec3 ro, vec3 rd, float maxDist){
    vec4 alto = highLayer(ro, rd, ${ALTO_Y.toFixed(1)}, false, maxDist);
    vec4 cir = highLayer(ro, rd, ${CIRRUS_Y.toFixed(1)}, true, maxDist);
    // Above cirrus looking down, cirrus is closer than altocumulus; otherwise altocumulus is nearer.
    return (ro.y > ${CIRRUS_Y.toFixed(1)} && rd.y < 0.)
      ? cir + alto * (1. - clamp(cir.a, 0., 1.))
      : alto + cir * (1. - clamp(alto.a, 0., 1.));
  }

  vec4 highClouds(vec3 ro, vec3 rd){
    return highClouds(ro, rd, 1e9);
  }

  vec4 compositeHighClouds(vec4 lowC, vec4 highC, float eyeY, float rdY){
    return (eyeY > ${ALTO_Y.toFixed(1)} && rdY < 0.)
      ? highC + lowC * (1. - clamp(highC.a, 0., 1.))
      : lowC + highC * (1. - clamp(lowC.a, 0., 1.));
  }
`;
