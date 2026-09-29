import type { CalendarEvent } from '../../shared/types';

/**
 * Minimal iCalendar (RFC 5545) reader for the secret .ics feeds Outlook and
 * Google Calendar publish. Pure - no fs/network - so scripts/test-obsidian.js
 * can check it offline.
 *
 * Handles what those two feeds actually emit: folded lines, TZID'd, UTC and
 * all-day dates, Windows time-zone names (Outlook), and recurring meetings
 * (RRULE DAILY/WEEKLY/MONTHLY/YEARLY with INTERVAL/COUNT/UNTIL/BYDAY, EXDATE,
 * and RECURRENCE-ID overrides of single occurrences).
 */

interface Prop {
  name: string;
  params: Record<string, string>;
  value: string;
}

/** Wall-clock time in some zone: `wall` is the clock reading encoded as if it were UTC. */
interface ZonedTime {
  wall: number;
  tz: string; // IANA name, 'UTC', or '' for floating (local)
  allDay: boolean;
}

/** Outlook writes Windows zone names; these are the ones that show up in practice. */
const WINDOWS_TZ: Record<string, string> = {
  'E. South America Standard Time': 'America/Sao_Paulo',
  'SA Eastern Standard Time': 'America/Cayenne',
  'Argentina Standard Time': 'America/Buenos_Aires',
  'Pacific SA Standard Time': 'America/Santiago',
  'SA Pacific Standard Time': 'America/Bogota',
  'SA Western Standard Time': 'America/La_Paz',
  'Central Brazilian Standard Time': 'America/Cuiaba',
  'Tocantins Standard Time': 'America/Araguaina',
  'Bahia Standard Time': 'America/Bahia',
  'Eastern Standard Time': 'America/New_York',
  'Central Standard Time': 'America/Chicago',
  'Mountain Standard Time': 'America/Denver',
  'Pacific Standard Time': 'America/Los_Angeles',
  'GMT Standard Time': 'Europe/London',
  'Greenwich Standard Time': 'Atlantic/Reykjavik',
  'W. Europe Standard Time': 'Europe/Berlin',
  'Romance Standard Time': 'Europe/Paris',
  'Central Europe Standard Time': 'Europe/Budapest',
  'Central European Standard Time': 'Europe/Warsaw',
  'GTB Standard Time': 'Europe/Bucharest',
  'FLE Standard Time': 'Europe/Kiev',
  'GMT': 'Etc/GMT',
  'UTC': 'UTC',
  'India Standard Time': 'Asia/Kolkata',
  'China Standard Time': 'Asia/Shanghai',
  'Tokyo Standard Time': 'Asia/Tokyo',
  'AUS Eastern Standard Time': 'Australia/Sydney',
};

const DAY_MS = 86_400_000;
const WEEKDAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];

function unfold(text: string): string[] {
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\n[ \t]/g, '').split('\n');
}

function parseLine(line: string): Prop | null {
  // NAME;PARAM=a;PARAM="b:c":value - the value starts at the first colon outside quotes.
  let inQuote = false;
  let colon = -1;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') inQuote = !inQuote;
    else if (ch === ':' && !inQuote) {
      colon = i;
      break;
    }
  }
  if (colon < 0) return null;
  const [name, ...paramParts] = line.slice(0, colon).split(';');
  const params: Record<string, string> = {};
  for (const part of paramParts) {
    const eq = part.indexOf('=');
    if (eq > 0) params[part.slice(0, eq).toUpperCase()] = part.slice(eq + 1).replace(/^"|"$/g, '');
  }
  return { name: name.toUpperCase(), params, value: line.slice(colon + 1) };
}

export function unescapeText(value: string): string {
  return value.replace(/\\([nN]|,|;|\\)/g, (_m, ch: string) => (ch === 'n' || ch === 'N' ? '\n' : ch));
}

function resolveTz(tzid: string | undefined): string {
  if (!tzid) return '';
  const clean = tzid.replace(/^\/+/, '');
  if (WINDOWS_TZ[clean]) return WINDOWS_TZ[clean];
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: clean });
    return clean;
  } catch {
    return ''; // unknown zone: treat as floating (the user's local time)
  }
}

