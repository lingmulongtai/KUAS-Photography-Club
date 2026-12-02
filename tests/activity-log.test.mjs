import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { activityLog, ACTIVITY_KIND_LABEL } from '../src/data/activity-log.ts';

const tripsDir = 'src/content/trips';
const front = (file) => parse(readFileSync(join(tripsDir, file), 'utf8').split('---')[1]);
const rolls = Object.fromEntries(readdirSync(tripsDir).map((f) => [f.replace(/\.md$/, ''), front(f)]));
const day = (v) => (v instanceof Date ? v.toISOString().slice(0, 10) : String(v));

test('the activity log lists every confirmed activity in date order', () => {
  assert.equal(activityLog.length, 31);
  for (let i = 1; i < activityLog.length; i++) assert.ok(activityLog[i - 1].date <= activityLog[i].date, activityLog[i].title.ja);
  for (const a of activityLog) {
    assert.match(a.date, /^\d{4}-\d{2}-\d{2}$/);
    if (a.end) assert.ok(a.end > a.date, `${a.title.ja} ends after it starts`);
    assert.ok(a.title.ja && a.title.en, 'bilingual title');
    assert.ok(ACTIVITY_KIND_LABEL[a.kind], a.kind);
  }
  const outings = activityLog.filter((a) => a.kind === 'outing').map((a) => a.outing);
  assert.deepEqual(outings, Array.from({ length: 21 }, (_, i) => i + 1), 'club outings are numbered 1–21 in order');
});

test('activities with photos link to the matching club outing roll', () => {
  for (const a of activityLog.filter((x) => x.trip)) {
    const roll = rolls[a.trip];
    assert.ok(roll, `roll ${a.trip} exists`);
    assert.equal(roll.kind, 'outing', `${a.trip} is a club outing`);
    assert.equal(roll.outing, a.outing, `${a.trip} has outing number ${a.outing}`);
    assert.equal(day(roll.date), a.date, `${a.trip} is dated on the outing day`);
  }
});

test('every numbered outing roll appears in the activity log, and personal rolls carry no outing number', () => {
  const linked = new Set(activityLog.map((a) => a.trip).filter(Boolean));
  for (const [slug, roll] of Object.entries(rolls)) {
    if (roll.sample) continue;
    if (roll.kind === 'personal') assert.equal(roll.outing, undefined, `${slug} is a personal shoot`);
    if (roll.kind === 'outing' && roll.outing) assert.ok(linked.has(slug), `${slug} is linked from the activity log`);
  }
});
