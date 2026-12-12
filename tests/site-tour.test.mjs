import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  SITE_TOUR_SEEN_KEY,
  SITE_TOUR_SESSION_KEY,
  SITE_TOUR_STEPS,
  SITE_TOUR_TOTAL_STEPS,
  clearTourSession,
  computeAnchoredPlacement,
  finishTourState,
  formatTourProgress,
  isHeroTourStep,
  parseTourState,
  readTourSession,
  resolveAvailableStep,
  serializeTourState,
  shouldDockBottomSheet,
  skipTourState,
  stepNextIndex,
  stepPrevIndex,
  tourJoinUrl,
  tourPageFromPath,
  tourStepUrl,
  tourUrlForPage,
  writeTourSession,
} from '../src/scripts/site-tour.ts';

function memoryStorage() {
  const store = new Map();
  return {
    getItem(k) {
      return store.has(k) ? store.get(k) : null;
    },
    setItem(k, v) {
      store.set(k, String(v));
    },
    removeItem(k) {
      store.delete(k);
    },
  };
}

test('step catalog defines 7 ordered steps with ja and en copy', () => {
  assert.equal(SITE_TOUR_TOTAL_STEPS, 7);
  assert.deepEqual(
    SITE_TOUR_STEPS.map((s) => s.id),
    ['map', 'explore', 'activity', 'gallery', 'activities', 'instagram', 'join'],
  );
  assert.deepEqual(
    SITE_TOUR_STEPS.map((s) => s.page),
    ['home', 'home', 'home', 'gallery', 'activities', 'home', 'home'],
  );
  for (let i = 0; i < SITE_TOUR_STEPS.length; i++) {
    const step = SITE_TOUR_STEPS[i];
    assert.equal(step.index, i);
    assert.equal(step.number, i + 1);
    assert.equal(formatTourProgress(i), `${i + 1} / 7`);
    assert.ok(step.copy.ja.title.length > 0);
    assert.ok(step.copy.ja.body.length > 0);
    assert.ok(step.copy.ja.live.length > 0);
    assert.ok(step.copy.en.title.length > 0);
    assert.ok(step.copy.en.body.length > 0);
    assert.ok(step.copy.en.live.length > 0);
  }
  assert.equal(isHeroTourStep(0), true);
  assert.equal(isHeroTourStep(1), true);
  for (let i = 2; i < SITE_TOUR_STEPS.length; i++) {
    assert.equal(isHeroTourStep(i), false);
  }
});

test('next and back transitions walk cleanly across 0..6 and stop at bounds', () => {
  const forward = [];
  let cur = 0;
  while (cur !== null) {
    forward.push(cur);
    cur = stepNextIndex(cur);
  }
  assert.deepEqual(forward, [0, 1, 2, 3, 4, 5, 6]);

  const backward = [];
  cur = 6;
  while (cur !== null) {
    backward.push(cur);
    cur = stepPrevIndex(cur);
  }
  assert.deepEqual(backward, [6, 5, 4, 3, 2, 1, 0]);
});

test('per-language URLs map home, gallery, activities and join for ja and en', () => {
  assert.equal(tourUrlForPage('home', 'ja'), '/');
  assert.equal(tourUrlForPage('gallery', 'ja'), '/gallery/');
  assert.equal(tourUrlForPage('activities', 'ja'), '/activities/');
  assert.equal(tourJoinUrl('ja'), '/join/');

  assert.equal(tourUrlForPage('home', 'en'), '/en/');
  assert.equal(tourUrlForPage('gallery', 'en'), '/en/gallery/');
  assert.equal(tourUrlForPage('activities', 'en'), '/en/activities/');
  assert.equal(tourJoinUrl('en'), '/en/join/');

  assert.equal(tourStepUrl(3, 'ja'), '/gallery/');
  assert.equal(tourStepUrl(3, 'en'), '/en/gallery/');
  assert.equal(tourStepUrl(4, 'ja'), '/activities/');
  assert.equal(tourStepUrl(4, 'en'), '/en/activities/');
  assert.equal(tourStepUrl(5, 'en'), '/en/');

  assert.equal(tourPageFromPath('/'), 'home');
  assert.equal(tourPageFromPath('/en/'), 'home');
  assert.equal(tourPageFromPath('/gallery/'), 'gallery');
  assert.equal(tourPageFromPath('/en/gallery'), 'gallery');
  assert.equal(tourPageFromPath('/activities/'), 'activities');
  assert.equal(tourPageFromPath('/en/activities/'), 'activities');
  assert.equal(tourPageFromPath('/about/'), null);
});

