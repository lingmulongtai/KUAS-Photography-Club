import test from 'node:test';
import assert from 'node:assert/strict';
import { isViewInCore, openingPriorities, planViewStreaming } from '../src/scripts/hero/opening-priority.ts';
import { VIEWS } from '../src/scripts/hero/views.ts';

test('Shogunzuka defers behind-camera Yamashina/Biwa to interaction and distant south/otokuni to after-open', () => {
  const p = openingPriorities(VIEWS.shogunzuka);
  assert.equal(p.yamashina, 'onInteract');
  assert.equal(p.yamashinaBasin, 'onInteract');
  assert.equal(p.eastBackdrop, 'onInteract');
  assert.equal(p.biwa, 'onInteract');
  assert.equal(p.south, 'afterOpen');
  assert.equal(p.otokuni, 'afterOpen');
  assert.equal(p.otokuniTennozan, 'afterOpen');
});

test('Kameoka Terrace defers all off-frustum Kyoto basin surrounding layers to interaction', () => {
  const p = openingPriorities(VIEWS.kameokaTerrace);
  assert.deepEqual(p, {
    south: 'onInteract',
    yamashina: 'onInteract',
    yamashinaBasin: 'onInteract',
    otokuni: 'onInteract',
    otokuniTennozan: 'onInteract',
    eastBackdrop: 'onInteract',
    biwa: 'onInteract',
  });
});

test('Tennozan loads foreground southern and Otokuni surveys before open while deferring distant Yamashina', () => {
  const p = openingPriorities(VIEWS.tennozan);
  assert.equal(p.south, 'opening');
  assert.equal(p.otokuni, 'opening');
  assert.equal(p.otokuniTennozan, 'opening');
  assert.equal(p.biwa, 'opening');
  assert.equal(p.yamashina, 'afterOpen');
  assert.equal(p.yamashinaBasin, 'afterOpen');
  assert.equal(p.eastBackdrop, 'afterOpen');
});

test('Daimonji loads immediate Yamashina foreground before open and defers distant south/otokuni and behind-camera Biwa', () => {
  const p = openingPriorities(VIEWS.daimonji);
  assert.equal(p.yamashina, 'opening');
  assert.equal(p.yamashinaBasin, 'opening');
  assert.equal(p.eastBackdrop, 'opening');
  assert.equal(p.biwa, 'onInteract');
  assert.equal(p.south, 'afterOpen');
  assert.equal(p.otokuni, 'afterOpen');
  assert.equal(p.otokuniTennozan, 'afterOpen');
});

test('Atago keeps visible Lake Biwa in opening while deferring distant cross-basin resident surveys', () => {
  const p = openingPriorities(VIEWS.atago);
  assert.equal(p.biwa, 'opening');
  assert.equal(p.south, 'afterOpen');
  assert.equal(p.yamashina, 'afterOpen');
  assert.equal(p.otokuni, 'afterOpen');
});

test('planViewStreaming promotes basinTransport and visible midground surveys ahead of off-axis districts', () => {
  assert.equal(isViewInCore(VIEWS.shogunzuka.eye), true);
  assert.equal(isViewInCore(VIEWS.tennozan.eye), false);
  assert.equal(isViewInCore(VIEWS.kameokaTerrace.eye), false);

  const tennozanPlan = planViewStreaming(VIEWS.tennozan, 'tennozan');
  const byKey = new Map(tennozanPlan.map((e) => [e.key, e]));
  assert.equal(byKey.get('basinTransport')?.priority, -2, 'Tennozan promotes basinTransport mid-band roads/lamps to -2');
  assert.equal(byKey.get('south')?.priority, -1, 'Tennozan promotes visible south resident buildings to -1');
  assert.equal(byKey.get('otokuni')?.priority, -1, 'Tennozan promotes visible otokuni resident buildings to -1');
  assert.equal(byKey.get('otokuniTennozan')?.priority, 4, 'otokuniTennozan is deferred while region-tennozan already covers it');
  assert.ok((byKey.get('yamashina')?.priority ?? 0) >= 3, 'distant Yamashina stays deferred behind Tennozan foreground & midground');

  // Ordering puts basinTransport first, then visible south/otokuni before distant Yamashina
  const idx = (k) => tennozanPlan.findIndex((e) => e.key === k);
  assert.ok(idx('basinTransport') < idx('south'));
  assert.ok(idx('south') < idx('yamashina'));
  assert.ok(idx('otokuni') < idx('yamashina'));

  // When viewing from outside Tennozan (e.g. Shogunzuka), otokuniTennozan keeps its normal tier
  const shogunPlan = planViewStreaming(VIEWS.shogunzuka, null);
  const sMap = new Map(shogunPlan.map((e) => [e.key, e]));
  assert.equal(sMap.get('yamashina')?.priority, 5, 'Shogunzuka keeps behind-camera Yamashina at lowest priority');
  assert.ok((sMap.get('basinTransport')?.priority ?? 9) <= 0, 'Shogunzuka keeps in-cone basinTransport ahead of distant districts');
});
