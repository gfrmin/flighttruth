// Flight changes as tells in the owner's inbox (gfrmin/inbox-protocol; src/inbox.ts).
//
// One item per thing (inbox-protocol, "What an agent must do", 10 and 11): a flight leg, or a
// connection, is a slot, and a slot shows at most one tell. An event that needs the owner becomes
// the slot's tell -- the trip and what changed as its title, the detail as its body -- and the
// tell before it is withdrawn in the same run. An event that ends what the tell said withdraws it
// and puts nothing: leaving the gate or taking off ends a tell about the departure, landing ends
// any tell, a connection fine again ends its tell. An event that needs nothing from the owner (a
// plane assigned) leaves the inbox alone. While a flight is cancelled or diverted, only news of
// that touches its tell (src/alerts.ts, heldByDisruption).
// A trip no longer watched -- finished, or stopped by the owner -- needs nothing more from them,
// so every one of its tells is withdrawn (endTrip).
//
// A tell is urgent -- it rings the owner's phone -- only when the event is pressing (cancelled,
// diverted, a tight connection, a moved departure) and today is a travel day for its trip.

import type { AlertEvent } from './alerts.js';
import { airportTimezone } from './airports.js';
import { ident, LIMITS, plain, Refused, type Inbox, type Tell } from './inbox.js';
import type { Store, Trip } from './store.js';
import { localDate, localToUtc } from './time.js';
import type { TripView } from './trip.js';

const zoneOf = (airport: string | null | undefined): string => (airport && airportTimezone(airport)) || 'UTC';

