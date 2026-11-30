import test from 'node:test';
import assert from 'node:assert/strict';
import {parseGoogleSchedule,fetchGoogleSchedule} from '../src/lib/google-schedule.ts';
import {addToCalendarUrl} from '../src/lib/calendar-link.ts';
const now=new Date('2026-11-01T00:00:00Z');
const calendar=(...events)=>'BEGIN:VCALENDAR\r\nVERSION:2.0\r\n'+events.map(e=>'BEGIN:VEVENT\r\n'+e.join('\r\n')+'\r\nEND:VEVENT\r\n').join('')+'END:VCALENDAR';

test('recurrences honor excluded dates and individually moved instances in JST',async()=>{
  const s=await parseGoogleSchedule(calendar(
    ['UID:weekly','DTSTAMP:20261001T000000Z','SUMMARY:Meeting','DTSTART:20261106T090000Z','DTEND:20261106T100000Z','RRULE:FREQ=WEEKLY;COUNT=3','EXDATE:20261113T090000Z'],
    ['UID:weekly','DTSTAMP:20261001T000000Z','RECURRENCE-ID:20261120T090000Z','SUMMARY:Moved meeting','DTSTART:20261120T110000Z','DTEND:20261120T120000Z'],
  ),now);
  assert.deepEqual(s.events.map(e=>[e.date,e.time]),[['2026-11-06','18:00–19:00'],['2026-11-20','20:00–21:00']]);
});
test('all-day end dates are exclusive and UTC timestamps roll into the JST date',async()=>{
  const s=await parseGoogleSchedule(calendar(
    ['UID:festival','DTSTAMP:20261001T000000Z','SUMMARY:Festival','DTSTART;VALUE=DATE:20261102','DTEND;VALUE=DATE:20261104'],
    ['UID:night','DTSTAMP:20261001T000000Z','SUMMARY:Night','DTSTART:20261103T180000Z','DTEND:20261103T190000Z'],
  ),now);
  assert.deepEqual(s.events.map(e=>e.date),['2026-11-02','2026-11-03','2026-11-04']);
  assert.equal(s.events[0].time,undefined);assert.equal(s.events[2].time,'03:00–04:00');
});
test('private and cancelled events and attendee details never enter the public response',async()=>{
  const base=['DTSTAMP:20261001T000000Z','DTSTART:20261106T090000Z','DTEND:20261106T100000Z'];
  const s=await parseGoogleSchedule(calendar(
    ['UID:secret','SUMMARY:Secret','CLASS:PRIVATE',...base],
    ['UID:cancelled','SUMMARY:Cancelled','STATUS:CANCELLED',...base],
    ['UID:ok','SUMMARY:<b>Open</b>','ATTENDEE:mailto:private@example.com','DESCRIPTION:Private note',...base],
  ),now);
  assert.equal(s.events.length,1);assert.equal(s.events[0].title,'Open');
  assert.ok(!JSON.stringify(s).includes('private'));assert.ok(!JSON.stringify(s).includes('note'));
});
test('the confirmed October 23 cancellation overrides an accidental regular meeting',async()=>{
  const base=['DTSTAMP:20261001T000000Z','DTSTART:20261023T090000Z','DTEND:20261023T100000Z'];
  const s=await parseGoogleSchedule(calendar(['UID:meeting','SUMMARY:定例ミーティング',...base],
    ['UID:outing','SUMMARY:撮影会中止',...base]),new Date('2026-10-20T00:00:00Z'));
  assert.ok(!s.events.some(e=>e.date==='2026-10-23'&&e.kind==='meeting'));
  assert.ok(s.events.some(e=>e.date==='2026-10-23'&&e.titleEn));
});
test('upstream failure and oversized feeds fail closed',async()=>{
  await assert.rejects(fetchGoogleSchedule(now,async()=>new Response('',{status:403})));
  await assert.rejects(fetchGoogleSchedule(now,async()=>new Response('x'.repeat(1024*1024+1))));
});
test('overnight entries retain explicit start and end dates on each occupied day',async()=>{
  const s=await parseGoogleSchedule(calendar(['UID:overnight','DTSTAMP:20261001T000000Z','SUMMARY:Night','DTSTART:20261106T140000Z','DTEND:20261106T160000Z']),now);
  assert.deepEqual(s.events.map(e=>e.date),['2026-11-06','2026-11-07']);
  assert.ok(s.events.every(e=>e.time==='2026-11-06 23:00 – 2026-11-07 01:00'));
});
test('old ongoing all-day events are clipped to the current viewing window',async()=>{
  const s=await parseGoogleSchedule(calendar(['UID:long','DTSTAMP:20250101T000000Z','SUMMARY:Long event','DTSTART;VALUE=DATE:20250101','DTEND;VALUE=DATE:20270101']),now);
  assert.equal(s.events.length,61);assert.equal(s.events[0].date,'2026-11-01');assert.equal(s.events.at(-1).date,'2026-12-31');
});
test('minute-frequency recurrences are rejected before allocating their instances',async()=>{
  await assert.rejects(parseGoogleSchedule(calendar(['UID:dense','DTSTAMP:20261001T000000Z','SUMMARY:Dense','DTSTART:20261106T090000Z','DTEND:20261106T090100Z','RRULE:FREQ=MINUTELY;COUNT=3000']),now),/frequency/);
});

