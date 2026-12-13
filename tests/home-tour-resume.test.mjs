import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// A tour resumed from sessionStorage fires onOpenChange inside connectHeroTour(); every binding its
// hooks touch synchronously must already be initialised, or startHome dies with a TDZ ReferenceError.
test('home.ts declares demo before connecting the site tour', () => {
  const src = readFileSync(new URL('../src/scripts/hero/home.ts', import.meta.url), 'utf8');
  const decl = src.indexOf("let demo: ReturnType<SceneDriver['createHero']>");
  const connect = src.indexOf('connectHeroTour({');
  assert.ok(decl > 0 && connect > 0, 'markers not found');
  assert.ok(decl < connect, 'demo must be declared before connectHeroTour()');
});
