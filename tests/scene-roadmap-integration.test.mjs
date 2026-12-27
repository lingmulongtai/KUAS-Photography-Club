import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const ROOT = process.cwd();
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('scene.ts integrates Tracks A-G and Bonuses #1-#3 cleanly', () => {
  const scene = read('src/scripts/hero/scene.ts');

  // Track A: pure navigation planner, AbortController cancellation, non-recursive preload continuation, destination event
  assert.match(scene, /planNationwideFlyTo/, 'scene.ts must use planNationwideFlyTo');
  assert.match(scene, /beginNavAbort/, 'scene.ts must create per-navigation AbortController');
  assert.match(scene, /abortActiveNav/, 'scene.ts must abort superseded navigations');
  assert.match(scene, /alreadyPreloaded\s*=\s*false/, 'flyTo must accept alreadyPreloaded flag to avoid 25-60 km recursion');
  assert.match(scene, /hero:destination-visible/, 'scene.ts must dispatch hero:destination-visible on arrival');

  // Track B: submitted-frame & GPU memory telemetry hook
  assert.match(scene, /__HERO_TELEMETRY__/, 'scene.ts must wire window.__HERO_TELEMETRY__');
  assert.match(scene, /estimateObjectGpuBytes/, 'scene.ts must wire deduplicated GPU byte accounting');
  assert.match(scene, /getMemorySnapshot/, 'scene.ts must expose getMemorySnapshot on telemetry hook');

  // Track C: online network recovery, Kansai return drain, no unneeded regional init on non-Kansai jumps
  assert.match(scene, /window\.addEventListener\('online',\s*onNetworkOnline\)/, 'scene.ts must reconnect nationwide loaders on online event');
  assert.match(scene, /nationwide\.city\.drainForKansai\(\)/, 'scene.ts must drain nationwide city tiles & colliders on Kansai return');
  assert.match(scene, /if \(inKansaiPt\) warmRegionalOnInteract\?\.\(\)/, 'flyToWorldPoint must avoid warming regional Kansai outside Kansai');

  // Track D + Bonus #3: curved eagle & airliner streaming focus, mid-flight jump continuity, unloaded DEM safety, Haneda colliders
  assert.match(scene, /computeEagleStreamFocus/, 'scene.ts must pass curved eagle streaming focus');
  assert.match(scene, /computeAirlinerStreamFocus/, 'scene.ts must pass predictive airliner streaming focus');
  assert.match(scene, /computeResumedEagleSpawn/, 'scene.ts must support resuming eagle flight after map jump');
  assert.match(scene, /computeResumedAirlinerSpawn/, 'scene.ts must support resuming airliner flight after map jump');
  assert.match(scene, /sampleSafeElevation/, 'scene.ts must classify loaded vs unloaded DEM elevation');
  assert.match(scene, /resolveAirportLedgerElevation/, 'scene.ts must fall back to airport ledger elevation when DEM is unloaded');
  assert.match(scene, /createNationwideAirports\(env,\s*\{\s*collider(?::\s*buildingCollider)?,\s*sampleGround:\s*sampleUnifiedGround/s, 'scene.ts must wire airport colliders and safe ground sampler');
  assert.match(scene, /\{\s*groundLoaded:\s*isGroundLoaded\s*\}/, 'scene.ts must pass groundLoaded check into eagle/airliner flight controllers');

  // Track F: May alpine snowline, fresh-green audio profile, nationwide living audio sync
  assert.match(scene, /setAlpineSnowLine\(alpineSnowlineM\(season,\s*month\)\)/, 'scene.ts must apply seasonal/May alpine snowline');
  assert.match(scene, /audioSeasonProfile\(season,\s*lastJstMonth\)/, 'scene.ts must use audioSeasonProfile for May fresh-green audio');
  assert.match(scene, /sampleAudioSources\(camera\.position\.x,\s*camera\.position\.z,\s*true\)/, 'scene.ts must feed nationwide living audio sources when sound is ON');
  assert.match(scene, /sampleNationwideParkWoodlandFn/, 'scene.ts must wire nationwide park woodland sampler outside Kansai');

  // Track G: world position getter for post-flight club works CTA
  assert.match(scene, /getWorldPosition\(\)/, 'scene.ts must expose getWorldPosition for nearby club works lookup');
});

test('home.ts and KyotoHero.astro integrate Track G CTA, Track D.1 atlas flight continuity, and Track E responsive quality', () => {
  const home = read('src/scripts/hero/home.ts');
  const astro = read('src/components/KyotoHero.astro');

  // Track G
  assert.match(home, /findNearestVerifiedSpotWorks/, 'home.ts must query verified published club works');
  assert.match(home, /buildSpotWorksHref/, 'home.ts must append validated ?from=#v=... return links');
  assert.match(astro, /data-spot-works-cta/, 'KyotoHero.astro must render non-intrusive spot-works CTA');
  assert.match(astro, /data-spot-works-link/, 'KyotoHero.astro must render spot-works link');
  assert.doesNotMatch(
    astro.slice(astro.indexOf('data-spot-works-cta'), astro.indexOf('data-spot-works-cta') + 700),
    /<img\b/i,
    'spot-works CTA must not eagerly preload thumbnail images',
  );

  // Track E responsive safeguards
  assert.match(astro, /@media \(max-width: 360px\)/, 'KyotoHero.astro must guard narrow 320-360px viewports');
  assert.match(astro, /@media \(max-height: (?:460|500)px\)/, 'KyotoHero.astro must guard short landscape viewports');
});