function parseDate(prop: Prop): ZonedTime | null {
  const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})?(Z)?)?$/.exec(prop.value.trim());
  if (!m) return null;
  const [, y, mo, d, h, mi, s, z] = m;
  const wall = Date.UTC(+y, +mo - 1, +d, h ? +h : 0, mi ? +mi : 0, s ? +s : 0);
  const allDay = !h || prop.params.VALUE === 'DATE';
  return { wall, tz: z ? 'UTC' : allDay ? '' : resolveTz(prop.params.TZID), allDay };
}

/** Offset (ms) of `tz` from UTC at the instant `utc`. */
function zoneOffset(utc: number, tz: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(utc));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
  return asUtc - Math.floor(utc / 1000) * 1000;
}

/** Wall-clock reading in a zone -> real instant. */
export function toInstant(time: ZonedTime): number {
  if (time.tz === 'UTC') return time.wall;
  if (!time.tz) {
    // Floating / all-day: the clock reading in the user's own time zone.
    const d = new Date(time.wall);
    return new Date(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds()).getTime();
  }
  let guess = time.wall - zoneOffset(time.wall, time.tz);
  // Second pass lands on the right side of a DST change.
  guess = time.wall - zoneOffset(guess, time.tz);
  return guess;
}

function parseDuration(value: string): number {
  const m = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(value.trim());
  if (!m) return 0;
  const [, sign, w, d, h, mi, s] = m;
  const ms = ((+(w || 0) * 7 + +(d || 0)) * 24 * 3600 + +(h || 0) * 3600 + +(mi || 0) * 60 + +(s || 0)) * 1000;
  return sign === '-' ? -ms : ms;
}

const JOIN_URL_RE =
  /https:\/\/(?:teams\.microsoft\.com\/l\/meetup-join\/[^\s"<>]+|teams\.live\.com\/meet\/[^\s"<>]+|meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}[^\s"<>]*|[\w.-]*zoom\.us\/j\/[^\s"<>]+)/i;

export function findJoinUrl(...texts: string[]): string {
  for (const text of texts) {
    const m = JOIN_URL_RE.exec(text);
    if (m) return m[0].replace(/[>)\].,;]+$/, '');
  }
  return '';
}

interface RawEvent {
  props: Prop[];
}

function first(event: RawEvent, name: string): Prop | undefined {
  return event.props.find((p) => p.name === name);
}

interface Rule {
  freq: string;
  interval: number;
  count: number;
  until: number;
  byDay: Array<{ n: number; day: number }>;
  byMonthDay: number[];
}

function parseRule(value: string): Rule | null {
  const parts = Object.fromEntries(
    value.split(';').map((kv) => {
      const [k, v] = kv.split('=');
      return [k.toUpperCase(), v ?? ''];
    })
  );
  if (!parts.FREQ) return null;
  let until = Infinity;
  if (parts.UNTIL) {
    const d = parseDate({ name: 'UNTIL', params: {}, value: parts.UNTIL });
    if (d) until = toInstant(d);
  }
  const byDay = (parts.BYDAY ? parts.BYDAY.split(',') : [])
    .map((token: string) => /^([+-]?\d+)?(SU|MO|TU|WE|TH|FR|SA)$/.exec(token.trim()))
    .filter((m: RegExpExecArray | null): m is RegExpExecArray => Boolean(m))
    .map((m: RegExpExecArray) => ({ n: m[1] ? Number(m[1]) : 0, day: WEEKDAYS.indexOf(m[2]) }));
  return {
    freq: parts.FREQ.toUpperCase(),
    interval: Math.max(1, Number(parts.INTERVAL) || 1),
    count: Number(parts.COUNT) || Infinity,
    until,
    byDay,
    byMonthDay: parts.BYMONTHDAY ? parts.BYMONTHDAY.split(',').map(Number).filter(Boolean) : [],
  };
}

