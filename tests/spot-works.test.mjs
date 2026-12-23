import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SPOTS } from '../src/data/spots.ts';
import { MAP_PLACES } from '../src/data/kansai-outings.ts';
import { EXTRA_LANDMARKS } from '../src/scripts/hero/views.ts';
import { toLocal } from '../src/scripts/hero/geo.ts';
import {
  buildSpotWorksHref,
  findNearestVerifiedSpotWorks,
  resolveHeroReturnHref,
} from '../src/scripts/hero/spot-works.ts';

function spotLocal(id) {
  const found =
    SPOTS.find((s) => s.id === id) ??
    MAP_PLACES.find((p) => p.id === id) ??
    EXTRA_LANDMARKS.find((m) => m.id === id);
  assert.ok(found, `Expected known spot ${id}`);
  return toLocal(found.lat, found.lon);
}

const REAL_TRIPS = [
  {
    spot: 'kuas',
    title: '太秦キャンパスの春',
    href: '/trips/kuas-uzumasa/',
    src: '/photos/kuas/01.jpg',
    alt: '太秦キャンパス',
    credit: '© Member / KUAS Photography Club',
    sample: false,
    photoCount: 8,
    photos: [{ src: '/photos/kuas/01.jpg', alt: '太秦キャンパス', credit: '© Member' }],
  },
  {
    spot: 'kameoka',
    title: '亀岡キャンパスの桜',
    href: '/trips/kameoka-campus-spring/',
    src: '/photos/kameoka/01.jpg',
    alt: '亀岡キャンパスの桜',
    credit: '© Member / KUAS Photography Club',
    sample: false,
    photoCount: 11,
  },
  {
    spot: 'arashiyama',
    title: '嵯峨野（嵐山・広沢池・大覚寺）',
    href: '/trips/spots/arashiyama/',
    src: '/photos/arashiyama/01.jpg',
    alt: '嵐山の風景',
    credit: '© Member / KUAS Photography Club',
    sample: false,
    photos: [
      { src: '/photos/arashiyama/01.jpg', alt: '渡月橋', credit: '© Member' },
      { src: '/photos/arashiyama/02.jpg', alt: '竹林', credit: '© Member' },
    ],
  },
  {
    spot: 'kiyomizu',
    title: '清水寺',
    href: '/trips/kiyomizu-higashiyama/',
    sample: false,
    photoCount: 6,
  },
  {
    spot: 'kiyomizu',
    title: '清水寺・京都写真ミュージアム・円山公園',
    href: '/trips/kiyomizu-maruyama/',
    sample: false,
    photoCount: 9,
  },
  {
    spot: 'nara-park',
    title: '奈良公園・若草山',
    href: '/trips/nara-park-wakakusa/',
    sample: false,
    photoCount: 5,
  },
  {
    spot: 'usj',
    title: '大阪スナップ（USJ・あべのハルカス）',
    href: '/trips/spots/usj/',
    sample: false,
    photoCount: 4,
  },
];

test('findNearestVerifiedSpotWorks matches real published spots within 650 m across SPOTS, MAP_PLACES, and EXTRA_LANDMARKS', () => {
  for (const spotId of ['kuas', 'kameoka', 'arashiyama', 'kiyomizu', 'nara-park', 'usj']) {
    const pos = spotLocal(spotId);
    const match = findNearestVerifiedSpotWorks(pos.x + 120, pos.z - 90, REAL_TRIPS);
    assert.ok(match, `Expected verified match near ${spotId}`);
    assert.equal(match.spotId, spotId);
    assert.ok(Math.abs(match.distM - 150) < 1e-6);
  }

  // Single dedicated trip prefers its dedicated trip href.
  const kameoka = spotLocal('kameoka');
  const kameokaMatch = findNearestVerifiedSpotWorks(kameoka.x, kameoka.z, REAL_TRIPS);
  assert.ok(kameokaMatch);
  assert.equal(kameokaMatch.distM, 0);
  assert.equal(kameokaMatch.totalPhotos, 11);
  assert.equal(kameokaMatch.primaryHref, '/trips/kameoka-campus-spring/');
  assert.equal(kameokaMatch.trips.length, 1);

  // Single trip without photoCount falls back to photos.length.
  const arashiyama = spotLocal('arashiyama');
  const arashiyamaMatch = findNearestVerifiedSpotWorks(arashiyama.x, arashiyama.z, REAL_TRIPS);
  assert.ok(arashiyamaMatch);
  assert.equal(arashiyamaMatch.totalPhotos, 2);
  assert.equal(arashiyamaMatch.primaryHref, '/trips/spots/arashiyama/');

  // Multiple trips at the same spot group together, sum totalPhotos, and link to /trips/spots/<spotId>/.
  const kiyomizu = spotLocal('kiyomizu');
  const kiyomizuMatch = findNearestVerifiedSpotWorks(kiyomizu.x, kiyomizu.z, REAL_TRIPS);
  assert.ok(kiyomizuMatch);
  assert.equal(kiyomizuMatch.ja, '清水寺');
  assert.equal(kiyomizuMatch.en, 'Kiyomizu-dera');
  assert.equal(kiyomizuMatch.totalPhotos, 15);
  assert.equal(kiyomizuMatch.primaryHref, '/trips/spots/kiyomizu/');
  assert.equal(kiyomizuMatch.trips.length, 2);
});

