/**
 * Zero-draw-call procedural Japanese left-hand-traffic night highway light rivers
 * (warm-white / LED headlights + ruby-red taillights) for nationwide MVT road decks.
 *
 * Uses existing MVT ribbon coordinates `(across, along, halfW)` and `fwRib` derivatives
 * computed in uniform control flow inside `nationwide-city.ts`.
 * Zero `dFdx`/`dFdy`, zero `discard`, zero `pow(negative)`, zero extra draw calls or VRAM.
 */

export const NATIONWIDE_HIGHWAY_TRAFFIC_GLSL = /* glsl */ `
/**
 * Evaluate a single Japanese left-hand-traffic lane of moving vehicles.
 * - dLat: signed lateral offset from lane centerline (metres)
 * - uTravel: co-moving longitudinal coordinate (metres; increases in direction of travel)
 * - spacing: average vehicle spacing along the lane (metres)
 * - laneSeed: deterministic seed separating adjacent lanes
 * - density: 0..1 vehicle occupancy probability
 * - fwRib: screen-space derivative of (across, along) in metres/pixel
 * - wetBoost: 1.0 dry .. ~1.55 rain-soaked reflection amplification
 */
vec3 evalHighwayTrafficLane(
  float dLat,
  float uTravel,
  float spacing,
  float laneSeed,
  float density,
  vec2 fwRib,
  float wetBoost
) {
  float absLat = abs(dLat);
  float latCut = max(2.2, fwRib.x * 2.5);
  if (absLat > latCut) return vec3(0.0);

  // Smooth Nyquist transition: individual cars close up -> continuous silky light river from high altitude
  float blurY = smoothstep(2.2, 11.0, fwRib.y);
  float latSigma = max(0.28, fwRib.x * 0.72);
  float latGain = clamp(0.28 / latSigma, 0.08, 1.0);
  float laneLine = exp(-(dLat * dLat) / (latSigma * latSigma * 1.9)) * latGain;

  vec3 col = vec3(0.0);

  if (blurY < 0.995) {
    float baseCell = floor(uTravel / spacing);
    float localPos = (fract(uTravel / spacing) - 0.5) * spacing;
    // Dual-lamp lateral pair (+/-0.62 m) merges smoothly into a single point as pixel footprint grows
    float pairSep = mix(0.62, 0.0, smoothstep(0.28, 1.15, fwRib.x));
    float dLampL = dLat - pairSep;
    float dLampR = dLat + pairSep;
    float rX = max(0.20, fwRib.x * 0.75);
    float rY = max(0.42, fwRib.y * 0.82);
    float pointGain = clamp((0.20 * 0.42) / (rX * rY), 0.03, 1.0);
    float latPair = (exp(-(dLampL * dLampL) / (rX * rX * 1.6)) + exp(-(dLampR * dLampR) / (rX * rX * 1.6))) * 0.5;
    latPair = mix(latPair, exp(-(dLat * dLat) / (rX * rX * 1.6)), smoothstep(0.35, 1.2, fwRib.x));
    float latConeF = exp(-(dLat * dLat) / (1.35 * 1.35));
    float latConeR = exp(-(dLat * dLat) / (1.15 * 1.15));

    // Evaluate 3-cell neighborhood (ci = -1, 0, +1) so forward headlight beams and wet taillight
    // trails cross cell boundaries seamlessly with zero hard-chopping.
    for (int ci = -1; ci <= 1; ci++) {
      float cellId = baseCell + float(ci);
      float h0 = hash12(vec2(cellId + laneSeed * 131.0, laneSeed * 17.3));
      if (h0 < 1.0 - density) continue;
      float h1 = hash12(vec2(cellId * 1.73 + 5.1, laneSeed * 29.7));
      // Organic longitudinal spacing jitter so vehicles form natural traffic platoons
      float jitter = (h1 - 0.5) * spacing * 0.40;
      float dFwd = localPos - float(ci) * spacing - jitter;
      if (dFwd < -12.0 || dFwd > 18.0) continue;

      // Headlights at front (+1.8 m) + warm asphalt forward beam cone (+1.8 m .. +10.5 m)
      float dHead = dFwd - 1.8;
      float headCore = exp(-(dHead * dHead) / (rY * rY * 1.8)) * latPair * pointGain;
      float fwdCone = step(0.0, dHead) * exp(-dHead / (4.8 * wetBoost)) * latConeF;

      // Taillights at rear (-1.8 m) + ruby-red asphalt trail (-1.8 m .. -6.5 m)
      float dTail = dFwd + 1.8;
      float tailCore = exp(-(dTail * dTail) / (rY * rY * 1.8)) * latPair * pointGain;
      float revCone = step(0.0, -dTail) * exp(dTail / (3.1 * wetBoost)) * latConeR;

      vec3 headHue = mix(vec3(1.0, 0.88, 0.68), vec3(0.95, 0.98, 1.0), smoothstep(0.35, 0.85, h1));
      vec3 tailHue = vec3(1.0, 0.09, 0.045);

      col += (headHue * (headCore * 0.72 + fwdCone * 0.095 * wetBoost)
            + tailHue * (tailCore * 0.62 + revCone * 0.078 * wetBoost)) * (1.0 - blurY);
    }
  }

  // High-altitude Nyquist-safe silky highway light river (energy-conserved continuous warm-gold + ruby flow)
  if (blurY > 0.005) {
    float flowWave = 0.62 + 0.38 * vnoise(vec2(uTravel * 0.018, laneSeed * 7.3));
    vec3 riverHue = mix(vec3(1.0, 0.42, 0.16), vec3(1.0, 0.84, 0.58), smoothstep(0.35, 0.75, flowWave));
    col += riverHue * (laneLine * density * flowWave * 0.14 * wetBoost * blurY);
  }

  return col;
}

/**
 * Evaluate nationwide Japanese left-hand-traffic night highway light rivers on MVT road decks.
 * +across is right of +along (matching nationwide-city.ts crosswalk stop-bar convention):
 * - Left carriageway (across < 0) moves in +along direction (u = along - uTime * v)
 * - Right carriageway (across > 0) moves in -along direction (u = -along - uTime * v)
 */
vec3 evalNationwideHighwayTraffic(
  float across,
  float along,
  float halfW,
  vec2 fwRib,
  float camDist,
  float wetness
) {
  if (halfW < 3.8 || camDist > 7600.0) return vec3(0.0);

  float arterialMask = smoothstep(3.8, 5.2, halfW);
  float distFade = 1.0 - smoothstep(2600.0, 7400.0, camDist);
  float strength = arterialMask * distFade;
  if (strength <= 0.004) return vec3(0.0);

  float wetBoost = 1.0 + 0.55 * clamp(wetness, 0.0, 1.0);
  float side = across < 0.0 ? -1.0 : 1.0;
  // Left carriageway (-across) travels +along; right carriageway (+across) travels -along
  float signedAlong = side < 0.0 ? along : -along;
  float absAcross = abs(across);
  float roadSeed = floor(halfW * 2.0) + (side < 0.0 ? 1.0 : 4.0);

  vec3 emit = vec3(0.0);
  if (halfW >= 6.5) {
    // 4-to-6-lane expressway / major urban arterial: fast inner lane + steady outer lane
    float innerCenter = halfW >= 9.5 ? 2.15 : 1.65;
    float outerCenter = halfW >= 9.5 ? 5.15 : 4.10;
    emit += evalHighwayTrafficLane(absAcross - innerCenter, signedAlong - uTime * 19.5, 42.0, roadSeed + 0.1, 0.62, fwRib, wetBoost);
    emit += evalHighwayTrafficLane(absAcross - outerCenter, signedAlong - uTime * 13.5, 34.0, roadSeed + 1.7, 0.56, fwRib, wetBoost);
  } else {
    // 2-to-4-lane surface trunk avenue: 1 lane per direction
    float laneCenter = clamp(halfW * 0.42, 1.35, 2.35);
    emit += evalHighwayTrafficLane(absAcross - laneCenter, signedAlong - uTime * 11.5, 38.0, roadSeed + 0.4, 0.48, fwRib, wetBoost);
  }

  return emit * strength;
}
`;
