import * as THREE from 'three';
import { ENV_GLSL, SHADOW_GLSL, type Env } from './env';
import { SURFACE_WEATHER_GLSL, VALLEY_MIST_GLSL } from './valley-mist-glsl';
import { ROAD_GLSL } from './roads';
import { RAIL_BALLAST } from './rail-ballast';
import { BUILT_GLSL } from './building-occlusion';
import { STREET_LAMPS_GLSL } from './street-lamps-glsl.ts';
import { STROKES } from './daimonji';
import type { Box } from './geo';
import { BAY_HANDOFF, toLocal } from './geo';
import type { Heightfield } from './heightfield';
import type { BasinSheet, GridMeta } from './data';
import type {KamoChannel} from './kamo-channel';
import { terrainPositions, terrainPositionsAsync } from './terrain-grid';
import { terrainTiles } from './terrain-tiles';
import { yieldFrameWork } from './task-yield';

/**
 * A normal map baked from an elevation grid, so slopes are lit per pixel no matter how coarse
 * the mesh is out at the far mountains. RGB = normal * 0.5 + 0.5 with y up.
 */
export function normalTexture(meta: GridMeta, data: Uint8Array) {
  const { nx, nz } = meta;
  const tex = new THREE.DataTexture(data, nx, nz, THREE.RGBAFormat);
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = true;
  tex.needsUpdate = true;
  return tex;
}

export function packLocalNormals(near: THREE.Texture, regional?: THREE.Texture): THREE.DataArrayTexture {
  const nearImg = near.image as { data?: Uint8Array; width?: number; height?: number } | undefined;
  const w = Math.max(1, nearImg?.width ?? 1);
  const h = Math.max(1, nearImg?.height ?? 1);
  // Store only (nx, nz) in RG8 and reconstruct upward ny = sqrt(max(0, 1 - nx^2 - nz^2)) in GLSL,
  // halving both GPU VRAM and CPU backing memory with identical slope precision.
  const layerBytes = w * h * 2;
  const bytes = new Uint8Array(layerBytes * 2);
  if (nearImg?.data && nearImg.data.length >= w * h * 4) {
    const src = nearImg.data;
    for (let p = 0, n = w * h; p < n; p++) {
      bytes[p * 2] = src[p * 4];
      bytes[p * 2 + 1] = src[p * 4 + 2];
    }
  } else {
    bytes.fill(128, 0, layerBytes);
  }
  const regImg = regional?.image as { data?: Uint8Array; width?: number; height?: number } | undefined;
  const rw = regImg?.width ?? 0;
  const rh = regImg?.height ?? 0;
  if (regImg?.data && rw > 0 && rh > 0 && regImg.data.length >= rw * rh * 4) {
    const src = regImg.data;
    if (rw === w && rh === h) {
      for (let p = 0, n = w * h; p < n; p++) {
        bytes[layerBytes + p * 2] = src[p * 4];
        bytes[layerBytes + p * 2 + 1] = src[p * 4 + 2];
      }
    } else {
      for (let y = 0; y < h; y++) {
        const v = ((y + 0.5) / h) * rh - 0.5;
        const y0 = Math.max(0, Math.min(rh - 1, Math.floor(v)));
        const y1 = Math.max(0, Math.min(rh - 1, y0 + 1));
        const fy = Math.max(0, Math.min(1, v - y0));
        for (let x = 0; x < w; x++) {
          const u = ((x + 0.5) / w) * rw - 0.5;
          const x0 = Math.max(0, Math.min(rw - 1, Math.floor(u)));
          const x1 = Math.max(0, Math.min(rw - 1, x0 + 1));
          const fx = Math.max(0, Math.min(1, u - x0));
          const i00 = (y0 * rw + x0) * 4;
          const i10 = (y0 * rw + x1) * 4;
          const i01 = (y1 * rw + x0) * 4;
          const i11 = (y1 * rw + x1) * 4;
          const dst = layerBytes + (y * w + x) * 2;
          const topX = src[i00] + (src[i10] - src[i00]) * fx;
          const botX = src[i01] + (src[i11] - src[i01]) * fx;
          bytes[dst] = Math.round(topX + (botX - topX) * fy);
          const topZ = src[i00 + 2] + (src[i10 + 2] - src[i00 + 2]) * fx;
          const botZ = src[i01 + 2] + (src[i11 + 2] - src[i01 + 2]) * fx;
          bytes[dst + 1] = Math.round(topZ + (botZ - topZ) * fy);
        }
      }
    }
  } else {
    bytes.fill(128, layerBytes);
  }
  const tex = new THREE.DataArrayTexture(bytes, w, h, 2);
  tex.format = THREE.RGFormat;
  tex.type = THREE.UnsignedByteType;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.generateMipmaps = true;
  tex.needsUpdate = true;
  return tex;
}

export interface TerrainTextures {
  aerialWide: THREE.Texture;
  aerialWideBox: Box;
  aerialCity: THREE.Texture | null;
  aerialCityBox: Box;
  sheets?: BasinSheet[];
  normalFar: THREE.Texture;
  normalFarBox: Box;
  normalNear: THREE.Texture;
  normalNearBox: Box;
  regional?: {normal:THREE.Texture;box:Box};
  outer?: {normal:THREE.Texture;photo:THREE.Texture;box:Box};
  /** areas with a sharper photo (RegionalPhotoMeta in data.ts), each drawn once setPhoto() fills it */
  photos?: Box[];
}

const v4 = (b: Box) => new THREE.Vector4(b[0], b[1], b[2], b[3]);

/**
 * The whole basin on a warped grid: vertices pack tightly around the viewpoint
 * and spread out toward the far mountains. The last row follows the surveyed boundary.
 * recenter() moves the dense part to a new viewpoint.
 */