/** The nth (1-based; negative counts from the end) given weekday of a month, as a wall-clock day at 00:00. */
function nthWeekday(year: number, month: number, day: number, n: number): number | null {
  if (n > 0) {
    const firstDow = new Date(Date.UTC(year, month, 1)).getUTCDay();
    const date = 1 + ((day - firstDow + 7) % 7) + (n - 1) * 7;
    const result = Date.UTC(year, month, date);
    return new Date(result).getUTCMonth() === month ? result : null;
  }
  const lastDate = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const lastDow = new Date(Date.UTC(year, month, lastDate)).getUTCDay();
  const date = lastDate - ((lastDow - day + 7) % 7) + (n + 1) * 7;
  return date >= 1 ? Date.UTC(year, month, date) : null;
}

/** Wall-clock starts of a recurring event's occurrences, from its first one until `windowEnd`. */
function expandRule(start: ZonedTime, rule: Rule, windowEnd: number): number[] {
  const out: number[] = [];
  const timeOfDay = ((start.wall % DAY_MS) + DAY_MS) % DAY_MS;
  const startDay = start.wall - timeOfDay;
  const s = new Date(start.wall);
  const push = (wall: number): boolean => {
    if (wall < start.wall) return true;
    const instant = toInstant({ ...start, wall });
    if (instant > rule.until || out.length >= rule.count || instant > windowEnd) return false;
    out.push(wall);
    return true;
  };

  // A daily stand-up created years ago still has to reach today.
  for (let period = 0; period < 20_000; period += rule.interval) {
    let candidates: number[] = [];
    if (rule.freq === 'DAILY') {
      candidates = [startDay + period * DAY_MS];
    } else if (rule.freq === 'WEEKLY') {
      // Weeks start on Monday (the RFC default WKST).
      const weekStart = startDay - ((s.getUTCDay() + 6) % 7) * DAY_MS + period * 7 * DAY_MS;
      const days = rule.byDay.length ? rule.byDay.map((b) => b.day) : [s.getUTCDay()];
      candidates = days.map((day) => weekStart + ((day + 6) % 7) * DAY_MS).sort((a, b) => a - b);
    } else if (rule.freq === 'MONTHLY') {
      const monthIndex = s.getUTCMonth() + period;
      const year = s.getUTCFullYear() + Math.floor(monthIndex / 12);
      const month = ((monthIndex % 12) + 12) % 12;
      if (rule.byDay.length) {
        candidates = rule.byDay
          .map((b) => nthWeekday(year, month, b.day, b.n || 1))
          .filter((v): v is number => v !== null);
      } else {
        const days = rule.byMonthDay.length ? rule.byMonthDay : [s.getUTCDate()];
        candidates = days
          .map((d) => Date.UTC(year, month, d))
          .filter((v) => new Date(v).getUTCMonth() === month);
      }
      candidates.sort((a, b) => a - b);
    } else if (rule.freq === 'YEARLY') {
      const candidate = Date.UTC(s.getUTCFullYear() + period, s.getUTCMonth(), s.getUTCDate());
      candidates = new Date(candidate).getUTCMonth() === s.getUTCMonth() ? [candidate] : [];
    } else {
      break;
    }
    for (const day of candidates) {
      if (!push(day + timeOfDay)) return out;
    }
  }
  return out;
}

function sourceLabel(url: string): string {
  try {
    const host = new URL(url.replace(/^webcal:/i, 'https:')).hostname;
    if (/outlook|office365|live\.com|office\.com/i.test(host)) return 'Outlook';
    if (/google/i.test(host)) return 'Google';
    return host;
  } catch {
    return 'Agenda';
  }
}

/**
 * Parses a feed into concrete occurrences overlapping [windowStart, windowEnd].
 * Cancelled events and excluded occurrences are dropped.
 */