test('findNearestVerifiedSpotWorks strictly excludes sample entries, empty-photo entries, and unsafe hrefs', () => {
  const tower = spotLocal('tower');
  const gion = spotLocal('gion');
  const kuas = spotLocal('kuas');

  const mixedTrips = [
    {
      spot: 'tower',
      title: '京都タワーの活動記録',
      href: '/trips/spots/tower/',
      sample: true,
      photoCount: 12,
      photos: [{ src: '/photos/samples/01.jpg', alt: 'sample', credit: 'sample' }],
    },
    {
      spot: 'gion',
      title: '祇園（写真準備中）',
      href: '/trips/gion-empty/',
      sample: false,
      photoCount: 0,
      photos: [],
    },
    {
      spot: 'gion',
      title: '祇園（photos未設定）',
      href: '/trips/gion-none/',
      sample: false,
    },
    {
      spot: 'kuas',
      title: '不正URL',
      href: 'javascript:alert(1)',
      sample: false,
      photoCount: 5,
    },
    {
      spot: 'kuas',
      title: 'サンプル混在',
      href: '/trips/kuas-sample/',
      sample: true,
      photoCount: 99,
    },
    {
      spot: 'kuas',
      title: '太秦キャンパスの記録',
      href: '/trips/kuas-real/',
      sample: false,
      photoCount: 3,
    },
  ];

  assert.equal(findNearestVerifiedSpotWorks(tower.x, tower.z, mixedTrips), null);
  assert.equal(findNearestVerifiedSpotWorks(gion.x, gion.z, mixedTrips), null);

  const kuasMatch = findNearestVerifiedSpotWorks(kuas.x, kuas.z, mixedTrips);
  assert.ok(kuasMatch);
  assert.equal(kuasMatch.totalPhotos, 3);
  assert.equal(kuasMatch.trips.length, 1);
  assert.equal(kuasMatch.primaryHref, '/trips/kuas-real/');
});

test('findNearestVerifiedSpotWorks returns null beyond maxRadiusM, at unrecorded spots, or on non-finite coordinates', () => {
  const kameoka = spotLocal('kameoka');
  assert.ok(findNearestVerifiedSpotWorks(kameoka.x + 650, kameoka.z, REAL_TRIPS, 650));
  assert.equal(findNearestVerifiedSpotWorks(kameoka.x + 651, kameoka.z, REAL_TRIPS, 650), null);

  const sonobe = spotLocal('sonobe');
  assert.equal(findNearestVerifiedSpotWorks(sonobe.x, sonobe.z, REAL_TRIPS), null);

  assert.equal(findNearestVerifiedSpotWorks(NaN, 0, REAL_TRIPS), null);
  assert.equal(findNearestVerifiedSpotWorks(0, Infinity, REAL_TRIPS), null);
  assert.equal(findNearestVerifiedSpotWorks(kameoka.x, kameoka.z, REAL_TRIPS, -10), null);
  assert.equal(findNearestVerifiedSpotWorks(kameoka.x, kameoka.z, []), null);
});