export function buildTerrain(env: Env, hf: Heightfield, center: { x: number; z: number }, tex: TerrainTextures, segments = 640, initialPositions?: Float32Array) {
  let channel:KamoChannel|undefined;
  let activeCenter={...center},activeAnchored=false;
  const kinkaku = toLocal(35.0395092, 135.7284548), kiyomizu = toLocal(34.9946668, 135.7849382);
  const expectedLen = (segments + 1) * (segments + 1) * 3;
  const pos = initialPositions && initialPositions.length === expectedLen ? initialPositions : terrainPositions(hf, center, segments);

  let currentRegionalNormal: THREE.Texture | null = tex.regional?.normal ?? null;
  const localNormals = packLocalNormals(tex.normalNear, currentRegionalNormal ?? undefined);

  const sheets=tex.sheets??[{id:"city",box:tex.aerialCityBox,uv:[0,0,1,1] as Box}];
  const uniforms = {
    ...env,
    uTerrainBounds: { value: v4(hf.bounds) },
    uSurveyOn: { value: 0 },
    uAerialWide: { value: tex.aerialWide },
    uAerialWideBox: { value: v4(tex.aerialWideBox) },
    uAerialCity: { value: tex.aerialCity ?? tex.aerialWide },
    uSheetBoxes:{value:sheets.map(sheet=>v4(sheet.box))},
    uSheetUVs:{value:sheets.map(sheet=>v4(sheet.uv))},
    uRegionClose:{value:0},
    uCityOn: { value: tex.aerialCity ? 1 : 0 },
    uWoodland: { value: tex.aerialWide },
    uWoodlandBox: { value: v4(tex.aerialWideBox) },
    uWoodlandOn: { value: 0 },
    uTempleGrounds: { value: new THREE.Vector4(kinkaku.x,kinkaku.z,kiyomizu.x,kiyomizu.z) },
    uNormalFar: { value: tex.normalFar },
    uNormalFarBox: { value: v4(tex.normalFarBox) },
    uLocalNormals: { value: localNormals },
    uNormalNearBox: { value: v4(tex.normalNearBox) },
    uRegionalBox: {value:v4(tex.regional?.box??tex.normalFarBox)},
    uRegionalOn: {value:tex.regional?1:0},
    uOuterNormal: {value:tex.outer?.normal??tex.normalFar},
    uOuterPhoto: {value:tex.outer?.photo??tex.aerialWide},
    uOuterBox: {value:v4(tex.outer?.box??tex.normalFarBox)},
    uOuterOn: {value:tex.outer?1:0},
    uOuterFadeStart: {value:-10},
    /** 1 while the regional ground draws Osaka Bay south-west of BAY_HANDOFF (see regional-ground.ts). */
    uBayHandoff: {value:0},
    uKamoMask:{value:tex.aerialWide},
    uKamoBox:{value:new THREE.Vector4(0,0,1,1)},
    uKamoOn:{value:0},
    /** the mown strips of the 大 on Daimonji-yama */
    uStrokes: { value: STROKES.map((s) => new THREE.Vector4(...s)) },
    /** distance field of the streets and railways (see roads.ts) */
    uRoads: { value: null as THREE.Texture | null },
    uRoadBox: { value: new THREE.Vector4(0, 0, 1, 1) },
    uRoadsOn: { value: 0 },
    uRegionRoads:{value:tex.aerialWide},
    uRegionRoadBox:{value:new THREE.Vector4(0,0,1,1)},
    uRegionRoadsOn:{value:0},
  };
  // One set of uniforms per sharper photo: GLSL can't index an array of samplers in a loop.
  const photos = (tex.photos ?? []).map((box) => ({ box: { value: v4(box) }, map: { value: tex.aerialWide }, on: { value: 0 }, raw: { value: 0 } }));
  const photoUniforms = Object.fromEntries(photos.flatMap((u, i) => [[`uPhotoBox${i}`, u.box], [`uPhoto${i}`, u.map], [`uPhotoOn${i}`, u.on], [`uPhotoRaw${i}`, u.raw]]));
  // Composite slot 0 (wide/district) -> slot 2 (mid/higashiyama) -> slot 1 (close/sharedSlot) so live close imagery stays on top.
  const photoOrder = photos.length === 3 ? [0, 2, 1] : photos.map((_, i) => i);
  const material = new THREE.ShaderMaterial({
    uniforms: { ...uniforms, ...photoUniforms },
    vertexShader: /* glsl */ `
      varying vec3 vWorld;
      vec3 unpackLocalNormal(vec2 rg){
        vec2 xz = rg * 2. - 1.;
        return vec3(xz.x, sqrt(max(1e-4, 1. - dot(xz, xz))), xz.y);
      }

      void main(){
        vec4 wp = modelMatrix * vec4(position, 1.);
        vWorld = wp.xyz;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: /* glsl */ `
      ${ENV_GLSL}
      ${SHADOW_GLSL}
      ${VALLEY_MIST_GLSL}
      ${SURFACE_WEATHER_GLSL}
      uniform vec4 uTerrainBounds;
      uniform float uSurveyOn;
      uniform sampler2D uAerialWide;
      uniform vec4 uAerialWideBox;
      uniform sampler2D uAerialCity;
      uniform vec4 uSheetBoxes[${sheets.length}];
      uniform vec4 uSheetUVs[${sheets.length}];
      uniform float uRegionClose;
      uniform float uCityOn;
      uniform sampler2D uWoodland;
      uniform vec4 uWoodlandBox;
      uniform float uWoodlandOn;
      uniform vec4 uTempleGrounds;
      uniform sampler2D uNormalFar;
      uniform vec4 uNormalFarBox;
      uniform highp sampler2DArray uLocalNormals;
      uniform vec4 uNormalNearBox;
      uniform vec4 uRegionalBox;
      uniform float uRegionalOn;
      uniform sampler2D uOuterNormal;
      uniform sampler2D uOuterPhoto;
      uniform vec4 uOuterBox;
      uniform float uOuterOn;
      uniform float uOuterFadeStart;
      uniform float uBayHandoff;
      uniform sampler2D uKamoMask;
      uniform vec4 uKamoBox;
      uniform float uKamoOn;
      ${photos.map((_, i) => `uniform vec4 uPhotoBox${i}; uniform sampler2D uPhoto${i}; uniform float uPhotoOn${i}; uniform float uPhotoRaw${i};`).join('\n')}
      ${ROAD_GLSL}
      ${BUILT_GLSL}
      ${STREET_LAMPS_GLSL}
      uniform vec4 uStrokes[4];
      varying vec3 vWorld;

      vec2 boxUv(vec4 b, vec2 p){ return (p - b.xy) / (b.zw - b.xy); }
      // Sample aerial photo sheets cleanly with explicit screen gradients so anisotropic/mip filtering stays crisp.
      vec4 blockPhotoSample(sampler2D image, vec4 box, vec2 p, vec2 dx, vec2 dy){
        vec2 scale=vec2(1.,-1.)/(box.zw-box.xy);
        vec2 photoUv=boxUv(box,p)*vec2(1.,-1.)+vec2(0.,1.);
        return textureGrad(image,photoUv,dx*scale,dy*scale);
      }
      vec3 blockPhoto(sampler2D image, vec4 box, vec2 p, float fp, vec2 dx, vec2 dy){
        return blockPhotoSample(image,box,p,dx,dy).rgb;
      }
      float segment(vec2 p, vec4 s){
        vec2 ab = s.zw - s.xy;
        return length(p - s.xy - ab * clamp(dot(p - s.xy, ab) / dot(ab, ab), 0., 1.));
      }
      float boxInset(vec4 b, vec2 p){
        vec2 d = min(p - b.xy, b.zw - p);
        return min(d.x, d.y);
      }
      // 0 outside the box, rising to 1 within m metres of the edge
      float inside(vec4 b, vec2 p, float m){
        return smoothstep(0., m, boxInset(b,p));
      }
      // Coherent conifer vs deciduous stand ratio on forested hillsides (only called under seasonal guards).
      float forestEvergreenMask(vec2 p, float elev, float nz){
        float grove = smoothstep(.30, .70, vnoise(p * .004545) * .72 + vnoise(p * .01333) * .28);
        float elevBias = smoothstep(180., 580., elev) * .34;
        float northBias = (1. - smoothstep(-.32, .18, nz)) * .16;
        return clamp(grove * .48 + elevBias + northBias, .06, .94);
      }

      vec3 unpackLocalNormal(vec2 rg){
        vec2 xz = rg * 2. - 1.;
        return vec3(xz.x, sqrt(max(1e-4, 1. - dot(xz, xz))), xz.y);
      }

      void main(){
        vec2 p = vWorld.xz;
        float dist = length(vWorld - cameraPosition);
        vec2 dx = dFdx(p), dy = dFdy(p);
        // ground covered by one pixel, in metres (the longer side of its footprint)
        float fp = max(length(dx), length(dy));
        // Two meshes with different triangulations at sea level fight for depth in thin triangles.
        // Defer discard until after all screen-space derivatives and sunShadow() run.
        bool bayDiscard = uBayHandoff > .5 && p.x < ${BAY_HANDOFF.x}. && p.y > ${BAY_HANDOFF.z}.;
        vec2 riverUv=boxUv(uKamoBox,p);
        vec2 river=texture2D(uKamoMask,riverUv).rg*inside(uKamoBox,p,1.)*uKamoOn;

        // slope from the elevation grids
        vec4 basinSurface = texture2D(uNormalFar, boxUv(uNormalFarBox, p));
        vec4 outerSurface = texture2D(uOuterNormal, boxUv(uOuterBox, p));
        vec3 nf = basinSurface.xyz * 2. - 1.;
        vec3 nn = unpackLocalNormal(texture(uLocalNormals, vec3(boxUv(uNormalNearBox, p), 0.)).rg);
        vec3 no = outerSurface.xyz * 2. - 1.;
        float basin = inside(uNormalFarBox,p,300.);
        nf=mix(nf,mix(no,nf,basin),uOuterOn);
        vec3 n = normalize(mix(nf, nn, inside(uNormalNearBox, p, 300.)));
        float regional = inside(uRegionalBox,p,120.)*uRegionalOn;
        vec3 nr = unpackLocalNormal(texture(uLocalNormals, vec3(boxUv(uRegionalBox, p), 1.)).rg);
        n=normalize(mix(n,nr,regional));
        vec3 geomN = n;

        // aerial photo: the sharper city sheet where we have it
        // Composite front to back. An opaque local sheet completely covers the coarser samples.
        vec3 photo=vec3(0.);
        float remaining=1.,coverage=0.;
        vec2 finePoint=p;
        for(int i=${sheets.length-1};i>=0;i--){
          vec4 box=uSheetBoxes[i],rect=uSheetUVs[i];
          float weight=inside(box,p,160.)*uCityOn;
          if(weight>0.&&remaining>0.){
            vec2 uv=mix(rect.xy,rect.zw,boxUv(box,finePoint)*vec2(1.,-1.)+vec2(0.,1.));
            vec2 scale=(rect.zw-rect.xy)/(box.zw-box.xy)*vec2(1.,-1.);
            photo+=remaining*weight*textureGrad(uAerialCity,uv,dx*scale,dy*scale).rgb;
            coverage=max(coverage,weight);
            remaining*=1.-weight;
          }
        }
        if(remaining>0.){
          float outer=uOuterOn*(1.-inside(uAerialWideBox,p,300.));
          if(outer<1.)photo+=remaining*(1.-outer)*blockPhoto(uAerialWide,uAerialWideBox,p,fp,dx,dy);
          if(outer>0.){
            float mapped=max(uSurveyOn,inside(uOuterBox,p,1000.));
            vec3 background=vec3(.22,.25,.22);
            if(mapped>0.)background=mix(background,blockPhoto(uOuterPhoto,uOuterBox,p,fp,dx,dy),mapped);
            photo+=remaining*outer*background;
          }
        }
        vec2 forestUV = (p - uWoodlandBox.xy) / (uWoodlandBox.zw - uWoodlandBox.xy);
        float mappedForest = texture2D(uWoodland, forestUV).r * uWoodlandOn * inside(uWoodlandBox,p,5.);
        // Gradients are taken above so partially covered close sheets use the same mip levels.
        float detail = 0.;
        vec3 baseLowPhoto = uOuterOn > .5 && inside(uAerialWideBox, p, 300.) < .5
          ? textureGrad(uOuterPhoto, clamp(boxUv(uOuterBox, p) * vec2(1., -1.) + vec2(0., 1.), 0., 1.), vec2(.012, 0.), vec2(0., .012)).rgb
          : textureGrad(uAerialWide, clamp(boxUv(uAerialWideBox, p) * vec2(1., -1.) + vec2(0., 1.), 0., 1.), vec2(.018, 0.), vec2(0., .018)).rgb;
        ${photoOrder.map((i) => `
        if (uPhotoOn${i} > 0.) {
          vec2 pUv${i} = boxUv(uPhotoBox${i}, p);
          bool inBox${i} = all(greaterThan(pUv${i}, vec2(0.))) && all(lessThan(pUv${i}, vec2(1.)));
          if (inBox${i}) {
            float k = uPhotoRaw${i} > .5
              ? smoothstep(0., .10, min(min(pUv${i}.x, 1. - pUv${i}.x), min(pUv${i}.y, 1. - pUv${i}.y)))
              : inside(uPhotoBox${i}, p, 120.) ${i === 0 ? '* (1.-coverage*(1.-uRegionClose))' : ''};
            if (k > 0.) {
              vec4 samplePhoto = blockPhotoSample(uPhoto${i}, uPhotoBox${i}, p, dx, dy);
              if (samplePhoto.a > .02) {
                vec3 sampleRgb = samplePhoto.a < .99 ? clamp(samplePhoto.rgb / samplePhoto.a, 0., 1.) : samplePhoto.rgb;
                if (uPhotoRaw${i} > .5) {
                  vec2 texUv${i} = vec2(pUv${i}.x, 1. - pUv${i}.y);
                  vec4 mapLow${i} = textureGrad(uPhoto${i}, texUv${i}, vec2(.026, 0.), vec2(0., .026));
                  float valid${i} = smoothstep(.82, .99, mapLow${i}.a);
                  vec3 gain${i} = mix(vec3(1.), clamp((baseLowPhoto + .05) / (mapLow${i}.rgb + .05), vec3(.62), vec3(1.56)), valid${i});
                  sampleRgb = clamp(sampleRgb * gain${i}, 0., 1.);
                }
                float w = k * samplePhoto.a;
                photo = mix(photo, sampleRgb, w);
                detail = max(detail, w);
              }
            }
          }
        }`).join('')}

        vec3 surveyPhoto=photo;
        float photoLuma = dot(photo, vec3(.2126, .7152, .0722));
        photo = max(photo - vec3(.006, .007, .009) * smoothstep(.02, .18, photoLuma), vec3(0.));
        // forest: green and dark in the photo. Up close add canopy texture the photo can't resolve.
        float photoGreen = smoothstep(.0, .05, photo.g - max(photo.r, photo.b * .9)) * (1. - smoothstep(.05, .2, dot(photo, vec3(.33))));
        float green = max(photoGreen, mappedForest);
        // mapped woods that the photo shows bare (leafless or autumn imagery) lean further to canopy
        photo = mix(photo, mix(photo, vec3(.068, .165, .062), mix(.6, .35, photoGreen)), mappedForest);
        float near = 1. - smoothstep(600., 3500., dist);
        if (near > 0.){
          // each layer of canopy fades to its average once its blobs shrink below a few pixels
          float k1 = 1. - smoothstep(.2, .45, fp * .22);
          float k2 = 1. - smoothstep(.2, .45, fp * .55);
          vec2 canopyCell=p;
          float c1 = vnoise(canopyCell * .22);
          float c2 = vnoise(canopyCell * .55 + 7.);
          float canopy = mix(.5, c1, k1) * .65 + mix(.5, c2, k2) * .35;
          float synthetic=green*near*mix(1.,.35,detail);
          // kept gentle: stronger contrast read as dark spots all over the hillsides
          photo *= mix(1., .72 + .56 * canopy, synthetic);
          vec2 g = vec2(vnoise(canopyCell * .22 + vec2(.6, 0.)) - c1, vnoise(canopyCell * .22 + vec2(0., .6)) - c1);
          n = normalize(n + vec3(-g.x, 0., -g.y) * .9 * synthetic * k1);
        }

        // photos carry their own midday light: bring them down to something like albedo
        vec3 albedo = photo * .75 * mix(vec3(1.), vec3(.92, 1.08, .94), green);
        float albChroma = max(albedo.r, max(albedo.g, albedo.b)) - min(albedo.r, min(albedo.g, albedo.b));
        float albNeutral = 1. - smoothstep(.025, .095, albChroma);
        float albLuma = dot(albedo, vec3(.2126, .7152, .0722));
        albedo = max(mix(vec3(albLuma), albedo, mix(1.14, 1.0, albNeutral)), vec3(0.));
        // A quiet gravel fringe joins the mapped water to the existing floodplain.
        // Keep islands and the delta: only the actual water mask is cut away.
        float bank=clamp((river.g-river.r)*2.2,0.,.9);
        albedo=mix(albedo,vec3(.24,.22,.17),bank);

        // Aerial roofs and paving contain baked highlights. Compress pale neutral ground
        // locally instead of changing the sky/exposure or decoding sRGB for a second time.
        float garden = max(1. - smoothstep(120.,240.,length(p-uTempleGrounds.xy)),
                           1. - smoothstep(100.,220.,length(p-uTempleGrounds.zw)));
        float chroma = max(albedo.r,max(albedo.g,albedo.b))-min(albedo.r,min(albedo.g,albedo.b));
        float neutral = 1. - smoothstep(.025,.095,chroma);
        float luminance = dot(albedo,vec3(.3,.55,.15));
        albedo = mix(albedo,albedo/(1.+luminance*2.8),neutral*garden);
        // Under the 3D city the photo shows roofs and sunlit paving with their own highlights,
        // which read as snow between the houses. Compress pale, neutral ground toward street and
        // yard tones, hardest where the neighbourhood is densely built.
        float dense = builtAt(p, 40.);
        float urban = smoothstep(.04, .3, dense);
        luminance = dot(albedo,vec3(.3,.55,.15));
        float squeeze = mix(1.8, 3.8, urban);
        albedo = mix(albedo, albedo / (1. + luminance * squeeze) * vec3(1.00, 1.00, .98), neutral);
        float groundNear = 1. - smoothstep(450.,1800.,dist);
        if (groundNear > 0.) {
          // Broad, world-fixed moss / leaf-litter patches; subpixel grain fades to its mean.
          float mossPatch = vnoise(p*.035+vec2(13.,27.));
          float grain = mix(.5,vnoise(p*1.8),1.-smoothstep(.16,.5,fp*1.8));
          float moss = smoothstep(.34,.72,mossPatch)*smoothstep(.55,.95,n.y);
          vec3 earth = vec3(.075,.048,.026)*(.85+.3*grain);
          vec3 floorColor = mix(earth,vec3(.04,.075,.025),moss);
          // Keep the aerial canopy on hillsides; moss/leaf litter belongs on flat forest floors.
          float floorSlope=smoothstep(.9,.985,n.y);
          float forestFloor=1.-smoothstep(80.,240.,dist);
          float cover = clamp(green*.86*floorSlope*forestFloor+garden*(.32+.34*green),0.,.96)*groundNear;
          albedo = mix(albedo,floorColor,cover);
          n = normalize(n+vec3((grain-.5)*.035,0.,(mossPatch-.5)*.045)*cover);
        }

        // Smooth triplanar stratified cliff rock relief on steep Kyoto gorge & mountain walls (Arashiyama Hozukyo,
        // Mt. Atago, Mt. Hiei) so steep slopes show natural sedimentary crags without stretched photo UVs or 45-deg seams.
        float kyotoCliff = (1. - smoothstep(.48, .82, geomN.y)) * (1. - urban) * (1. - smoothstep(10000., 22000., dist));
        if (kyotoCliff > .005) {
          vec3 absKN = abs(geomN);
          float triW = smoothstep(.35, .65, absKN.x / max(absKN.x + absKN.z, 1e-4));
          float kStrata = mix(
            vnoise(vec2(p.x * .028, vWorld.y * .045)),
            vnoise(vec2(p.y * .028, vWorld.y * .045)),
            triW
          );
          float kFineFade = 1. - smoothstep(6., 28., fp);
          float kFine = mix(
            .5,
            mix(
              vnoise(vec2(p.x * .095 + 7.3, vWorld.y * .14 + kStrata * 1.4)),
              vnoise(vec2(p.y * .095 + 7.3, vWorld.y * .14 + kStrata * 1.4)),
              triW
            ),
            kFineFade
          );
          float kCrack = mix(.5, vnoise(vec2((p.x + p.y) * .055 + 2.1, vWorld.y * .022)), kFineFade);
          vec3 kyotoRock = mix(vec3(.135, .132, .122), vec3(.215, .206, .190), kStrata * .6 + kFine * .4);
          kyotoRock *= (.74 + .46 * kFine) * mix(.76, 1.06, smoothstep(.20, .55, kCrack));
          float rockAmt = kyotoCliff * (1. - green * smoothstep(.54, .76, geomN.y) * .68) * .78;
          albedo = mix(albedo, kyotoRock, rockAmt);
          vec3 kTan = normalize(mix(vec3(.80, .60, 0.), vec3(0., .60, .80), triW));
          n = normalize(n + kTan * (((kFine - .5) * .45 + (kCrack - .5) * .32) * rockAmt * kFineFade * .36));
        }

        // the 大 on Daimonji-yama: mown strips of dry grass along the fire beds, readable by day
        float fireBed = 0.;
        if (length(p - uStrokes[0].xy) < 260.) {
          float bedDist = min(min(segment(p, uStrokes[0]), segment(p, uStrokes[1])), min(segment(p, uStrokes[2]), segment(p, uStrokes[3])));
          fireBed = 1. - smoothstep(4.5, 7.5 + fp, bedDist);
          albedo = mix(albedo, vec3(.2, .17, .1) * (.85 + .3 * vnoise(p * .4)), fireBed * .9);
        }

        // ---- streets, from the distance field (roads.ts) ----
        // Edges are drawn over the width of a pixel, so they stay sharp up close and blend into
        // an even tone far away instead of shimmering. Thin markings fade by how much of the
        // pixel they would cover.
        Road rd = roadAt(p);
        float roadCoverage = max(
          uRoadsOn * inside(uRoadBox, p, 30.),
          uRegionRoadsOn * inside(uRegionRoadBox, p, 30.)
        );
        // Cap SDF anti-aliasing width strictly below the 32 m no-road sentinel so oblique far mountain
        // faces (fp > 53 m/px) never trigger false road/avenue asphalt or night-lamp glow.
        float aa = clamp(fp * .6, .12, 14.);
        float onRoad = (1. - smoothstep(-aa, aa, rd.edge)) * roadCoverage;
        float onAve = (1. - smoothstep(-aa, aa, rd.avenue)) * roadCoverage;
        float walk = (1. - smoothstep(-aa, aa, rd.avenue - 3.2)) * (1. - onAve) * roadCoverage;
        // A grazing view can span many metres along a track, but its ballast stays narrow.
        float railAA = clamp(fwidth(rd.rail) * .6, .12, 6.);
        float onRail = (1. - smoothstep(-railAA, railAA, rd.rail)) * roadCoverage;
        float fine = 1. - smoothstep(.6, 2.5, fp);
        // asphalt: subtle aggregate grain, repair wear, dual tire-wear tracks & Japanese amber centerlines
        float patchy = mix(.5, vnoise(p * .07), 1. - smoothstep(4., 12., fp));
        float asphaltGrain = mix(.5, vnoise(p * 1.45), 1. - smoothstep(.18, .65, fp * 1.45));
        float aspCrack = smoothstep(.76, .92, vnoise(p * .28 + 11.4)) * (1. - smoothstep(.5, 2.8, fp));
        vec3 asphalt = vec3(.084, .087, .093) * (.84 + .22 * patchy + .14 * asphaltGrain - .09 * aspCrack);
        asphalt = mix(asphalt, asphalt * 1.22, onAve);
        // markings on the avenues: amber centre line, dashed lane lines, crisp curb edge lines
        float halfW = max(rd.centre - rd.avenue, 1.);
        vec2 e = vec2(1.5, 0.);
        vec2 grad = vec2(roadAt(p + e.xy).centre - roadAt(p - e.xy).centre, roadAt(p + e.yx).centre - roadAt(p - e.yx).centre);
        vec2 along = normalize(vec2(-grad.y, grad.x) + 1e-5);
        // one direction per road (the gradient flips sign across the centre line), snapped to
        // Kyoto's north-south / east-west grid so the phase of dashes and lamps holds through junctions
        if (along.x < 0. || (abs(along.x) < 1e-4 && along.y < 0.)) along = -along;
        if (abs(along.x) > .985) along = vec2(1., 0.);
        else if (abs(along.y) > .985) along = vec2(0., 1.);
        // the distance to the centre line changes evenly across a straight road: where it
        // doesn't (junctions, bends) the lane dashes would scribble, so leave them out
        float straight = smoothstep(.75, .95, length(grad) / 3.);
        float s = dot(p, along);
        // where the road bends sharply (bus terminals, junctions) s sweeps round faster than the
        // ground under the pixel: leave dashes and lamp pools out there
        straight *= 1. - smoothstep(1.6, 3., fwidth(s) / max(fp, .05));
        float laneLocal = fract(rd.centre / 3.4) * 3.4 - 1.7;
        float rutD = (abs(laneLocal) - .76) / .30;
        float tireRut = exp(-(rutD * rutD))
          * step(.45, rd.centre) * step(rd.centre, halfW - .75)
          * straight * onAve * (1. - smoothstep(1.2, 5.5, fp));
        asphalt *= 1. - .15 * tireRut;
        float dashAA = max(.04, fp * .08);
        float dash = smoothstep(.45 - dashAA, .5 + dashAA, fract(s / 10.)) * (1. - smoothstep(.95 - dashAA, 1., fract(s / 10.)));
        float lane = abs(fract(rd.centre / 3.4 + .5) - .5) * 3.4;
        float lineFade = onAve * fine * min(1., .25 / aa) * (1. - smoothstep(.45, 1.5, fp));
        float paintWear = .86 + .14 * asphaltGrain;
        float centreMark = (1. - smoothstep(.13 - aa, .13 + aa, rd.centre)) * lineFade;
        float whiteMark = 0.;
        whiteMark += (1. - smoothstep(.08 - aa, .08 + aa, lane)) * dash * straight * step(2.5, rd.centre) * step(rd.centre, halfW - 2.);
        whiteMark += 1. - smoothstep(.08 - aa, .08 + aa, abs(rd.avenue + .7));
        whiteMark = clamp(whiteMark, 0., 1.) * lineFade;
        float mark = clamp(centreMark + whiteMark, 0., 1.);
        vec3 street = mix(asphalt, vec3(.48, .48, .46) * paintWear, whiteMark);
        street = mix(street, vec3(.60, .35, .052) * paintWear, centreMark);
        vec3 paving = mix(vec3(.27,.26,.24),vec3(.16,.145,.12),garden);
        albedo = mix(albedo, paving * (.9 + .2 * patchy), walk * .85);
        albedo = mix(albedo, street, onRoad * .98);
        // railway ballast
        albedo = mix(albedo, vec3(${RAIL_BALLAST.join(',')}), onRail * .9);
        // ambient occlusion: the ground along walls and in narrow alleys gets little sky
        float contact = builtAt(p, 9.);
        albedo *= 1. - .42 * smoothstep(.06, .62, contact) - .12 * urban;

        float evgCached = -1.;
        if (uAutumn > .001 || uSummer > .001) {
          evgCached = forestEvergreenMask(p, vWorld.y, n.z);
          if (uAutumn > .001) {
            float decGreen = green * (1. - evgCached * .74);
            vec3 autumnHue = mix(vec3(1.58, .62, .32), vec3(1.76, .96, .42), vnoise(p * .009 + 2.7));
            albedo = mix(albedo, albedo * autumnHue, decGreen * uAutumn * .68);
          }
          if (uSummer > .001) {
            albedo = mix(albedo, albedo * mix(vec3(.82, 1.18, .78), vec3(.78, 1.04, .82), evgCached), green * uSummer * .72);
          }
        }
        // Distant mapped woodland takes the seasonal averaged canopy tone as real crowns thin out,
        // leaving fields, rivers, towns, roads, bare summits and the Daimonji fire bed untouched.
        float farForest = smoothstep(.18, .55, mappedForest)
          * (1. - max(max(onRoad, onRail), max(bank, fireBed)))
          * (1. - urban)
          * smoothstep(850., 3400., dist);
        vec3 farCanopyAlb = vec3(0.);
        float farCanopyWeight = 0.;
        if (farForest > .001) {
          if (evgCached < 0.) evgCached = forestEvergreenMask(p, vWorld.y, n.z);
          float patchTone = vnoise(p * .009 + 2.7);
          vec3 conAlb = vec3(.026, .072, .030);
          vec3 decAlb = vec3(.052, .118, .034);
          if (uSpring > .001) decAlb = mix(decAlb, vec3(.092, .115, .052), uSpring * .45);
          if (uSummer > .001) {
            conAlb = mix(conAlb, vec3(.022, .084, .026), uSummer);
            decAlb = mix(decAlb, vec3(.042, .138, .026), uSummer);
          }
          if (uAutumn > .001) {
            conAlb = mix(conAlb, conAlb * vec3(1.04, .97, .88), uAutumn * .25);
            vec3 autDec = mix(vec3(.22, .042, .013), vec3(.34, .148, .023), patchTone);
            decAlb = mix(decAlb, autDec, uAutumn * .72);
          }
          conAlb = mix(conAlb, vec3(.018, .054, .022), uSnow);
          decAlb = mix(decAlb, mix(vec3(.038, .028, .020), vec3(.062, .046, .033), patchTone), uSnow);
          float m1 = mix(.5, vnoise(p * .045 + 3.1), 1. - smoothstep(6., 22., fp));
          float m2 = mix(.5, vnoise(p * .014 + 11.7), 1. - smoothstep(18., 65., fp));
          farCanopyAlb = mix(decAlb, conAlb, evgCached) * (.84 + .32 * (m1 * .55 + m2 * .45));
          farCanopyWeight = farForest * mix(.45, .78, smoothstep(2600., 11000., dist));
          albedo = mix(albedo, farCanopyAlb, farCanopyWeight);
        }
        float snowCurv = 0.;
        float snowCover = 0.;
        float snowSheenCover = 0.;
        if (uSnow > .001) {
          float evgW = evgCached >= 0. ? evgCached : forestEvergreenMask(p, vWorld.y, n.z);
          albedo = mix(albedo, albedo * vec3(.86, .74, .68) + vec3(.018, .014, .012), green * (1. - evgW) * uSnow * .52);
          vec2 curvUv = boxUv(uNormalFarBox, p);
          vec2 curvStep = vec2(2. / 1024., 0.);
          vec3 nL = textureLod(uNormalFar, curvUv - curvStep.xy, 0.).xyz * 2. - 1.;
          vec3 nR = textureLod(uNormalFar, curvUv + curvStep.xy, 0.).xyz * 2. - 1.;
          vec3 nU = textureLod(uNormalFar, curvUv - curvStep.yx, 0.).xyz * 2. - 1.;
          vec3 nD = textureLod(uNormalFar, curvUv + curvStep.yx, 0.).xyz * 2. - 1.;
          snowCurv = clamp(-((nR.x - nL.x) + (nD.z - nU.z)) * 2.2, -1., 1.) * basin;
          snowCover = snowCoverAt(n, vWorld, snowCurv) * (1. - green * evgW * .26 * (1. - smoothstep(.78, .96, n.y)));
          snowCover *= mix(1., mix(.28, .11, evgW), farForest);
          snowSheenCover = snowCover * (1. - farForest * .78);
          albedo = snowMixAlbedo(albedo, vWorld, snowCover);
        }
        // Photorealistic botanical park lawn & grass turf micro-detail (0 extra draw calls)
        float lawnChroma = max(photo.r, max(photo.g, photo.b)) - min(photo.r, min(photo.g, photo.b));
        float sunlitLawn = smoothstep(.010, .085, photo.g - max(photo.r * 1.02, photo.b * 1.08))
                         * smoothstep(.022, .095, lawnChroma)
                         * (1. - smoothstep(.22, .42, dot(photo, vec3(.333))));
        float grassPresence = max(green * .85, sunlitLawn);
        float parkLawnMask = smoothstep(.05, .72, grassPresence)
          * (1. - smoothstep(.01, .05, onRoad))
          * (1. - smoothstep(.01, .05, onRail))
          * smoothstep(.80, .94, n.y)
          * (1. - bank * .85)
          * (1. - fireBed)
          * (1. - smoothstep(450., 1600., dist));
        if (parkLawnMask > .005) {
          float grassMacro = vnoise(p * .045 + vec2(3.7, 9.1));
          float grassSwath = vnoise(p * .017 + vec2(14.3, -5.2));
          float turfPatch = grassMacro * .64 + grassSwath * .36;
          vec3 mossOlive = vec3(.88, .96, .85);
          vec3 sunlitEmerald = vec3(.96, 1.07, .88);
          vec3 cloverEarth = vec3(1.03, .99, .89);
          vec3 lawnTint = turfPatch < .55
            ? mix(mossOlive, sunlitEmerald, turfPatch / .55)
            : mix(sunlitEmerald, cloverEarth, (turfPatch - .55) / .45);
          float turfFineVis = 1. - smoothstep(.18, .85, fp);
          float turfMicroVis = 1. - smoothstep(.07, .36, fp);
          float tuft1 = turfFineVis > .005 ? vnoise(p * 1.65 + vec2(2.3, 5.7)) : .5;
          float tuft2 = turfMicroVis > .005 ? vnoise(p * 4.2 + vec2(11.9, 3.1)) : .5;
          float tuft1X = turfFineVis > .005 ? vnoise(p * 1.65 + vec2(2.65, 5.7)) : tuft1;
          float tuft1Z = turfFineVis > .005 ? vnoise(p * 1.65 + vec2(2.3, 6.05)) : tuft1;
          float tuftGrain = mix(1., .86 + .20 * tuft1 + .10 * tuft2, turfFineVis * .85);
          float dryLawnMask = parkLawnMask * (1. - snowCover * .88);
          albedo *= mix(vec3(1.), lawnTint * tuftGrain, dryLawnMask);
          vec2 turfSlope = vec2(tuft1 - tuft1X, tuft1 - tuft1Z) * (1.15 * turfFineVis)
                         + vec2(tuft2 - .5, grassMacro - .5) * (.32 * turfMicroVis);
          n = normalize(n + vec3(turfSlope.x, 0., turfSlope.y) * (dryLawnMask * .42));
        }
        float sh = sunShadow(vWorld, n);
        float litLift = 1. + .13 * smoothstep(.64, .96, sh) * uSunbreak;
        albedo *= litLift;
        vec3 col = shade(albedo, n, vWorld, sh);
        if (parkLawnMask > .005 && uSunDir.y > -.02 && uCity < .85) {
          vec3 turfViewDelta = cameraPosition - vWorld;
          vec3 viewDir = turfViewDelta / max(length(turfViewDelta), 1e-4);
          float g = clamp(1.0 - max(dot(viewDir, n), 0.0), 0.0, 1.0);
          float g3 = g * g * g;
          float sDot = max(dot(-viewDir, uSunDir), 0.0);
          float sDot3 = sDot * sDot * sDot;
          float grassGrazing = g3 * sDot3;
          float goldenLow = smoothstep(-.02, .08, uSunDir.y) * (1. - smoothstep(.18, .58, uSunDir.y));
          float sheenVis = parkLawnMask * (.28 + .72 * sh) * (1. - snowCover * .92) * (1. - uCity * .85);
          vec3 turfSheenCol = vec3(.82, .78, .42) * min(albedo.g * 2.5, .45);
          col += uSunLight * turfSheenCol * grassGrazing * sheenVis * 0.14 * (.58 + .42 * goldenLow);
        }
        if (uCity > .01) {
          // Compress midday-baked pale concrete/roof glare inside Kyoto basin aerials at night so
          // unlit mid-distance neighbourhoods (Muko, Katsura, Fushimi, Otokuni) read as clean dark earth.
          float basinLuma = dot(albedo, vec3(.2126, .7152, .0722));
          float basinChroma = max(albedo.r, max(albedo.g, albedo.b)) - min(albedo.r, min(albedo.g, albedo.b));
          float paleBasin = (1. - smoothstep(.03, .14, basinChroma)) * smoothstep(.10, .32, basinLuma);
          col *= 1. - .38 * paleBasin * uCity;
        }
        if (uSnow > .001) col = applySnowShading(col, n, vWorld, sh, snowSheenCover);

        vec3 emit = vec3(0.);
        float distantLight = 0.;
        float closeDetail = 0.;
        float nightRoadGate = smoothstep(.16, .62, uCity);
        float nightGroundGate = smoothstep(.18, .66, uCity);
        if (nightRoadGate > .001){
          float coreInset = boxInset(uBuiltBox,p);
          float roadInset = boxInset(uRoadBox,p);
          float core = uRoadsOn*smoothstep(-120.,280.,coreInset);
          float detailed = max(uRoadsOn*smoothstep(-30.,0.,roadInset),
            uRegionRoadsOn*smoothstep(-30.,0.,boxInset(uRegionRoadBox,p)));
          float fpAniso = mix(min(length(dx), length(dy)), fp, .28);
          float resolved = 1. - smoothstep(26., 92., fpAniso);
          closeDetail = detailed * resolved;
          float coreResolved = core * resolved;
          float regionalCrisp = (1. - core) * detailed;
          // street lighting: a dim warm wash on the side streets; on the avenues, pools of
          // light under lamps every 28 m along each kerb (their average from far away)
          float inKerb = max(-rd.avenue, 0.);
          float ph = fract(s / 28.) - .5;
          float pool = exp(-inKerb * inKerb / 14.) * exp(-ph * ph * 40.);
          pool = mix(.3, pool * 1.7, (1. - smoothstep(3., 9., fp)) * straight);
          float roadTex = mix(1.0, .74 + .48 * vnoise(p * .042 + 2.1), regionalCrisp);
          emit += vec3(1., .66, .36) * .036 * (onRoad - onAve * onRoad) * mix(1.0, .82, regionalCrisp);
          emit += vec3(1., .80, .52) * onAve * (.020 + .12 * pool) * roadTex * (1. + mark * .6);
          emit += vec3(1., .85, .66) * walk * (.014 + .06 * pool);
          float halo = smoothstep(700., 3200., dist) * (1. - .42 * smoothstep(6500., 13500., dist));
          float haloScale = mix(7.2, 3.4, regionalCrisp);
          float haloCutLo = mix(9.5, 4.2, regionalCrisp);
          float haloCutHi = mix(19., 9.5, regionalCrisp);
          float haloStrength = mix(.13, .085, regionalCrisp);
          emit += vec3(1., .74, .44) * exp(-max(rd.avenue, 0.) / haloScale) * (1. - smoothstep(haloCutLo, haloCutHi, rd.avenue)) * halo * haloStrength * roadTex;
          distantLight = (1.-basinSurface.a)*basin
            + (1.-outerSurface.a)*(1.-basin)*uOuterOn*inside(uOuterBox,p,120.);
          float hasOverview = smoothstep(.015, .07, distantLight);
          float roadRetain = mix(max(resolved, .62), resolved, hasOverview);
          emit *= max(core, detailed) * roadRetain * nightRoadGate;
          // Crisp zero-dot urban night tapestry across South Kyoto suburbs (anisotropic, energy-conserving)
          if (nightGroundGate > .001) {
            float nonWoods = 1. - smoothstep(.22, .60, mappedForest);
            float overviewGain = mix(.55, 1., smoothstep(500., 2600., dist));
            float dlBase = distantLight > 1e-5 ? pow(distantLight, .82) : 0.;
            float detailedSoft = max(
              uRoadsOn * smoothstep(-240., 80., roadInset),
              uRegionRoadsOn * smoothstep(-240., 80., boxInset(uRegionRoadBox, p))
            );
            float regDamp = mix(1., .22, detailedSoft * resolved * (1. - core));
            float farCoreFill = core * smoothstep(.08, .38, dense) * smoothstep(6800., 10800., dist) * .26;
            float rawOverview = max(dlBase * overviewGain * (1. - coreResolved) * regDamp, farCoreFill) * nonWoods;
            float overview = (1. - exp(-rawOverview * 1.65)) / 1.65 * .62;
            if (overview > .006) {
              float streetMask = clamp(max(onRoad * .55 + onAve * .45, smoothstep(.05, .36, overview)), 0., 1.);
              float avenueBias = clamp(onAve * .85 + overview * .48, 0., 1.);
              vec3 organicGlow = evalStreetLamps(p, dx, dy, streetMask, avenueBias);
              const mat2 R_SUB1 = mat2(.985, -.174, .174, .985);
              const mat2 R_SUB2 = mat2(.174, .985, -.985, .174);
              float midVis = 1. - smoothstep(22., 96., fpAniso);
              float microVis = 1. - smoothstep(10., 52., fpAniso);
              float net = 0.;
              float sparkle = 0.;
              if (midVis > .01) {
                float mA = vnoise((R_SUB1 * p) * .028 + 2.3);
                float mB = vnoise((R_SUB2 * p) * .021 + 7.1);
                float mRibA = (mA - .5) / mix(.042, .095, 1. - midVis);
                float mRibB = (mB - .5) / mix(.048, .105, 1. - midVis);
                net = max(exp(-(mRibA * mRibA)), exp(-(mRibB * mRibB)) * .72) * midVis * .72;
              }
              if (microVis > .01) {
                float cA = vnoise((R_SUB1 * p) * .062 + 1.7);
                float cB = vnoise((R_SUB2 * p) * .088 + 6.9);
                float ribA = (cA - .5) / mix(.048, .11, 1. - microVis);
                float ribB = (cB - .5) / mix(.055, .12, 1. - microVis);
                net = max(net, max(exp(-(ribA * ribA)), exp(-(ribB * ribB)) * .68) * microVis);
                float sRaw = clamp((cA * .52 + cB * .48 - .56) / .38, 0., 1.);
                sparkle = sRaw * sRaw * microVis;
              }
              float baseFill = mix(.15, .055, max(midVis * .7, microVis));
              float duskGroundScale = nightGroundGate * mix(.28, 1., smoothstep(.42, .82, uCity));
              vec3 warmCol = mix(vec3(1.0, .62, .24), vec3(1.0, .86, .58), clamp(net * .6 + overview * .35, 0., 1.));
              vec3 sparkCol = mix(vec3(1.0, .80, .48), vec3(.98, .95, .88), smoothstep(.18, .52, overview));
              vec3 basinGlow = (
                warmCol * (overview * (baseFill + .38 * net))
                + sparkCol * (sparkle * overview * .95)
                + organicGlow * mix(.08, .20, overview) * (.32 + .68 * max(net, sparkle))
              ) * duskGroundScale;
              emit = max(emit, basinGlow);
            }
          }
          emit *= cityLightShimmer(vWorld);
        }
        // a teal ring that pulses around the campus when it is in focus
        if (uHighlight > 0. && uCampusDetail < .5){
          float d = length(p - uCampus);
          float wave = mod(uTime * 40., 160.);
          float r0 = (d - 175.) / 3.5;
          float r1 = (d - 175. - wave) / 6.;
          float ring = exp(-r0 * r0) + .5 * exp(-r1 * r1) * (1. - wave / 160.);
          emit += vec3(.39, .86, .9) * ring * uHighlight * 0.55;
        }
        // Discard after screen derivatives and shadows, so shoreline pixels keep
        // valid derivatives. Physical bridge decks cover the river independently.
        if (river.r > .5 || bayDiscard) discard;
        if(uSurveyOn*uOuterOn>.5){
          // Outside Kyoto's inner aerialWideBox (Osaka, Mt. Ikoma, Nara, Otsu, Joyo), match regional-ground's
          // exact surveyedGroundAlbedo, night glare compression, and organic urban night-light fallback
          // where baked southern-night-lights.bin has zero coverage (western Otsu & Joyo/northern Nara).
          float outerBlend=1.-inside(uAerialWideBox,p,1200.);
          if(outerBlend>0.){
            vec3 baseOuter = surveyedGroundAlbedo(surveyPhoto);
            if(uCity>.01){
              float albLuma=dot(baseOuter,vec3(.2126,.7152,.0722));
              float albChroma=max(baseOuter.r,max(baseOuter.g,baseOuter.b))-min(baseOuter.r,min(baseOuter.g,baseOuter.b));
              float paleGround=(1.-smoothstep(.03,.14,albChroma))*smoothstep(.11,.34,albLuma);
              baseOuter*=1.-.35*paleGround*uCity;
            }
            if (farCanopyWeight > .001) baseOuter = mix(baseOuter, farCanopyAlb, farCanopyWeight);
            vec3 albedoOuter = (uSnow > .001 ? snowMixAlbedo(baseOuter, vWorld, snowCover) : baseOuter) * litLift;
            vec3 outerCol = shade(albedoOuter, n, vWorld, sh);
            if (uSnow > .001) outerCol = applySnowShading(outerCol, n, vWorld, sh, snowSheenCover);
            col = mix(col, outerCol, outerBlend);

            if(nightGroundGate>.001 && distantLight<.06){
              float fallbackGate=outerBlend*(1.-smoothstep(.015,.06,distantLight))*(1.-closeDetail);
              if(fallbackGate>.005){
                vec2 itmD=p-vec2(-29138.,24612.);
                float itmAlong=dot(itmD,vec2(-.706,-.708));
                float itmAcross=dot(itmD,vec2(.708,-.706));
                float airfieldMask=(itmAlong>-1720. && itmAlong<2120. && itmAcross>-180. && itmAcross<680.)?0.:1.;
                float oGreen=smoothstep(.005,.034,surveyPhoto.g-max(surveyPhoto.r,surveyPhoto.b*.92));
                float oLuma=dot(surveyPhoto,vec3(.2126,.7152,.0722));
                float oBaseLuma=dot(baseLowPhoto,vec3(.2126,.7152,.0722));
                float oChroma=max(surveyPhoto.r,max(surveyPhoto.g,surveyPhoto.b))-min(surveyPhoto.r,min(surveyPhoto.g,surveyPhoto.b));
                float oNeutral=1.-smoothstep(.026,.125,oChroma);
                float oWater=smoothstep(.008,.032,surveyPhoto.b-surveyPhoto.r)*(1.-smoothstep(.08,.18,oLuma));
                float oOliveForest=smoothstep(-.004,.016,surveyPhoto.g-surveyPhoto.b*1.02)*(1.-smoothstep(.11,.21,oLuma));
                float oSoil=smoothstep(.026,.085,surveyPhoto.r-surveyPhoto.b)*smoothstep(.010,.048,surveyPhoto.g-surveyPhoto.b);
                float oCanopyClear=1.-smoothstep(.16,.46,mappedForest);
                float oFlatUrban=smoothstep(.968,.994,n.y)*(1.-smoothstep(115.,185.,vWorld.y));
                float oBuilt=(1.-oGreen)*(1.-oOliveForest*.90)*(1.-oWater)*(1.-oSoil*.75)*oCanopyClear
                            *smoothstep(.115,.26,oLuma)*(.22+.78*oNeutral)*oFlatUrban*airfieldMask;
                if(oBuilt>.01){
                  float oDenom=max(oBaseLuma+.045,.045);
                  float oLocalDetail=clamp(abs(oLuma-oBaseLuma)/oDenom,0.,1.);
                  float oBrightCorr=smoothstep(.04,.34,(oLuma-oBaseLuma)/oDenom);
                  float oDarkSt=smoothstep(.07,.36,(oBaseLuma-oLuma)/oDenom)*smoothstep(.09,.20,oBaseLuma);
                  float oPhotoTex=smoothstep(.04,.30,oLocalDetail);
                  float oPhotoCorr=clamp(oBrightCorr+oDarkSt*.65,0.,1.);
                  float oUrban=oBuilt*(.38+.62*max(oPhotoTex,oPhotoCorr));

                  const mat2 R_OA=mat2(.883,-.469,.469,.883);
                  const mat2 R_OB=mat2(.616,.788,-.788,.616);
                  vec2 oRoadWarp=vec2(vnoise(p*.0015+3.1),vnoise(p*.0015-5.7+11.3))-.5;
                  vec2 oWpA=R_OA*(p+oRoadWarp*155.);
                  vec2 oWpB=R_OB*(p-oRoadWarp*125.);
                  float oRA=abs(vnoise(oWpA*.0023+4.7)-.5)/mix(.038,.075,smoothstep(8.,45.,fp));
                  float oRB=abs(vnoise(oWpB*.0034+17.2)-.5)/mix(.042,.082,smoothstep(8.,45.,fp));
                  float oOrganicRoad=clamp(max(exp(-oRA*oRA),exp(-oRB*oRB)*.72),0.,1.)*smoothstep(.22,.66,vnoise(p*.00095+7.3));

                  float oUji=exp(-dot(p-vec2(3880.,12380.),p-vec2(3880.,12380.))/(3800.*3800.));
                  float oOtsu=exp(-dot(p-vec2(10820.,180.),p-vec2(10820.,180.))/(4600.*4600.));
                  float oKusatsu=exp(-dot(p-vec2(17850.,-930.),p-vec2(17850.,-930.))/(5800.*5800.));
                  float oHirakata=exp(-dot(p-vec2(-10910.,19480.),p-vec2(-10910.,19480.))/(6500.*6500.));
                  float oNara=exp(-dot(p-vec2(5520.,35340.),p-vec2(5520.,35340.))/(5500.*5500.));
                  float oOsaka=exp(-dot(p-vec2(-23500.,36500.),p-vec2(-23500.,36500.))/(9500.*9500.));
                  float oHub=max(max(oUji,oOtsu),max(max(oKusatsu,oHirakata),oNara));
                  float oMetro=1.+.42*oOsaka+.26*oHub;

                  vec3 oCol=mix(vec3(1.,.64,.29),vec3(1.,.84,.60),clamp(oPhotoCorr*.48+oOrganicRoad*.34,0.,1.));
                  float oCluster=smoothstep(.26,.76,vnoise(p*.00062+2.1));
                  float oStrength=(.018+.022*oCluster)
                                 +.054*oPhotoCorr
                                 +.034*oOrganicRoad*(.45+.55*oPhotoTex);
                  float oEnergy=(1.-exp(-oStrength*oUrban*oMetro*2.4))/2.4;
                  vec3 fallbackEmit=oCol*oEnergy*nightGroundGate*cityLightShimmer(vWorld);
                  emit=mix(emit,max(emit,fallbackEmit),fallbackGate);
                }
              }
            }
          }
        }
        if (uWetness > .004) {
          col = applySurfaceRainWeather(col, albedo, n, vWorld, sh, snowCover);
        }
        vec3 ground = applyValleyMistEmit(applyHaze(col, emit, vWorld), emit, vWorld);
        float inset = boxInset(uTerrainBounds, p);
        // Soften the map boundary in the distance. Keep the ground under a
        // nearby explorer detailed even at the travel limit.
        float edgeWidth = clamp(dist * .08, 40., 1500.);
        float skyMix = inset < edgeWidth ? smoothstep(0., edgeWidth, inset) : 1.;
        if (uOuterFadeStart >= 0.) {
          float outerAlpha = clamp((uTime - uOuterFadeStart) / .65, 0., 1.);
          if (outerAlpha < .999) {
            float outsideFar = 1. - inside(uAerialWideBox, p, 300.);
            skyMix *= mix(1., outerAlpha, outsideFar);
          }
        }
        if (skyMix < .999) {
          ground = mix(skyBackground(normalize(vWorld - cameraPosition)), ground, skyMix);
        }
        gl_FragColor = vec4(ground, 1.);
      }
    `,
  });
  const { mesh, position, setPositions, patchBox, setDistant } = terrainTiles(pos, segments, material);
  // Shade the aerial imagery only where opaque roofs, trees and roads leave ground
  // visible. At equal depth the overlaid geometry keeps its original priority.
  mesh.renderOrder = 1;
  material.depthFunc = THREE.LessDepth;
  // positions for other viewpoints, worked out ahead of time so switching doesn't stall a frame
  const cache = new Map<string, Float32Array>([[`${center.x},${center.z}`, pos]]);
  let cacheLimit = segments <= 420 ? 2 : 3;
  const trimCache = () => {
    while (cache.size > cacheLimit) cache.delete(cache.keys().next().value!);
  };
  let generation = 0;
  const prepare = (c: { x: number; z: number },anchored=false) => {
    const key = `${anchored?'travel:':''}${c.x},${c.z}`;
    const prepared=cache.get(key)??terrainPositions(hf,c,segments,channel,anchored);
    cache.delete(key);cache.set(key,prepared);
    trimCache();
    return prepared;
  };
  const recenter = (c: { x: number; z: number },anchored=false) => {
    generation++;
    activeCenter={...c};activeAnchored=anchored;
    // Keep one GPU attribute while switching equal-sized terrain grids.
    setPositions(prepare(c,anchored));
  };
  const recenterAsync = async (c: { x: number; z: number }, onReady: () => void,anchored=true) => {
    const request = ++generation, target = { x: c.x, z: c.z }, key = `${anchored?'travel:':''}${target.x},${target.z}`;
    const prepared = cache.get(key) ?? await terrainPositionsAsync(hf, target, segments, channel,
      () => request === generation, (elapsed = 0) => yieldFrameWork(elapsed), anchored);
    if (!prepared || request !== generation) return;
    activeCenter = target;activeAnchored=anchored;
    cache.delete(key);cache.set(key,prepared);
    trimCache();
    setPositions(prepared);onReady();
  };
  const cancelRecenter = () => { generation++; prefetchGen++; };
  let prefetchGen = 0;
  /** Warm the CPU position cache for an upcoming viewpoint without altering the live mesh or active recenter. */
  const prefetchAsync = async (c: { x: number; z: number }, anchored = false) => {
    const target = { x: c.x, z: c.z }, key = `${anchored?'travel:':''}${target.x},${target.z}`;
    if (cache.has(key)) return;
    const request = ++prefetchGen, startChannel = channel;
    const prepared = await terrainPositionsAsync(hf, target, segments, startChannel,
      () => request === prefetchGen && channel === startChannel, (elapsed = 0) => yieldFrameWork(elapsed), anchored);
    if (!prepared || request !== prefetchGen || channel !== startChannel) return;
    cache.delete(key);cache.set(key,prepared);
    trimCache();
  };
  const setCacheLimit = (limit: number) => {
    cacheLimit = Math.max(1, Math.round(limit));
    trimCache();
  };
  let currentAerialWide = tex.aerialWide;
  /** Upgrade the wide mountain photo and retarget every placeholder uniform before disposing the previous texture. */
  const setAerialWide = (next: THREE.Texture) => {
    const prev = currentAerialWide;
    if (prev === next) return;
    currentAerialWide = next;
    uniforms.uAerialWide.value = next;
    if (uniforms.uAerialCity.value === prev) uniforms.uAerialCity.value = next;
    if (uniforms.uWoodland.value === prev) uniforms.uWoodland.value = next;
    if (uniforms.uOuterPhoto.value === prev) uniforms.uOuterPhoto.value = next;
    if (uniforms.uKamoMask.value === prev) uniforms.uKamoMask.value = next;
    if (uniforms.uRegionRoads.value === prev) uniforms.uRegionRoads.value = next;
    for (const p of photos) if (p.map.value === prev) p.map.value = next;
    prev.dispose();
  };
  /** Upgrade the basin aerial atlas in place while keeping the compiled sheet count intact. */
  const setAerialCity = (next: THREE.Texture, nextSheets?: BasinSheet[]) => {
    const prev = uniforms.uAerialCity.value;
    if (prev === next) return;
    if (nextSheets && nextSheets.length === sheets.length) {
      for (let i = 0; i < nextSheets.length; i++) {
        uniforms.uSheetBoxes.value[i].set(...nextSheets[i].box);
        uniforms.uSheetUVs.value[i].set(...nextSheets[i].uv);
      }
    }
    uniforms.uAerialCity.value = next;
    uniforms.uCityOn.value = 1;
    if (prev && prev !== currentAerialWide) prev.dispose();
  };
  /** Upgrade the outer Kansai basin photo and dispose the replaced texture. */
  const setOuterPhoto = (next: THREE.Texture) => {
    const prev = uniforms.uOuterPhoto.value;
    if (prev === next) return;
    uniforms.uOuterPhoto.value = next;
    uniforms.uOuterOn.value = 1;
    if (prev && prev !== currentAerialWide) prev.dispose();
  };
  /** Attach the streamed outer Kansai DEM normal + aerial photo, expanding terrain bounds with a smooth fade-in. */
  const setOuterLayer = (normal: THREE.Texture, photo: THREE.Texture, box: Box, fadeStart = -10) => {
    const prevNormal = uniforms.uOuterNormal.value;
    const prevPhoto = uniforms.uOuterPhoto.value;
    uniforms.uOuterNormal.value = normal;
    uniforms.uOuterPhoto.value = photo;
    uniforms.uOuterBox.value.set(...box);
    uniforms.uOuterOn.value = 1;
    uniforms.uOuterFadeStart.value = fadeStart;
    uniforms.uTerrainBounds.value.set(...hf.bounds);
    cache.clear();
    if (prevNormal && prevNormal !== tex.normalFar && prevNormal !== normal) prevNormal.dispose();
    if (prevPhoto && prevPhoto !== currentAerialWide && prevPhoto !== photo) prevPhoto.dispose();
  };
  /** Attach or upgrade the woodland coverage texture and dispose any previous non-placeholder map. */
  const setWoodland = (texture: THREE.Texture, box: Box) => {
    const prev = uniforms.uWoodland.value;
    uniforms.uWoodland.value = texture;
    uniforms.uWoodlandBox.value.set(...box);
    uniforms.uWoodlandOn.value = 1;
    if (prev && prev !== currentAerialWide && prev !== texture) prev.dispose();
  };
  const invalidateCache = () => {
    uniforms.uTerrainBounds.value.set(...hf.bounds);
    cache.clear();
  };
  /** Show the sharper photo for tex.photos[i]. */
  const setPhoto = (i: number, photo: THREE.Texture|null,box?:Box,raw=false) => {
    photos[i].map.value = photo??currentAerialWide;
    photos[i].on.value = photo?1:0;
    photos[i].raw.value = photo && raw ? 1 : 0;
    if(box)photos[i].box.value.set(...box);
  };
  const setChannel=(next:KamoChannel,mask:THREE.Texture)=>{
    const hadChannel = channel !== undefined;
    channel=next;uniforms.uKamoMask.value=mask;uniforms.uKamoBox.value.set(...next.box);uniforms.uKamoOn.value=1;
    cache.clear();
    // Patch only vertices inside the channel box instead of rebuilding the entire 330k-vertex grid.
    patchBox(next.box, (x, z, currentY) => next.bed(x, z, hadChannel ? hf.height(x, z) : currentY));
    const key = `${activeAnchored?'travel:':''}${activeCenter.x},${activeCenter.z}`;
    cache.set(key, position.array as Float32Array);
  };
  const getRegionalNormal = () => ({
    normal: currentRegionalNormal,
    box: uniforms.uRegionalBox.value.clone(),
    on: uniforms.uRegionalOn.value,
  });
  const setRegionalNormal = (normal: THREE.Texture | null, box?: Box | THREE.Vector4, on = normal ? 1 : 0) => {
    currentRegionalNormal = normal;
    const prev = uniforms.uLocalNormals.value;
    const next = packLocalNormals(tex.normalNear, normal ?? undefined);
    uniforms.uLocalNormals.value = next;
    if (box) {
      if (Array.isArray(box)) uniforms.uRegionalBox.value.set(box[0], box[1], box[2], box[3]);
      else uniforms.uRegionalBox.value.copy(box);
    }
    uniforms.uRegionalOn.value = on;
    if (prev !== next) prev.dispose();
  };
  return { mesh, position, setDistant, uniforms, recenter, recenterAsync, prefetchAsync, cancelRecenter, prepare, setCacheLimit, setPhoto, setAerialWide, setAerialCity, setOuterPhoto, setOuterLayer, setWoodland, invalidateCache, setChannel, getRegionalNormal, setRegionalNormal };
}
