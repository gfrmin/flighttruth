// Flight changes as tells in the owner's inbox (gfrmin/inbox-protocol; src/inbox.ts).
//
// Each alert event becomes one tell: the trip and what changed as its title, the detail as its
// body. It is urgent -- it rings the owner's phone -- only when the event is pressing (cancelled,
// diverted, a tight connection, a moved departure) and today is a travel day for its trip.
// A later event in the same slot (the same kind of change to the same flight, or to the same
// connection) withdraws the tell before it.

import type { AlertEvent } from './alerts.js';
import { airportTimezone } from './airports.js';
import { ident, LIMITS, plain, type Inbox, type Tell } from './inbox.js';
import type { Store, Trip } from './store.js';
import { localDate } from './time.js';
import type { TripView } from './trip.js';

const zoneOf = (airport: string | null | undefined): string => (airport && airportTimezone(airport)) || 'UTC';

/**
 * Whether `now` falls on a day the owner travels on this trip: some leg leaves today where it
 * leaves from, or lands today where it lands (an overnight leg).
 */
export function isTravelDay(trip: Trip, view: TripView | null, now: Date): boolean {
  return trip.legs.some((leg) => {
    const seen = view?.legs[leg.seq];
    if (leg.date === localDate(now, zoneOf(seen?.origin))) return true;
    const lands = seen?.arrival.best ?? seen?.arrival.scheduled;
    return !!lands && localDate(lands.utc, zoneOf(seen?.destination)) === localDate(now, zoneOf(seen?.destination));
  });
}

export interface TellContext {
  trip: Trip;
  view: TripView;
  now: Date;
  /** This server's base URL; the tell links to the trip's page only when it is https. */
  baseUrl: string | null;
}

export function tellOf(event: AlertEvent, { trip, view, now, baseUrl }: TellContext): Tell {
  const what = plain(event.title, LIMITS.title) || 'Flight change';
  const label = plain(trip.label, LIMITS.title);
  const title = plain(label ? `${label}: ${what}` : what, LIMITS.title) || what;
  const body = plain(event.message, LIMITS.body, true);
  const link = baseUrl?.startsWith('https://') ? `${baseUrl.replace(/\/+$/, '')}/trips.html?id=${trip.id}` : null;
  const urgent = event.pressing && isTravelDay(trip, view, now);
  return {
    title,
    ...(body ? { body } : {}),
    ...(link && link.length <= LIMITS.link && !link.includes(' ') ? { link } : {}),
    ...(urgent ? { urgent } : {}),
  };
}

export type Notify = (event: AlertEvent, trip: Trip, view: TripView) => Promise<void>;

/**
 * Puts each event's tell, then withdraws every earlier tell in its slot. The tell's id is written
 * down before the put, so a put that reached the inbox but whose answer was lost is still
 * withdrawn by the next change in its slot. Throws when the inbox could not be reached, so the
 * poller leaves the event unsent and raises it again on its next poll.
 */
export function inboxNotify(
  inbox: Inbox,
  store: Pick<Store, 'recordTell' | 'liveTells' | 'markTellWithdrawn'>,
  now: () => Date,
  baseUrl: string | null,
): Notify {
  return async (event, trip, view) => {
    const tell = tellOf(event, { trip, view, now: now(), baseUrl });
    const id = ident('change', tell);
    store.recordTell(event.slot, id);
    await inbox.put(id, tell);
    for (const earlier of store.liveTells(event.slot).filter((t) => t !== id)) {
      await inbox.withdraw(earlier);
      store.markTellWithdrawn(earlier);
    }
  };
}