const dayAfter = (date: string): string => new Date(Date.parse(`${date}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
/** The instant `date` ends in `tz`. */
const endOfDay = (date: string, tz: string): number => Date.parse(localToUtc(dayAfter(date), '00:00', tz));

/**
 * When the travel day `now` falls on ends, or null when `now` is not on a day the owner travels
 * on this trip. A travel day is one on which some leg leaves, by the clock where it leaves, or
 * lands, by the clock where it lands (an overnight leg).
 */
export function travelDayEnds(trip: Trip, view: TripView | null, now: Date): Date | null {
  const ends = trip.legs.flatMap((leg) => {
    const seen = view?.legs[leg.seq];
    const from = zoneOf(seen?.origin);
    const to = zoneOf(seen?.destination);
    const lands = seen?.arrival.best ?? seen?.arrival.scheduled;
    const landsOn = lands ? localDate(lands.utc, to) : null;
    return [
      ...(leg.date === localDate(now, from) ? [endOfDay(leg.date, from)] : []),
      ...(landsOn && landsOn === localDate(now, to) ? [endOfDay(landsOn, to)] : []),
    ];
  });
  return ends.length > 0 ? new Date(Math.max(...ends)) : null;
}

/** Whether `now` falls on a day the owner travels on this trip (see travelDayEnds). */
export const isTravelDay = (trip: Trip, view: TripView | null, now: Date): boolean => travelDayEnds(trip, view, now) !== null;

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

type TellStore = Pick<Store, 'recordTell' | 'recordClear' | 'restateTell' | 'unsettledTells' | 'markTellPut' | 'markTellWithdrawn'>;

/** Statuses that say the tell itself can never be taken: it is set aside, not tried again. */
const NEVER_TAKEN = new Set([400, 413]);

/**
 * Brings the inbox in line with the tells written down, for one slot or all:
 * 1. A newest tell that has not gone through and was urgent for a travel day now over is written
 *    again without `urgent` (a new id, newer in its slot), so a late tell does not ring.
 * 2. The newest tell of each slot that has not gone through is put. An earlier tell that never
 *    went through is never put, so a replaced urgent tell does not ring either.
 * 3. Every earlier tell of a slot whose newest is in is withdrawn. This also withdraws a tell
 *    whose put reached the inbox though its answer was lost, so a slot ends with one tell open.
 *    When the newest is a clear, the slot ends with none, and the clear itself is then settled.
 *    A clear was never in the inbox, so it is only marked, never withdrawn there.
 * A 400 or 413 sets the tell aside, said once. Anything else the inbox answers, or no answer,
 * throws and leaves the rest for the next poll, which says it again.
 */
async function settleTells(inbox: Inbox, store: TellStore, now: Date, log: (msg: string) => void, slot?: string): Promise<void> {
  for (const t of store.unsettledTells(slot).filter((t) => t.newest && !t.put && t.ringsUntil && now.getTime() >= Date.parse(t.ringsUntil))) {
    const { urgent: _urgent, ...calm } = JSON.parse(t.content!) as Tell;
    store.restateTell(t, ident('change', calm), JSON.stringify(calm));
  }
  for (const t of store.unsettledTells(slot).filter((t) => t.newest && !t.put)) {
    try {
      await inbox.put(t.id, JSON.parse(t.content!) as Tell);
      store.markTellPut(t.id);
    } catch (err) {
      if (!(err instanceof Refused && NEVER_TAKEN.has(err.status))) throw err;
      log(`inbox refused tell ${t.id} (${err.message}); setting it aside`);
      store.markTellWithdrawn(t.id);
    }
  }
  const settled = store.unsettledTells(slot);
  const putNewest = new Set(settled.filter((t) => t.newest && t.put).map((t) => t.slot));
  for (const t of settled.filter((t) => !t.newest && putNewest.has(t.slot))) {
    if (!t.clears) await inbox.withdraw(t.id);
    store.markTellWithdrawn(t.id);
  }
  for (const t of store.unsettledTells(slot).filter((t) => t.clears)) store.markTellWithdrawn(t.id);
}

export interface Teller {
  /** Writes down what the event does to its slot and settles the slot; throws when the inbox could not be reached. */
  notify: Notify;
  /** Settles every slot: what failed earlier is put or withdrawn now. Run once per tick and per poll. */
  settle: () => Promise<void>;
  /** Withdraws every item of a trip that has ended; throws when the inbox could not be reached. */
  endTrip: (tripId: number) => Promise<void>;
}

/**
 * Each event's tell is written down (id, slot, content, when its urgency lapses) before anything
 * is sent, then its slot is settled. An event raised again keeps the tell first written for it.
 * A put or withdrawal that fails is retried by `settle` on the next poll, so an event raised only
 * by a change (a swap, a connection OK again) is not lost with the poll that saw it. A put that
 * reached the inbox but whose answer was lost is put again: the same content under the same id
 * is a no-op there. Settling runs one at a time, so two polls never put or withdraw at once.
 */
export function inboxTeller(
  inbox: Inbox,
  store: TellStore,
  now: () => Date,
  baseUrl: string | null,
  log: (msg: string) => void = () => {},
): Teller {
  let queue: Promise<unknown> = Promise.resolve();
  const oneAtATime = (slot?: string): Promise<void> => {
    const run = queue.then(() => settleTells(inbox, store, now(), log, slot));
    queue = run.catch(() => {});
    return run;
  };
  return {
    async notify(event, trip, view) {
      if (event.inbox === 'none') return;
      if (event.inbox === 'clear') {
        // A clear that ends only the departure leaves an item about anything else standing.
        const shown = store.unsettledTells(event.slot).find((t) => t.newest);
        if (event.topic === 'departure' && shown?.topic !== 'departure') return;
        store.recordClear(event.slot, event.dedupeKey);
      } else {
        const at = now();
        const tell = tellOf(event, { trip, view, now: at, baseUrl });
        const ringsUntil = tell.urgent ? travelDayEnds(trip, view, at)?.toISOString() ?? null : null;
        store.recordTell(event.slot, ident('change', tell), JSON.stringify(tell), event.dedupeKey, ringsUntil, event.topic ?? 'flight');
      }
      await oneAtATime(event.slot);
    },
    settle: () => oneAtATime(),
    // Nothing about a trip that is over needs the owner (inbox-protocol, rule 10), so each of its
    // slots gets a clear. The clear is keyed to the tell it ends, so a trip watched again and
    // ended again is cleared again.
    async endTrip(tripId) {
      const shown = store.unsettledTells().filter((t) => t.newest && !t.clears && t.slot.startsWith(`t${tripId}:`));
      for (const t of shown) store.recordClear(t.slot, `ended:${t.id}`);
      if (shown.length > 0) await oneAtATime();
    },
  };
}
