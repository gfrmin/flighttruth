// Flight changes as tells in the owner's inbox (gfrmin/inbox-protocol; src/inbox.ts).
//
// Each alert event becomes one tell: the trip and what changed as its title, the detail as its
// body. It is urgent -- it rings the owner's phone -- only when the event is pressing (cancelled,
// diverted, a tight connection, a moved departure) and today is a travel day for its trip.
// A later event in the same slot (the same kind of change to the same flight, or to the same
// connection) withdraws the tell before it.

import type { AlertEvent } from './alerts.js';
import { airportTimezone } from './airports.js';
import { ident, LIMITS, plain, Refused, type Inbox, type Tell } from './inbox.js';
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

type TellStore = Pick<Store, 'recordTell' | 'unsettledTells' | 'markTellPut' | 'markTellWithdrawn'>;

/**
 * Brings the inbox in line with the tells written down: puts the newest tell of each slot that
 * has not gone through, then withdraws every earlier tell of a slot whose newest is in. An
 * earlier tell that never went through is never put, so a replaced urgent tell does not ring.
 * Throws on the first call the inbox does not answer, leaving the rest for the next time.
 */
async function settleTells(inbox: Inbox, store: TellStore, log: (msg: string) => void, slot?: string): Promise<void> {
  for (const t of store.unsettledTells(slot).filter((t) => t.newest && !t.put)) {
    try {
      await inbox.put(t.id, JSON.parse(t.content!) as Tell);
      store.markTellPut(t.id);
    } catch (err) {
      if (!(err instanceof Refused)) throw err;
      log(`inbox refused tell ${t.id} (${err.message}); not trying it again`);
      store.markTellWithdrawn(t.id);
    }
  }
  const settled = store.unsettledTells(slot);
  const putNewest = new Set(settled.filter((t) => t.newest && t.put).map((t) => t.slot));
  for (const t of settled.filter((t) => !t.newest && putNewest.has(t.slot))) {
    await inbox.withdraw(t.id);
    store.markTellWithdrawn(t.id);
  }
}

export interface Teller {
  /** Writes the event's tell down and settles its slot; throws when the inbox could not be reached. */
  notify: Notify;
  /** Settles every slot: what failed earlier is put or withdrawn now. Run once per poll. */
  settle: () => Promise<void>;
}

/**
 * Each event's tell is written down (id, slot, content) before anything is sent, then its slot
 * is settled. An event raised again (its tell failed) keeps the tell first written for it. A put or a withdrawal that fails is retried by `settle` on the next poll, so an
 * event raised only by a change (a swap, a connection OK again) is not lost with the poll that
 * saw it. A put that reached the inbox but whose answer was lost is put again: the same content
 * under the same id is a no-op there.
 */
export function inboxTeller(
  inbox: Inbox,
  store: TellStore,
  now: () => Date,
  baseUrl: string | null,
  log: (msg: string) => void = () => {},
): Teller {
  return {
    async notify(event, trip, view) {
      const tell = tellOf(event, { trip, view, now: now(), baseUrl });
      store.recordTell(event.slot, ident('change', tell), JSON.stringify(tell), event.dedupeKey);
      await settleTells(inbox, store, log, event.slot);
    },
    settle: () => settleTells(inbox, store, log),
  };
}