test('all-day links preserve the full outing even on a shared day or across the display boundary',async()=>{
  const base=['DTSTAMP:20261001T000000Z','SUMMARY:Camp','LOCATION:Kyoto'];
  const feed=await parseGoogleSchedule(calendar(
    ['UID:long',...base,'DTSTART;VALUE=DATE:20261230','DTEND;VALUE=DATE:20270103'],
    ['UID:one',...base,'DTSTART;VALUE=DATE:20270101','DTEND;VALUE=DATE:20270102'],
  ),new Date('2027-01-01T03:00:00Z'));
  const dates=event=>new URL(addToCalendarUrl(event)).searchParams.get('dates');
  assert.deepEqual(feed.events.filter(e=>e.date==='2027-01-01').map(dates).sort(),['20261230/20270103','20270101/20270102']);
  assert.equal(dates(feed.events.find(e=>e.date==='2027-01-02')),'20261230/20270103');
});

test('floating Kyoto meetings keep their local time, exclusions and rescheduled date',async()=>{
  const feed=await parseGoogleSchedule(calendar(
    ['UID:local','DTSTAMP:20261001T000000Z','SUMMARY:Meeting','DTSTART:20261106T180000','DTEND:20261106T193000','RRULE:FREQ=WEEKLY;COUNT=3','EXDATE:20261113T180000'],
    ['UID:local','DTSTAMP:20261001T000000Z','SUMMARY:Moved','RECURRENCE-ID:20261120T180000','DTSTART:20261121T090000','DTEND:20261121T100000'],
  ),now);
  assert.deepEqual(feed.events.map(e=>[e.date,e.time]),[['2026-11-06','18:00–19:30'],['2026-11-21','09:00–10:00']]);
});

test('extra meeting dates honor real changes, exclusions and separate times on the same day', async () => {
  const master = ['UID:extra', 'SUMMARY:Meeting', 'LOCATION:S306', 'DTSTART:20261106T180000', 'DTEND:20261106T193000'];
  const change = ['UID:extra', 'RECURRENCE-ID:20261120T180000', 'SUMMARY:Moved', 'DTSTART:20261121T090000', 'DTEND:20261121T100000'];
  for (const rules of [[], ['RRULE:FREQ=WEEKLY;COUNT=2']]) {
    const feed = await parseGoogleSchedule(calendar(
      [...master, ...rules, 'RDATE:20261106T180000,20261113T180000,20261120T180000,20261127T180000',
        'RDATE:20261127T110000Z', 'EXDATE:20261113T090000Z'],
      change,
      ['UID:extra', 'RECURRENCE-ID:20261127T180000', 'DTSTART:20261127T180000', 'CLASS:PRIVATE', 'SUMMARY:Hidden'],
    ), now);
    assert.deepEqual(feed.events.map(e => [e.date, e.time, e.title, e.place]), [
      ['2026-11-06', '18:00–19:30', 'Meeting', 'S306'],
      ['2026-11-21', '09:00–10:00', 'Moved', undefined],
      ['2026-11-27', '20:00–21:30', 'Meeting', 'S306'],
    ]);
  }
});

test('explicit periods replace duplicate starts and carry their own end across the calendar window', async () => {
  const feed = await parseGoogleSchedule(calendar([
    'UID:period', 'SUMMARY:Night', 'DTSTART:20261106T090000Z', 'DTEND:20261106T100000Z',
    'RRULE:FREQ=WEEKLY;COUNT=2', 'RDATE;VALUE=PERIOD:20261027T140000Z/20261101T010000Z,20261113T090000Z/PT8H',
    'RDATE;TZID=Asia/Tokyo:20261113T180000',
  ]), now);
  assert.deepEqual(feed.events.map(e => [e.date, e.time]), [
    ['2026-11-01', '2026-10-27 23:00 – 2026-11-01 10:00'],
    ['2026-11-06', '18:00–19:00'],
    ['2026-11-13', '2026-11-13 18:00 – 2026-11-14 02:00'],
    ['2026-11-14', '2026-11-13 18:00 – 2026-11-14 02:00'],
  ]);
});

test('explicit all-day camps retain their length and omitted dates across the year boundary', async () => {
  const feed = await parseGoogleSchedule(calendar([
    'UID:camp', 'SUMMARY:Camp', 'DTSTART;VALUE=DATE:20261201', 'DTEND;VALUE=DATE:20261203',
    'RDATE;VALUE=DATE:20261215,20261231', 'EXDATE;VALUE=DATE:20261215',
  ]), now);
  assert.deepEqual(feed.events.map(e => e.date), ['2026-12-01', '2026-12-02', '2026-12-31', '2027-01-01']);
  assert.deepEqual(feed.events.at(-1).allDayRange, { start: '2026-12-31', endExclusive: '2027-01-02' });
});

test('explicit dates respect the calendar time zone definition and the existing recurrence budget', async () => {
  const event = ['UID:zone', 'SUMMARY:Meeting', 'DTSTART:20261106T090000Z', 'DTEND:20261106T100000Z'];
  const zone = ['BEGIN:VTIMEZONE', 'TZID:Customized Time Zone', 'BEGIN:STANDARD', 'DTSTART:19700101T000000',
    'TZOFFSETFROM:+0545', 'TZOFFSETTO:+0545', 'END:STANDARD', 'END:VTIMEZONE'].join('\r\n');
  const ics = calendar([...event, 'RDATE;TZID=Customized Time Zone:20261113T180000']).replace('BEGIN:VEVENT', zone + '\r\nBEGIN:VEVENT');
  const feed = await parseGoogleSchedule(ics, now);
  assert.equal(feed.events.at(-1).time, '21:15–22:15');
  const oversized = Array(2001).fill('20261113T180000').join(',');
  await assert.rejects(parseGoogleSchedule(calendar([...event, 'RDATE:' + oversized]), now), /limit exceeded/);
});