test('missing target skips automatically in forward and backward directions', () => {
  // Missing #activity on home skips step 3 (index 2) and navigates directly to step 4 (gallery).
  const skipForward = resolveAvailableStep(2, 'next', 'home', 'ja', (step) => step.id !== 'activity');
  assert.deepEqual(skipForward, { kind: 'navigate', stepIndex: 3, url: '/gallery/' });

  // On /en/ gallery if .gw-wall is missing, skip straight to /en/activities/.
  const skipEnGallery = resolveAvailableStep(3, 'next', 'gallery', 'en', () => false);
  assert.deepEqual(skipEnGallery, { kind: 'navigate', stepIndex: 4, url: '/en/activities/' });

  // Missing #instagram on home skips step 6 (index 5) and shows step 7 (join) when CTA exists.
  const skipToJoin = resolveAvailableStep(5, 'next', 'home', 'ja', (step) => step.id === 'join');
  assert.deepEqual(skipToJoin, { kind: 'show', stepIndex: 6 });

  // Going back from step 7 when #instagram is missing navigates back to step 5 (/activities/).
  const skipBackward = resolveAvailableStep(5, 'back', 'home', 'en', (step) => step.id !== 'instagram');
  assert.deepEqual(skipBackward, { kind: 'navigate', stepIndex: 4, url: '/en/activities/' });

  // Missing last target returns done.
  const allMissing = resolveAvailableStep(6, 'next', 'home', 'ja', () => false);
  assert.deepEqual(allMissing, { kind: 'done' });
});

test('session persistence, skip and finish clear sessionStorage and mark seen flag', () => {
  const session = memoryStorage();
  const local = memoryStorage();

  writeTourSession({ stepIndex: 3, lang: 'en', direction: 'next' }, session);
  assert.deepEqual(readTourSession(session), { stepIndex: 3, lang: 'en', direction: 'next' });
  assert.equal(parseTourState(serializeTourState({ stepIndex: 4, lang: 'ja' }))?.stepIndex, 4);
  assert.equal(parseTourState('{"stepIndex":99,"lang":"ja"}'), null);
  assert.equal(parseTourState('not-json'), null);

  skipTourState(session, local);
  assert.equal(session.getItem(SITE_TOUR_SESSION_KEY), null);
  assert.equal(readTourSession(session), null);
  assert.equal(local.getItem(SITE_TOUR_SEEN_KEY), '1');

  const session2 = memoryStorage();
  const local2 = memoryStorage();
  writeTourSession({ stepIndex: 6, lang: 'ja' }, session2);
  finishTourState(session2, local2);
  assert.equal(session2.getItem(SITE_TOUR_SESSION_KEY), null);
  assert.equal(local2.getItem(SITE_TOUR_SEEN_KEY), '1');

  writeTourSession({ stepIndex: 2, lang: 'ja' }, session2);
  clearTourSession(session2);
  assert.equal(readTourSession(session2), null);
});

test('anchored placement stays inside viewport across 1440, 1024, 768, 390 and 320 widths', () => {
  assert.equal(shouldDockBottomSheet(599), true);
  assert.equal(shouldDockBottomSheet(390), true);
  assert.equal(shouldDockBottomSheet(320), true);
  assert.equal(shouldDockBottomSheet(600), false);
  assert.equal(shouldDockBottomSheet(768), false);

  const viewports = [
    { width: 1440, height: 900 },
    { width: 1024, height: 768 },
    { width: 768, height: 1024 },
    { width: 390, height: 844 },
    { width: 320, height: 568 },
  ];

  for (const vp of viewports) {
    const bubble = { width: Math.min(360, vp.width - 24), height: 200 };
    const headerCta = computeAnchoredPlacement(
      vp,
      bubble,
      { left: vp.width - 160, top: 14, width: 140, height: 42 },
      { mode: 'header-cta', headerBottom: 72 },
    );
    assert.ok(headerCta.left >= 12 && headerCta.left + bubble.width <= vp.width - 12, `${vp.width}x${vp.height} cta x`);
    assert.ok(headerCta.top >= 12 && headerCta.top + bubble.height <= vp.height - 12, `${vp.width}x${vp.height} cta y`);
    assert.equal(headerCta.docked, vp.width < 600);

    // Tall section filling viewport (like gallery grid or reel).
    const tall = computeAnchoredPlacement(
      vp,
      bubble,
      { left: 24, top: 72, width: vp.width - 48, height: 1200 },
      { mode: 'above-or-below', headerBottom: 72 },
    );
    assert.ok(tall.left >= 12 && tall.left + bubble.width <= vp.width - 12, `${vp.width}x${vp.height} tall x`);
    assert.ok(tall.top >= 12 && tall.top + bubble.height <= vp.height - 12, `${vp.width}x${vp.height} tall y`);
    assert.equal(tall.docked, vp.width < 600);
  }
});
