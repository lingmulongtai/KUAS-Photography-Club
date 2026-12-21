import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { parse } from 'yaml';
import { SPOTS } from '../src/data/spots.ts';
import { EXTRA_LANDMARKS, HERO_SPOT_GROUPS, NATIONWIDE_VIEW_GROUPS, PANORAMA_VIEWS, REGIONAL_PLACES } from '../src/scripts/hero/views.ts';

const output = resolve(process.argv[2] ?? 'dist/client');
const html = [];
function walk(dir) {
  for (const item of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, item.name);
    if (item.isDirectory()) walk(path);
    else if (item.name.endsWith('.html')) html.push([relative(output, path).replaceAll('\\', '/'), readFileSync(path, 'utf8')]);
  }
}
walk(output);
assert.ok(html.length > 20, 'A complete prerendered site is required');
const byPath = new Map(html);
for (const spot of SPOTS) assert.ok(byPath.has(`trips/spots/${spot.id}/index.html`), `Missing map spot record page: ${spot.id}`);
for (const path of ['index.html','en/index.html']) {
  const source=byPath.get(path);
  assert.deepEqual([...source.matchAll(/<button\b[^>]*data-view="([^"]+)"/g)].map(m=>m[1]),PANORAMA_VIEWS, `Scenic view menu: ${path}`);
  assert.equal([...source.matchAll(/data-demo="hero"/g)].length,1,`Missing shared landscape: ${path}`);
  assert.doesNotMatch(source,/href="(?:\/en)?\/kansai\/"|kansai-engine\//,`Separate map exposed on ${path}`);
  const prefix=path.startsWith('en/')?'en/':'';
  const redirect=byPath.get(prefix+'kansai/index.html');
  assert.ok(redirect?.includes('content="0;url=/'+prefix+'"'),`Old map route must lead back to ${path}`);
  const select=source.match(/<select\b[^>]*id="hero-spot"[^>]*>([\s\S]*?)<\/select>/)?.[1];
  assert.ok(select, `Missing map spot selector: ${path}`);
  const actualSpotValues = [...select.matchAll(/<option\b[^>]*value="([^"]+)"/g)].map(m=>m[1]);
  const expectedGrouped = HERO_SPOT_GROUPS.flatMap(g=>g.options.map(i=>i.value));
  const expectedAll = [...SPOTS.map(s=>s.id),...REGIONAL_PLACES.map(p=>'region-'+p.id),...EXTRA_LANDMARKS.map(m=>m.id),...NATIONWIDE_VIEW_GROUPS.flatMap(g=>g.views)];
  assert.deepEqual(actualSpotValues, expectedGrouped, `Grouped map spot order mismatch: ${path}`);
  assert.deepEqual([...actualSpotValues].sort(), [...expectedAll].sort(), `Unreachable map spot: ${path}`);
}
for (const route of ['index.html', 'about/index.html', 'join/index.html', 'schedule/index.html', 'trips/index.html',
  'gallery/index.html', 'activities/index.html', 'en/gallery/index.html', 'en/activities/index.html',
  'contact/index.html', 'guidelines/index.html', 'guidelines/en/index.html', 'learn/index.html',
  'learn/editing/index.html', 'en/learn/editing/index.html',
  'en/index.html', 'en/about/index.html', 'en/join/index.html', 'en/schedule/index.html', 'en/trips/index.html', 'en/contact/index.html']) {
  assert.ok(byPath.has(route), `Missing public route ${route}`);
}
const sampleSlugs = readdirSync('src/content/trips').filter(file => {
  const data = parse(readFileSync(join('src/content/trips', file), 'utf8').split('---')[1]);
  return data.sample || data.draft;
}).map(file => file.replace(/\.md$/, ''));
for (const slug of sampleSlugs) assert.ok(!existsSync(join(output, 'trips', slug, 'index.html')), `Sample route published: ${slug}`);
for (const [path, source] of html) {
  assert.ok(!/名前を入れてください|ここは仮の文章です|実際の手続きに合わせて|55名|55人|月に2回|月2回/.test(source), `Unverified copy: ${path}`);
  for (const slug of sampleSlugs) assert.ok(!source.includes(`/trips/${slug}/`), `Sample link or payload in ${path}: ${slug}`);
  const labelledErrorDemo = path === '404.html' && source.includes('学習用図解');
  if (!/^(en\/)?learn\//.test(path) && !labelledErrorDemo) assert.ok(!source.includes('/photos/samples/'), `Learning-only illustration exposed as public photography: ${path}`);
  // Verify every local HTML navigation target, including language switches.
  for (const match of source.matchAll(/\shref="(\/[^"?#]*)[^"\s]*"/g)) {
    const href = decodeURIComponent(match[1]);
    if (/\.[a-z0-9]+$/i.test(href)) continue;
    assert.ok(existsSync(join(output, href, 'index.html')), `Broken local page in ${path}: ${href}`);
  }
}
for (const path of ['schedule/index.html', 'en/schedule/index.html']) {
  const source = byPath.get(path);
  assert.ok(source.includes('2026-10-23'), `Missing confirmed cancellation: ${path}`);
  assert.ok(!/<li[^>]*data-date="2026-(?:10-(?:24|30|31)|11-(?:14|20|28))"/.test(source), `Sample event published: ${path}`);
  assert.ok(!/k-meeting[^>]*data-date="2026-10-23"/.test(source), `Cancelled meeting generated: ${path}`);
}
for (const id of ['ar', 'de', 'es', 'fr', 'hi', 'id', 'ko', 'pt', 'zh-CN']) {
  assert.ok(!existsSync(join(output, 'guidelines', id, 'index.html')), `Historical translation published: ${id}`);
}
assert.match(byPath.get('en/join/index.html'), /JPY 1,000/);
assert.match(byPath.get('join/index.html'), /1,000円/);
assert.match(byPath.get('en/join/index.html'), /chat alone does not complete membership/);
for (const path of ['index.html', 'en/index.html']) {
  const source = byPath.get(path);
  const section = source.match(/<section\b[^>]*aria-labelledby="insta-title"[^>]*>([\s\S]*?)<\/section>/)?.[1];
  assert.ok(section, `Missing Instagram section: ${path}`);
  const iframe = section.match(/<iframe\b[^>]*>/)?.[0];
  assert.ok(iframe, `Missing official Instagram embed: ${path}`);
  assert.match(iframe, /src="https:\/\/www\.instagram\.com\/kuas_photographyclub\/embed\/"/);
  assert.match(iframe, /loading="lazy"/);
  assert.match(iframe, path.startsWith('en/') ? /title="[^"]*Instagram profile and posts"/ : /title="[^"]*プロフィールと投稿"/);
  // The profile remains reachable when Instagram or scripts are blocked.
  assert.match(section.replace(/<iframe\b[\s\S]*?<\/iframe>/g, ''), /<a\b[^>]*href="https:\/\/www\.instagram\.com\/kuas_photographyclub"/);
}
for (const path of ['about/index.html', 'en/about/index.html']) {
  const source = byPath.get(path);
  const timeline = source.match(/<ol class="timeline"[^>]*>([\s\S]*?)<\/ol>/)?.[1];
  assert.ok(timeline, `Missing chronology: ${path}`);
  assert.equal([...timeline.matchAll(/<li(?:\s|>)/g)].length, 6, `Missing milestone: ${path}`);
  assert.deepEqual([...timeline.matchAll(/<time\s+datetime="([^"]+)"/g)].map((m) => m[1]),
    ['2025-05', '2026-04', '2026-07-12', '2026-08-08', '2026-10-24'], `Milestone dates: ${path}`);
  assert.doesNotMatch(source, /運営の役職|<iframe\b/, `About contains obsolete roles or an embed: ${path}`);
  assert.equal([...source.matchAll(/<figure class="print print-\d/g)].length, 3, `Collage needs three prints: ${path}`);
  assert.match(source, /<nav class="toc"[^>]*data-about-toc/, `Missing page contents: ${path}`);
  assert.match(source, /class="ticket-stub"[^>]*href="https:\/\/www\.instagram\.com\/kuas_photographyclub"|href="https:\/\/www\.instagram\.com\/kuas_photographyclub"[^>]*class="ticket-stub"/, `Missing meeting ticket: ${path}`);
  assert.match(source, /href="https:\/\/www\.instagram\.com\/kuas_photographyclub"/);
}
for (const [path, source] of html) {
  if (/^(?:en\/)?admin\//.test(path)) continue;
  for (const profile of source.matchAll(/https:\/\/www\.instagram\.com\/([\w.]+)\b/gi)) {
    assert.equal(profile[1], 'kuas_photographyclub', `Non-club Instagram profile in ${path}`);
  }
}
console.log(`Public output verified: ${html.length} HTML files, ${sampleSlugs.length} sample trip routes excluded, local links intact.`);

// SEO checks run with the existing public-content verification gate.
await import('./verify-seo-build.mjs');
