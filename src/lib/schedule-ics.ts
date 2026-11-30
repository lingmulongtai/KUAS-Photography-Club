import ical, { type CalendarResponse, type VEvent } from 'node-ical';

// node-ical represents floating DATE values at midnight in the host timezone.
export const floatingDate = (date:Date) => [date.getFullYear(),String(date.getMonth()+1).padStart(2,'0'),String(date.getDate()).padStart(2,'0')].join('-');

// Floating event times belong to the Kyoto club, regardless of the server's time zone.
export async function parseClubCalendar(ics: string) {
  const components: string[] = [];
  const timeZones: string[] = [];
  let zoneStart = -1;
  let hasExplicitDates = false, hasRule = false;
  let decodeDates = false;
  const lines = ics.replace(/\r?\n[ \t]/g, '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const boundary = /^(BEGIN|END):([A-Z0-9-]+)$/i.exec(line);
    if (boundary) {
      const name = boundary[2].toUpperCase();
      if (boundary[1].toUpperCase() === 'BEGIN') {
        components.push(name);
        if (name === 'VEVENT') hasExplicitDates = hasRule = false;
        if (name === 'VTIMEZONE') zoneStart = i;
      } else {
        if (name === 'VTIMEZONE' && zoneStart >= 0) {
          timeZones.push(lines.slice(zoneStart, i + 1).join('\r\n'));
          zoneStart = -1;
        }
        // node-ical only applies exclusions and overrides when a recurrence rule exists.
        if (name === 'VEVENT' && hasExplicitDates && !hasRule) lines[i] = 'RRULE:FREQ=DAILY;COUNT=1\r\n' + line;
        components.pop();
      }
      continue;
    }
    if (components.at(-1) !== 'VEVENT') continue;
    if (/^RDATE[;:]/i.test(line)) hasExplicitDates = decodeDates = true;
    if (/^RRULE[;:]/i.test(line)) hasRule = true;
    if (!/^(DTSTART|DTEND|EXDATE|RECURRENCE-ID)[;:]/i.test(line)) continue;
    // A quoted parameter can contain a colon. The date-time value itself cannot.
    const colon = line.lastIndexOf(':');
    const value = line.slice(colon + 1);
    if (!/^\d{8}T\d{6}(,\d{8}T\d{6})*$/i.test(value)) continue;
    const property = line.slice(0, colon);
    if (!/;TZID=/i.test(property.replace(/"[^"]*"/g, ''))) lines[i] = property + ';TZID=Asia/Tokyo:' + value;
  }
  const data = await ical.async.parseICS(lines.join('\r\n'));
  if (decodeDates) await addExplicitDates(data, timeZones);
  return data;
}

type ExtraDate = { master: VEvent; period: boolean };

function dateLine(name: string, value: string, zone?: string) {
  const params = value.length === 8 ? ';VALUE=DATE' : value.endsWith('Z') ? '' : ';TZID="' + (zone ?? 'Asia/Tokyo') + '"';
  return name + params + ':' + value;
}

// node-ical leaves RDATE values as text. Decode all of them together with the feed's
// own time zones, then let its recurrence expander handle durations and moved dates.
async function addExplicitDates(data: CalendarResponse, timeZones: string[]) {
  const entries: ExtraDate[] = [];
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', ...timeZones];
  for (const master of Object.values(data)) {
    if (master?.type !== 'VEVENT' || !master.rdate || master.recurrenceid ||
        master.status === 'CANCELLED' || master.class === 'PRIVATE' || master.class === 'CONFIDENTIAL') continue;
    const properties = Array.isArray(master.rdate) ? master.rdate : [master.rdate];
    for (const property of properties) {
      const value = typeof property === 'string' ? property : property?.val;
      if (typeof value !== 'string') continue;
      const zone = typeof property === 'object' ? property.params?.TZID : undefined;
      if (zone !== undefined && (typeof zone !== 'string' || /["\r\n]/.test(zone))) continue;
      for (const item of value.split(',')) {
        const match = /^(\d{8}(?:T\d{6}Z?)?)(?:\/(\d{8}T\d{6}Z?|P[A-Z0-9]+))?$/i.exec(item);
        if (!match) continue;
        const start = match[1].toUpperCase(), end = match[2]?.toUpperCase();
        const allDay = start.length === 8;
        if (allDay !== (master.datetype === 'date') || (allDay && end)) continue;
        if (entries.length >= 2000) throw new Error('Calendar explicit date limit exceeded');
        lines.push('BEGIN:VEVENT', 'UID:date-' + entries.length, dateLine('DTSTART', start, zone));
        if (end) lines.push(end.startsWith('P') ? 'DURATION:' + end : dateLine('DTEND', end, zone));
        lines.push('END:VEVENT');
        entries.push({ master, period: !!end });
      }
    }
  }
  if (!entries.length) return;

  lines.push('END:VCALENDAR');
  const decoded = await ical.async.parseICS(lines.join('\r\n'));
  // Periods provide their own duration when an ordinary RDATE repeats the same start.
  const explicit = new Map<VEvent, NonNullable<VEvent['recurrences']>>();
  for (const [index, { master, period }] of entries.entries()) {
    const event = decoded['date-' + index];
    if (event?.type !== 'VEVENT' || !(event.start instanceof Date)) continue;
    const { start, end } = event;
    if (period && (!(end instanceof Date) || end <= start)) continue;
    const key = start.dateOnly ? floatingDate(start) : start.toISOString();
    const day = key.slice(0, 10);
    if (master.recurrences?.[key] || master.exdate?.[key] || master.exdate?.[day]?.dateOnly) continue;
    let dates = explicit.get(master);
    if (!dates) {
      dates = {};
      explicit.set(master, dates);
    }
    if (!dates[key] || period) {
      dates[key] = {
        type: 'VEVENT', uid: master.uid, dtstamp: master.dtstamp, datetype: master.datetype,
        start, end: period ? end : undefined, recurrenceid: start,
        summary: master.summary, location: master.location,
      };
    }
  }
  for (const [master, dates] of explicit) master.recurrences = { ...dates, ...master.recurrences };
}
