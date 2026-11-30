import type { ScheduleEvent } from './schedule.ts';

const compact = (date: string) => date.replaceAll('-', '');
const nextDay = (date: string) => new Date(Date.parse(`${date}T00:00:00Z`) + 86400000).toISOString().slice(0, 10);
const clock = (date: string, hour: number, minute: string) => `${compact(date)}T${String(hour).padStart(2, '0')}${minute}00`;

/** Calendar feeds repeat overnight events on each occupied day, with both original dates in the time label. */
function timedRange(date: string, time = '') {
  const span = time.match(/^(?:(\d{4}-\d{2}-\d{2}) )?([01]?\d|2[0-3]):([0-5]\d)(?:\s*[–-]\s*(?:(\d{4}-\d{2}-\d{2}) )?([01]?\d|2[0-3]):([0-5]\d))?$/);
  if (!span) return null;
  const [, startDay = date, h1, m1, endDay, h2, m2] = span;
  const start = clock(startDay, Number(h1), m1);
  const endHour = h2 === undefined ? Number(h1) + 1 : Number(h2);
  const endMinute = m2 ?? m1;
  let end = clock(endDay ?? startDay, endHour % 24, endMinute);
  if (!endDay && (endHour === 24 || end < start)) end = clock(nextDay(startDay), endHour % 24, endMinute);
  return end < start ? null : `${start}/${end}`;
}

/** A Google Calendar add-event link using the organizer's local time in Kyoto. */
export function addToCalendarUrl(event: Pick<ScheduleEvent, 'date' | 'title' | 'time' | 'place' | 'allDayRange'>, details = '') {
  const url = new URL('https://calendar.google.com/calendar/render');
  url.searchParams.set('action', 'TEMPLATE');
  url.searchParams.set('text', event.title);
  const dates = timedRange(event.date, event.time);
  if (dates) {
    url.searchParams.set('dates', dates);
    url.searchParams.set('ctz', 'Asia/Tokyo');
  } else {
    const start = event.allDayRange?.start ?? event.date;
    const end = event.allDayRange?.endExclusive ?? nextDay(event.date);
    url.searchParams.set('dates', `${compact(start)}/${compact(end)}`);
  }
  if (event.place) url.searchParams.set('location', event.place);
  if (details) url.searchParams.set('details', details);
  return url.href;
}