export function parseIcs(text: string, feedUrl: string, windowStart: number, windowEnd: number): CalendarEvent[] {
  const source = sourceLabel(feedUrl);
  const raw: RawEvent[] = [];
  let current: RawEvent | null = null;
  let depth = 0; // nested components inside VEVENT (VALARM)
  for (const line of unfold(text)) {
    if (!line) continue;
    const prop = parseLine(line);
    if (!prop) continue;
    if (prop.name === 'BEGIN' && prop.value.toUpperCase() === 'VEVENT') {
      current = { props: [] };
      depth = 0;
    } else if (current && prop.name === 'BEGIN') {
      depth += 1;
    } else if (current && prop.name === 'END' && prop.value.toUpperCase() === 'VEVENT') {
      raw.push(current);
      current = null;
    } else if (current && prop.name === 'END') {
      depth -= 1;
    } else if (current && depth === 0) {
      current.props.push(prop);
    }
  }

  // RECURRENCE-ID overrides replace the matching generated occurrence.
  const overrides = new Map<string, Set<number>>();
  for (const event of raw) {
    const rid = first(event, 'RECURRENCE-ID');
    const uid = first(event, 'UID')?.value ?? '';
    const ridTime = rid && parseDate(rid);
    if (ridTime) {
      if (!overrides.has(uid)) overrides.set(uid, new Set());
      overrides.get(uid)!.add(toInstant(ridTime));
    }
  }

  const events: CalendarEvent[] = [];
  for (const event of raw) {
    const status = first(event, 'STATUS')?.value.toUpperCase();
    const dtStartProp = first(event, 'DTSTART');
    const start = dtStartProp && parseDate(dtStartProp);
    if (!start) continue;

    const dtEndProp = first(event, 'DTEND');
    const end = dtEndProp && parseDate(dtEndProp);
    const durationProp = first(event, 'DURATION');
    const duration = end
      ? toInstant(end) - toInstant(start)
      : durationProp
        ? parseDuration(durationProp.value)
        : start.allDay
          ? DAY_MS
          : 0;

    const uid = first(event, 'UID')?.value ?? '';
    const title = unescapeText(first(event, 'SUMMARY')?.value ?? '(sem título)');
    const description = unescapeText(first(event, 'DESCRIPTION')?.value ?? '');
    const location = unescapeText(first(event, 'LOCATION')?.value ?? '');
    const attendees = event.props
      .filter((p) => p.name === 'ATTENDEE' || p.name === 'ORGANIZER')
      .map((p) => p.params.CN || p.value.replace(/^mailto:/i, ''))
      .filter((name, i, all) => name && all.indexOf(name) === i);
    const joinUrl = findJoinUrl(
      first(event, 'X-GOOGLE-CONFERENCE')?.value ?? '',
      first(event, 'X-MICROSOFT-SKYPETEAMSMEETINGURL')?.value ?? '',
      location,
      description,
      first(event, 'URL')?.value ?? ''
    );

    if (status === 'CANCELLED' || /^(cancelad[oa]|canceled|cancelled)\s*:/i.test(title)) continue;

    const excluded = new Set<number>();
    for (const ex of event.props.filter((p) => p.name === 'EXDATE')) {
      for (const value of ex.value.split(',')) {
        const d = parseDate({ ...ex, value });
        if (d) excluded.add(toInstant(d));
      }
    }

    const ruleProp = first(event, 'RRULE');
    const rule = ruleProp && !first(event, 'RECURRENCE-ID') ? parseRule(ruleProp.value) : null;
    const starts = rule
      ? expandRule(start, rule, windowEnd).map((wall) => toInstant({ ...start, wall }))
      : [toInstant(start)];
    const overridden = rule ? overrides.get(uid) : undefined;

    for (const occurrence of starts) {
      if (excluded.has(occurrence) || overridden?.has(occurrence)) continue;
      const occurrenceEnd = occurrence + duration;
      if (occurrenceEnd < windowStart || occurrence > windowEnd) continue;
      events.push({
        uid: `${uid}@${occurrence}`,
        title,
        start: occurrence,
        end: occurrenceEnd,
        location,
        description,
        joinUrl,
        attendees,
        source,
      });
    }
  }
  return events.sort((a, b) => a.start - b.start);
}