test('buildSpotWorksHref and resolveHeroReturnHref round-trip free-camera poses in JA and EN', () => {
  const freeHash = '#v=free&fp=123.4,85.2,-456.7&fb=120.5&fk=-14.2&d=2026-11-20&t=402&s=autumn';

  const jaHref = buildSpotWorksHref('/trips/kameoka-campus-spring/', freeHash, 'ja');
  assert.ok(jaHref.startsWith('/trips/kameoka-campus-spring/?from='));
  assert.ok(!jaHref.includes('lang=en'));
  const jaSearch = new URL(jaHref, 'https://example.invalid').search;
  assert.equal(resolveHeroReturnHref(jaSearch), `/${freeHash}`);

  const enHref = buildSpotWorksHref('/trips/spots/kiyomizu/?filter=all#top', freeHash, 'en');
  const enUrl = new URL(enHref, 'https://example.invalid');
  assert.equal(enUrl.pathname, '/trips/spots/kiyomizu/');
  assert.equal(enUrl.searchParams.get('filter'), 'all');
  assert.equal(enUrl.searchParams.get('lang'), 'en');
  assert.equal(enUrl.hash, '#top');
  assert.equal(resolveHeroReturnHref(enUrl.search), `/en/${freeHash}`);

  // Standard panorama / campus share hashes round-trip cleanly too.
  const campusHash = '#v=campus&y=42.5&p=-12&z=1.3&t=298&s=spring';
  const campusHref = buildSpotWorksHref('/trips/kuas-uzumasa/', campusHash, 'ja');
  assert.equal(
    resolveHeroReturnHref(new URL(campusHref, 'https://example.invalid').search),
    `/${campusHash}`,
  );
});

test('buildSpotWorksHref and resolveHeroReturnHref reject unsafe or malformed inputs', () => {
  const validHash = '#v=shogunzuka&t=480&s=autumn';

  // buildSpotWorksHref refuses non-/trips paths and external/malicious targets.
  assert.equal(buildSpotWorksHref('https://evil.com/trips/x/', validHash), 'https://evil.com/trips/x/');
  assert.equal(buildSpotWorksHref('//evil.com/trips/x/', validHash), '//evil.com/trips/x/');
  assert.equal(buildSpotWorksHref('/trips/../admin/', validHash), '/trips/../admin/');
  assert.equal(buildSpotWorksHref('/gallery/', validHash), '/gallery/');
  assert.equal(buildSpotWorksHref('javascript:alert(1)', validHash), 'javascript:alert(1)');

  // buildSpotWorksHref refuses invalid/missing hashes.
  assert.equal(buildSpotWorksHref('/trips/kameoka/', null), '/trips/kameoka/');
  assert.equal(buildSpotWorksHref('/trips/kameoka/', undefined), '/trips/kameoka/');
  assert.equal(buildSpotWorksHref('/trips/kameoka/', '#main'), '/trips/kameoka/');
  assert.equal(buildSpotWorksHref('/trips/kameoka/', '#v=nonexistent'), '/trips/kameoka/');
  assert.equal(buildSpotWorksHref('/trips/kameoka/', 'javascript:alert(1)'), '/trips/kameoka/');

  // resolveHeroReturnHref rejects XSS / open-redirect / malformed ?from values.
  assert.equal(resolveHeroReturnHref('?from=javascript:alert(1)'), '/');
  assert.equal(resolveHeroReturnHref('?from=https://evil.com'), '/');
  assert.equal(resolveHeroReturnHref('?from=https://evil.com/#v=shogunzuka'), '/');
  assert.equal(resolveHeroReturnHref('?from=//evil.com/#v=shogunzuka'), '/');
  assert.equal(resolveHeroReturnHref('?from=%23v%3Dnonexistent'), '/');
  assert.equal(resolveHeroReturnHref('?from=%23v%3Dfree%26fp%3DNaN,0,0'), '/');
  assert.equal(resolveHeroReturnHref('?from=%23v%3Dfree%26fp%3D99999999,0,0'), '/');
  assert.equal(resolveHeroReturnHref(''), '/');
  assert.equal(resolveHeroReturnHref('?lang=en'), '/');
  assert.equal(resolveHeroReturnHref('?from=javascript:alert(1)', '/en/'), '/en/');

  // Arbitrary unknown query parameters or malicious lang values are sanitized out.
  assert.equal(
    resolveHeroReturnHref('?from=%23v%3Dshogunzuka%26evil%3D%3Cscript%3E&lang=https://evil.com'),
    '/#v=shogunzuka',
  );
});

test('trip and spot Astro pages wire data-hero-return with static SSR fallback hrefs', () => {
  const spotPage = readFileSync(join(process.cwd(), 'src/pages/trips/spots/[spot].astro'), 'utf8');
  assert.match(spotPage, /<a\b[^>]*href="\/"[^>]*data-hero-return/);
  assert.match(spotPage, /resolveHeroReturnHref/);

  const slugPage = readFileSync(join(process.cwd(), 'src/pages/trips/[slug].astro'), 'utf8');
  assert.match(slugPage, /<a\b[^>]*href="\/"[^>]*data-hero-return[^>]*hidden/);
  assert.match(slugPage, /resolveHeroReturnHref/);
});
