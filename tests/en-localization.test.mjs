import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');
const CJK = /[\u3040-\u309F\u30A0-\u30FF\u4E00-\u9FFF]/;

test('HeroIntro English flavor and ready pools contain no Japanese characters', () => {
  const src = read('src/components/HeroIntro.astro');
  const enFlavorBlock = src.match(/const flavorPhrases[\s\S]*?=\s*en\s*\?\s*\[([\s\S]*?)\]\s*:\s*\[/)?.[1];
  assert.ok(enFlavorBlock, 'expected English flavorPhrases block');
  assert.doesNotMatch(enFlavorBlock, CJK, 'HeroIntro English flavorPhrases must contain zero Japanese/CJK text');

  const enReadyBlock = src.match(/const readyPhrases\s*=\s*en\s*\?\s*\[([\s\S]*?)\]\s*:\s*\[/)?.[1];
  assert.ok(enReadyBlock, 'expected English readyPhrases block');
  assert.doesNotMatch(enReadyBlock, CJK, 'HeroIntro English readyPhrases must contain zero Japanese/CJK text');
});

test('KyotoHero credit and English phase labels provide clean English text', () => {
  const hero = read('src/components/KyotoHero.astro');
  const creditLine = hero.match(/<p class="credit">([\s\S]*?)<\/p>/)?.[1];
  assert.ok(creditLine);
  assert.match(creditLine, /en\s*\?\s*'Terrain & aerials:/);

  const home = read('src/scripts/hero/home.ts');
  assert.match(home, /'Blue hour'/);
  assert.match(home, /'Magic hour'/);
});

test('MapSources, SiteFooter, and KyotoHero align GSI, PLATEAU, JAXA HRLULC, BSC5, and JMA credits across both languages', () => {
  const src = read('src/components/MapSources.astro');
  assert.match(src, /plateauCitiesEn:\s*Record<string,\s*string>/);
  assert.doesNotMatch(src, /<p>データソース：/);
  assert.doesNotMatch(src, /兵庫県「全域数値地形図」<\/a>・/);
  assert.doesNotMatch(src, /<a href="https:\/\/www\.todaiji\.or\.jp\/information\/daibutsuden\/">東大寺大仏殿<\/a>/);
  assert.doesNotMatch(src, /2025年大阪・関西万博会場 3D都市モデル（国土交通省都市局・Project PLATEAU）<\/a>\s*\{en/);
  assert.match(src, /JAXA High-Resolution Land-Use and Land-Cover Map/);
  assert.match(src, /Japan Meteorological Agency/);

  const footer = read('src/components/SiteFooter.astro');
  assert.match(footer, /JAXA High-Resolution Land-Use and Land-Cover Map/);
  assert.match(footer, /Japan Meteorological Agency/);
  assert.match(footer, /Yale Bright Star Catalogue/);
  assert.match(footer, /local\('\/map-sources\/'\)/);

  const hero = read('src/components/KyotoHero.astro');
  assert.match(hero, /JAXA HRLULC/);
  assert.match(hero, /Yale BSC5 & JMA/);
});

test('KyotoHero English quality select options and descriptions contain no Japanese characters', () => {
  const hero = read('src/components/KyotoHero.astro');
  const qualityBlock = hero.match(/<div class="sky-quality"[\s\S]*?<\/div>/)?.[0];
  assert.ok(qualityBlock, 'expected .sky-quality control block');

  const enLabel = qualityBlock.match(/data-quality-label>\{en \? '([^']+)' : '[^']+'\}/)?.[1];
  assert.ok(enLabel, 'expected English quality label');
  assert.doesNotMatch(enLabel, CJK);

  const enAria = qualityBlock.match(/aria-label=\{en \? '([^']+)' : '[^']+'\}/)?.[1];
  assert.ok(enAria, 'expected English quality aria-label');
  assert.doesNotMatch(enAria, CJK);

  const optionMatches = [
    ...qualityBlock.matchAll(
      /<option value="([^"]+)" data-desc=\{en \? '([^']+)' : '[^']+'\}>\{en \? '([^']+)' : '[^']+'\}<\/option>/g,
    ),
  ];
  assert.deepEqual(
    optionMatches.map((m) => m[1]),
    ['auto', 'lowest', 'low', 'medium', 'high', 'ultra'],
    'expected all 6 quality levels in order',
  );
  for (const [, value, enDesc, enText] of optionMatches) {
    assert.ok(enDesc.trim().length > 0, `expected non-empty English data-desc for ${value}`);
    assert.ok(enText.trim().length > 0, `expected non-empty English option label for ${value}`);
    assert.doesNotMatch(enDesc, CJK, `English data-desc for ${value} must contain zero Japanese/CJK text`);
    assert.doesNotMatch(enText, CJK, `English option label for ${value} must contain zero Japanese/CJK text`);
  }
});
