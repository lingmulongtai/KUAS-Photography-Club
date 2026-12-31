import * as THREE from 'three';
import { ENV_GLSL, SHADOW_GLSL, type Env } from './env.ts';
import { SURFACE_WEATHER_GLSL, VALLEY_MIST_GLSL } from './valley-mist-glsl.ts';

/** PLATEAU districts whose GLBs carry a per-building `_FEATURE` seed (tools/kansai-data/build_osaka_surveys.py). */
export const SURVEY_DISTRICTS = new Set(['umeda-sky-district', 'osaka-station-district']);

const SURVEY_FALLBACK_TEX = (() => {
  const tex = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.userData = { sharedFallback: true };
  tex.needsUpdate = true;
  return tex;
})();

/**
 * Surveyed geometry with either its aerial photograph or, where the survey has none, a
 * facade drawn from the building's own seed: curtain wall or punched windows, a cladding
 * tone, floor and bay rhythm, and the same window lighting as the rest of the city at night.
 */
export function surveyFacadeMaterial(source: THREE.MeshStandardMaterial, env: Env, groundY: number) {
  const map = source.map;
  if (map) map.anisotropy = 4;
  const material = new THREE.ShaderMaterial({
    side: THREE.DoubleSide,
    uniforms: {
      ...env,
      uPhoto: { value: map ?? SURVEY_FALLBACK_TEX },
      uHasPhoto: { value: map ? 1 : 0 },
      uGroundY: { value: groundY },
    },
    vertexShader: /* glsl */ `
      attribute float _feature;
      varying vec2 vUv;
      varying vec3 vWorld, vNormal;
      varying float vSeed;
      void main(){
        vWorld = (modelMatrix * vec4(position, 1.)).xyz;
        vNormal = mat3(modelMatrix) * normal;
        vUv = uv;
        vSeed = _feature;
        gl_Position = projectionMatrix * viewMatrix * vec4(vWorld, 1.);
      }`,
    fragmentShader: /* glsl */ `
      ${ENV_GLSL}
      ${SHADOW_GLSL}
      ${VALLEY_MIST_GLSL}
      ${SURFACE_WEATHER_GLSL}
      uniform sampler2D uPhoto;
      uniform float uHasPhoto;
      uniform float uGroundY;
      varying vec2 vUv;
      varying vec3 vWorld, vNormal;
      varying float vSeed;
      void main(){
        // Survey walls are faceted per polygon; light a flat wall with one normal.
        vec3 face = normalize(cross(dFdx(vWorld), dFdy(vWorld)));
        vec3 n = normalize(vNormal) * (gl_FrontFacing ? 1. : -1.);
        n = normalize(mix(face * sign(dot(face, n) + 1e-4), n, smoothstep(.2, .5, abs(face.y))));
        float vertical = 1. - n.y * n.y;
        float height = vWorld.y - uGroundY;
        vec3 viewDelta = vWorld - cameraPosition;
        float camDist = length(viewDelta);
        vec3 viewW = viewDelta / max(camDist, 1e-4);
        vec3 eye = -viewW;
        // Window grid in metres along the wall, by floor.
        float along = abs(n.z) >= abs(n.x) ? vWorld.x : vWorld.z;
        float floorH = mix(3.6, 4.3, fract(vSeed * 13.7));
        float bay = mix(1.5, 3.4, fract(vSeed * 7.31));
        vec2 rooms = vec2(along / bay, height / floorH);
        vec2 pixel = max(fwidth(rooms), vec2(.001));
        vec2 fCell = fract(rooms);
        vec2 paneId = floor(rooms);
        vec2 inset = .5 - abs(fCell - .5);
        float detail = 1. - smoothstep(.25, .7, max(pixel.x, pixel.y));
        float paneHash = hash12(paneId + vec2(vSeed * 53.1, 11.7));
        vec3 light = vec3(0.);
        vec3 base;
        float pane;
        float winPane;
        float curtainFactor = 0.;
        if (uHasPhoto > .5) {
          vec3 photo = texture2D(uPhoto, vUv).rgb;
          float pLuma = dot(photo, vec3(.2126, .7152, .0722));
          float pMax = max(photo.r, max(photo.g, photo.b));
          float pMin = min(photo.r, min(photo.g, photo.b));
          float pSat = (pMax - pMin) / max(pMax, .05);
          float chroma = (photo.b - photo.r) / max(photo.b + photo.r, .08);
          // Detect glazing both from cool/blue glass chroma AND low-saturation silver/slate/bronze
          // curtain-wall tones on tall towers (Umeda Sky Building, Grand Front Osaka, Lucua)
          // while keeping warm saturated masonry/brick and flat roofs grounded in aerial photography.
          float blueGlass = smoothstep(.025, .18, chroma);
          float warmStone = smoothstep(.16, .36, (photo.r - photo.b) / max(photo.r + photo.b, .08))
                          * smoothstep(.24, .46, pSat);
          float neutralCurtain = (1. - warmStone) * (1. - smoothstep(.26, .52, pSat))
                               * smoothstep(.008, .052, pLuma) * (1. - smoothstep(.64, .92, pLuma));
          float tallGlass = vertical * smoothstep(10., 28., height);
          float rawGlassMask = max(blueGlass, neutralCurtain * mix(.38, 1., tallGlass));

          // Crisp architectural curtain-wall glazing, aluminum mullions & floor spandrel bands
          // blended cleanly over coarse baked PLATEAU photo walls (Nyquist-filtered via pixel).
          float tinyX = smoothstep(.18, .50, pixel.x);
          float tinyY = smoothstep(.18, .50, pixel.y);
          float cwX = smoothstep(.055 - min(pixel.x, .04), .055 + pixel.x, fCell.x)
                    * (1. - smoothstep(.945 - min(pixel.x, .04), .945 + pixel.x, fCell.x));
          float cwY = smoothstep(.23 - min(pixel.y, .06), .23 + pixel.y, fCell.y)
                    * (1. - smoothstep(.94 - min(pixel.y, .04), .94 + pixel.y, fCell.y));
          float cwWin = mix(cwX, .86, tinyX) * mix(cwY, .70, tinyY);
          float mullion = (1. - cwX) * (1. - tinyX);
          float spandrel = (1. - smoothstep(.20 - min(pixel.y, .06), .25 + pixel.y, fCell.y)) * (1. - tinyY);
          vec3 photoTint = mix(vec3(pLuma), photo, .45);
          vec3 crispGlass = mix(vec3(.074, .106, .142), clamp(photoTint * .48 + vec3(.018, .028, .042), vec3(.048, .068, .094), vec3(.17, .21, .26)), .44)
                          * (.86 + .28 * paneHash);
          vec3 spandrelCol = mix(vec3(.115, .140, .172), clamp(photoTint * .64 + vec3(.014, .022, .032), vec3(.08, .098, .122), vec3(.28, .31, .36)), .48);
          vec3 mullionCol = mix(vec3(.28, .32, .37), clamp(photoTint * .85 + vec3(.07, .08, .095), vec3(.18, .20, .24), vec3(.44, .47, .52)), .42);
          vec3 archFacade = mix(spandrelCol, crispGlass, cwWin);
          archFacade = mix(archFacade, mullionCol, mullion * .88);

          float archBlend = clamp(tallGlass * rawGlassMask * .84 + vertical * blueGlass * .36, 0., .88);
          base = mix(photo, archFacade, archBlend);
          float glassBay = clamp(cwWin + spandrel * .62, 0., 1.) * (1. - mullion * .85);
          float bayWeight = clamp(tallGlass * .92, 0., 1.);
          pane = vertical * clamp(rawGlassMask * mix(1., glassBay, bayWeight), 0., 1.);
          winPane = vertical * clamp(rawGlassMask * mix(1., cwWin * (1. - mullion * .85), bayWeight), 0., 1.);
          curtainFactor = clamp(tallGlass * rawGlassMask * .95 + blueGlass * .65, 0., 1.);
        } else {
          // Three families: glass curtain walls, light stone/tile with punched windows, and
          // dark metal panels. Roofs are plant decks in grey concrete.
          float family = fract(vSeed * 3.17);
          vec3 glass = mix(vec3(.062, .094, .128), vec3(.096, .130, .152), fract(vSeed * 5.9)) * (.86 + .28 * paneHash);
          vec3 clad = family < .42 ? mix(vec3(.28, .30, .33), vec3(.36, .35, .33), fract(vSeed * 9.1))
                    : family < .82 ? mix(vec3(.42, .40, .36), vec3(.52, .50, .46), fract(vSeed * 4.3))
                    : vec3(.16, .17, .18);
          float glassShare = family < .42 ? .86 : family < .82 ? .46 : .62;
          vec2 open = vec2(glassShare, .64 + .18 * fract(vSeed * 2.7));
          vec2 edge = .5 * (1. - open);
          vec2 win = smoothstep(edge - .5 * pixel, edge + .5 * pixel, inset);
          float window = win.x * win.y * step(1.2, height);
          // A pixel wider than a bay sees the wall's average.
          window = mix(open.x * open.y, window, detail);
          pane = vertical * window;
          winPane = pane;
          curtainFactor = family < .42 ? .95 : (family < .82 ? .32 : .68);
          base = mix(clad, glass, pane);
          float roof = smoothstep(.55, .8, n.y);
          float grain = mix(.5, vnoise(vWorld.xz * .35), detail);
          base = mix(base, vec3(.25, .25, .24) * (.85 + .3 * grain), roof);
        }
        float sh = sunShadow(vWorld, n);
        // Photorealistic glass curtain-wall reflection: per-pane micro-tilt normal wobble,
        // Schlick 5th-power grazing Fresnel, live sunset sky/clouds, opposite-skyline silhouettes,
        // warm sunset glass-to-glass bounce, and dual-lobe blazing solar strip speculars.
        vec3 specRefl = vec3(0.);
        if (pane > .001) {
          vec3 nRefl = n;
          float wobbleFade = (1. - smoothstep(280., 980., camDist)) * vertical;
          if (wobbleFade > .01) {
            vec2 wtG = vec2(-n.z, n.x);
            float wtGLen = length(wtG);
            vec3 tanG = wtGLen > 1e-4 ? vec3(wtG.x, 0., wtG.y) / wtGLen : vec3(1., 0., 0.);
            float tiltU = (fract(paneHash * 17.3 + vSeed * 13.1) - .5) * mix(.024, .048, curtainFactor) * wobbleFade;
            float tiltV = (fract(paneHash * 31.7 + vSeed * 29.3) - .5) * mix(.018, .036, curtainFactor) * wobbleFade;
            nRefl = normalize(n + tanG * tiltU + vec3(0., tiltV, 0.));
          }
          float ndotv = clamp(dot(eye, nRefl), 0., 1.);
          float omv = 1. - ndotv;
          float omv2 = omv * omv;
          float omv5 = omv2 * omv2 * omv;
          float f0 = mix(.07, .25, curtainFactor);
          float fresnel = f0 + (mix(.58, .96, curtainFactor) - f0) * omv5;
          vec3 reflDir = reflect(viewW, nRefl);
          float reflElev = reflDir.y;
          vec3 rNorm = normalize(reflDir);
          vec3 skyDir = normalize(vec3(reflDir.x, clamp(reflElev + .032, .006, 1.), reflDir.z));
          vec3 skyRefl = reflectSkyAndClouds(skyDir, vWorld, mix(.20, .04, curtainFactor));
          float dayKeep = 1. - uCity;
          if (reflElev < .18) {
            vec2 rxz = length(rNorm.xz) > 1e-4 ? rNorm.xz : vec2(1., 0.);
            float azRefl = atan(rxz.y, rxz.x);
            float cityCol1 = floor(azRefl * 18.0 + 3.1);
            float cityCol2 = floor(azRefl * 42.0 + 11.7);
            float skyLineH = -0.02 + 0.11 * hash12(vec2(cityCol1, 4.7)) * step(0.28, hash12(vec2(cityCol1, 9.2)))
                                   + 0.06 * hash12(vec2(cityCol2, 2.3));
            float inOppTower = 1.0 - smoothstep(skyLineH - 0.02, skyLineH + 0.02, reflElev);
            vec2 sunXz = length(uSunDir.xz) > 1e-4 ? normalize(uSunDir.xz) : vec2(1., 0.);
            float oppSunSide = clamp(dot(normalize(rxz), sunXz) * 0.5 + 0.5, 0.0, 1.0);
            float goldenRefl = smoothstep(-0.06, 0.04, uSunDir.y) * (1.0 - smoothstep(0.16, 0.44, uSunDir.y));
            vec3 oppBase = mix(uZenith * 0.24 + uHorizon * 0.14 + vec3(0.024, 0.032, 0.044), uHorizon * 0.50 + uSunLight * (0.16 + 0.14 * goldenRefl), oppSunSide * 0.72 * dayKeep);
            float oppBand = smoothstep(0.35, 0.75, fract(reflElev * 52.0 + hash12(vec2(cityCol2, 7.1))));
            float oppWin = step(0.55, hash12(vec2(cityCol2, floor(reflElev * 52.0))));
            vec3 oppBounce = uSunLight * vec3(1.08, 0.84, 0.54) * oppBand * oppWin * oppSunSide * 0.22 * goldenRefl * dayKeep;
            vec3 oppNight = vec3(0.95, 0.62, 0.28) * oppBand * oppWin * 0.34 * uCity;
            float oppDepth = mix(0.66, 1.0, smoothstep(-0.40, -0.02, reflElev));
            vec3 oppCol = oppBase * (0.72 + 0.28 * oppBand) * oppDepth + oppBounce + oppNight;
            skyRefl = mix(skyRefl, oppCol, inOppTower * 0.78);
          }
          float sunDotRaw = clamp(dot(rNorm, uSunDir), 0., 1.);
          float sunDot = max(sunDotRaw, 1e-4);
          float sunCore = (sunDotRaw > 1e-4 ? pow(sunDot, 160.) : 0.) * (.85 + 1.15 * curtainFactor);
          float sunSheen = (sunDotRaw > 1e-4 ? pow(sunDot, 28.) : 0.) * (.18 + .34 * curtainFactor);
          vec3 sunGlint = dayKeep > .01 ? uSunLight * (sunCore + sunSheen) * sh * dayKeep : vec3(0.);
          float moonDot = clamp(dot(rNorm, uMoonDir), 0., 1.);
          float moonGlint = (uCity > .01 && moonDot > 1e-4) ? pow(max(moonDot, 1e-4), 64.) * (1.0 + 1.4 * curtainFactor) * uCity : 0.;
          vec3 mirrorSky = min(skyRefl * fresnel * mix(.54, 1.06, curtainFactor) * mix(.45, 1., dayKeep), vec3(1.02));
          specRefl = (mirrorSky + sunGlint + uMoonLight * moonGlint) * pane;
        }
        if (uCity > .001) {
          float occupancy = .2 + .45 * uLit;
          float lit = step(hash12(paneId + vec2(vSeed * 97., 3.)), occupancy);
          float groupLit = step(hash12(floor(rooms / vec2(4., 2.)) + vSeed * 41.), occupancy * .6);
          float on = mix(groupLit, lit, detail);
          on = mix(on, occupancy * .25, 1. - detail);
          float levels = smoothstep(1., 4., height);
          light += cityWindowRadiance(.34, false) * on * winPane * levels;
          // Lobbies and street fronts glow along the ground floors.
          light += uCity * vertical * exp(-max(height - 3., 0.) / 7.) * (.1 + base) * vec3(.05, .036, .024);
        }
        float snowCov = (uSnow > .001 && uSnowLatScale > .001) ? snowCoverAt(n, vWorld, 0.) : 0.;
        vec3 surfBase = snowCov > .01 ? snowMixAlbedo(base, vWorld, snowCov) : base;
        vec3 col = shade(surfBase, n, vWorld, sh) * (1. - pane * mix(.30, .54, curtainFactor)) + specRefl;
        if (snowCov > .01) col = applySnowShading(col, n, vWorld, sh, snowCov);
        if (uWetness > .004) col = applySurfaceRainWeather(col, base, n, vWorld, sh, snowCov);
        gl_FragColor = vec4(applyValleyMistEmit(applyHaze(col, light, vWorld), light, vWorld), 1.);
      }`,
  });
  material.customProgramCacheKey = () => 'survey-facade';
  return material;
}
