import { net } from 'electron';
import { getSettings } from '../config';
import { parseIcs } from './icsParser';
import type { CalendarEvent } from '../../shared/types';

/**
 * Upcoming meetings from the user's calendars. Outlook ("Publicar calendário"
 * > link ICS) and Google Calendar ("Endereço secreto no formato iCal") both
 * expose a read-only feed URL, so this needs no OAuth app, no tokens and no
 * admin consent - the URL itself is the credential and never leaves this
 * machine except to fetch the feed.
 */

const CACHE_MS = 5 * 60_000;
const LOOKBACK_MS = 60 * 60_000;
const LOOKAHEAD_MS = 7 * 24 * 60 * 60_000;

let cache: { at: number; key: string; events: CalendarEvent[]; errors: string[] } | null = null;

export function getFeedUrls(): string[] {
  return getSettings()
    .calendarIcsUrls.split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^(https?|webcal):\/\//i.test(line))
    .map((line) => line.replace(/^webcal:/i, 'https:'));
}

async function fetchFeed(url: string): Promise<string> {
  // net.fetch goes through Chromium's network stack, so a corporate proxy
  // configured in Windows applies here too.
  const response = await net.fetch(url, { headers: { Accept: 'text/calendar, */*' } });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.text();
}

export interface UpcomingEvents {
  events: CalendarEvent[];
  /** One message per feed that failed; the others still load. */
  errors: string[];
}

export async function getUpcomingEvents(force = false): Promise<UpcomingEvents> {
  const urls = getFeedUrls();
  const key = urls.join('\n');
  if (!force && cache && cache.key === key && Date.now() - cache.at < CACHE_MS) {
    return { events: cache.events, errors: cache.errors };
  }

  const now = Date.now();
  const errors: string[] = [];
  const results = await Promise.all(
    urls.map(async (url) => {
      try {
        return parseIcs(await fetchFeed(url), url, now - LOOKBACK_MS, now + LOOKAHEAD_MS);
      } catch (err) {
        // Never echo the URL itself: it is a secret.
        errors.push(`Falha ao ler agenda ${new URL(url).hostname}: ${(err as Error).message}`);
        return [];
      }
    })
  );

  // The same meeting often sits in both calendars (an Outlook invite forwarded
  // to Gmail): keep one per title+start.
  const seen = new Set<string>();
  const events = results
    .flat()
    .filter((event) => event.end >= now - 15 * 60_000)
    .sort((a, b) => a.start - b.start)
    .filter((event) => {
      const dedupeKey = `${event.title.trim().toLowerCase()}|${event.start}`;
      if (seen.has(dedupeKey)) return false;
      seen.add(dedupeKey);
      return true;
    });

  cache = { at: Date.now(), key, events, errors };
  return { events, errors };
}

/** The meeting happening now or starting within the next 15 minutes, if any. */
export async function getCurrentEvent(): Promise<CalendarEvent | null> {
  const { events } = await getUpcomingEvents();
  const now = Date.now();
  return events.find((e) => e.start - 15 * 60_000 <= now && e.end >= now && e.end - e.start < 12 * 60 * 60_000) ?? null;
}
