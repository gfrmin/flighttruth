import type { LegView, LocalTime, TripView } from './trip.js';

/**
 * What an event does to its slot's one item in the inbox (inbox-protocol, rules 10 and 11):
 * - `put`: it needs the owner, so it becomes the slot's item, and the item before is withdrawn;
 * - `clear`: what the slot's item said is over (the flight left, landed, the connection is fine
 *   again), so the item is withdrawn and nothing is put;
 * - `none`: it needs nothing from the owner and leaves the item as it is (the trip page still
 *   shows it).
 */
export type InboxEffect = 'put' | 'clear' | 'none';

/**
 * What an item is about, and so what ends it: an item about the departure ends when the flight
 * leaves; one about the arrival, or the whole flight, only when it lands. For a clear, what it
 * ends: `departure` withdraws the slot's item only if that item is about the departure, `flight`
 * withdraws whatever is there.
 */
export type Topic = 'departure' | 'arrival' | 'flight';

export interface AlertEvent {
  dedupeKey: string;
  /** What this event is about: one flight leg, or one connection. A slot shows at most one item. */
  slot: string;
  inbox: InboxEffect;
  /** For a put, what the item is about; for a clear, what it ends. Unset means the whole thing. */
  topic?: Topic;
  title: string;
  message: string;
  /** Rings the owner when it happens on a travel day (cancelled, diverted, a tight connection, a moved departure). */
  pressing: boolean;
  /** When the thing being reported happened (UTC), for events about a moment in time. */
  at?: string;
}

function delayPhrase(scheduled: LocalTime | null, best: LocalTime | null): string {
  if (!scheduled || !best) return '';
  const minutes = Math.round((Date.parse(best.utc) - Date.parse(scheduled.utc)) / 60_000);
  if (Math.abs(minutes) < 5) return ' (on time)';
  return minutes > 0 ? ` (${minutes} min late)` : ` (${-minutes} min early)`;
}

/** The slot of one leg: the trip and the flight on its date. Every change to the leg shares it. */
export const legSlot = (tripId: number, leg: Pick<LegView, 'flightNumber' | 'date'>): string =>
  `t${tripId}:${leg.flightNumber}@${leg.date}`;

/**
 * The slot for "no source can see this leg": news about the watcher, not the flight, so it does
 * not replace what the leg's own slot shows (a flight that is cancelled may drop out of sources).
 */
export const blindSlot = (tripId: number, leg: Pick<LegView, 'flightNumber' | 'date'>): string =>
  `t${tripId}:blind:${leg.flightNumber}@${leg.date}`;

function tailEvents(tripId: number, prev: LegView | undefined, next: LegView): AlertEvent[] {
  if (!next.tailNumber || next.tailNumber === prev?.tailNumber) return [];
  const swapped = !!prev?.tailNumber;
  const type = next.aircraftType ? ` (${next.aircraftType})` : '';
  return [{
    dedupeKey: `t${tripId}:${next.flightNumber}:tail:${next.tailNumber}`,
    slot: legSlot(tripId, next),
    inbox: 'none', // the owner can do nothing about which plane flies
    title: swapped ? `${next.flightNumber} aircraft swapped` : `${next.flightNumber} aircraft assigned`,
    message: swapped
      ? `${next.flightNumber} now flies on ${next.tailNumber}${type}, was ${prev!.tailNumber}`
      : `${next.flightNumber} will fly on ${next.tailNumber}${type}`,
    pressing: false,
  }];
}

const atGate = (gate: string | null | undefined, terminal: string | null | undefined): string =>
  [gate && `gate ${gate}`, terminal && `terminal ${terminal}`].filter(Boolean).join(', ');

// One event per milestone, each recorded once: pushback and arrival at the gate are compared with
// the (gate-time) schedule; takeoff and landing are runway times, so they get no delay phrase.
// A milestone is a step going as planned, so it puts nothing; each one ends what an item about
// the leg's departure or arrival said, so it withdraws that item.
// Leaving the gate and taking off end news of the departure; landing and the gate end everything.
const ENDS: Record<string, Topic> = { pushback: 'departure', takeoff: 'departure', landed: 'flight', 'at-gate': 'flight' };

function milestoneEvents(tripId: number, prev: LegView | undefined, next: LegView): AlertEvent[] {
  const { flightNumber: f, milestones: m } = next;
  const was = prev?.milestones;
  const event = (kind: string, title: string, message: string, time: LocalTime): AlertEvent => ({
    dedupeKey: `t${tripId}:${f}:${kind}`, slot: legSlot(tripId, next), inbox: 'clear', topic: ENDS[kind], title: `${f} ${title}`, message, pressing: false, at: time.utc,
  });
  const events: AlertEvent[] = [];
  if (m.pushback && !was?.pushback) {
    const gate = next.departureGate ? ` gate ${next.departureGate} at` : '';
    events.push(event('pushback', 'left the gate', `${f} left${gate} ${next.origin ?? ''} ${m.pushback.local}${delayPhrase(next.departure.scheduled, m.pushback)}`, m.pushback));
  }
  if (m.takeoff && !was?.takeoff) {
    events.push(event('takeoff', 'took off', `${f} took off from ${next.origin ?? ''} ${m.takeoff.local}`, m.takeoff));
  }
  if (m.landing && !was?.landing) {
    events.push(event('landed', 'landed', `${f} landed at ${next.destination ?? ''} ${m.landing.local}`, m.landing));
  }
  if (m.atGate && !was?.atGate) {
    const where = atGate(next.arrivalGate, next.arrivalTerminal);
    const belt = next.baggage ? `. Baggage belt ${next.baggage}` : '';
    events.push(event('at-gate', 'at the gate', `${f} at ${where ? `${where}, ` : ''}${next.destination ?? ''} ${m.atGate.local}${delayPhrase(next.arrival.scheduled, m.atGate)}${belt}`, m.atGate));
  }
  return events;
}

const ESTIMATE_STEP_MS = 15 * 60_000;
const estimateBucket = (iso: string) =>
  new Date(Math.floor(Date.parse(iso) / ESTIMATE_STEP_MS) * ESTIMATE_STEP_MS).toISOString().slice(0, 16);

// A moved estimate, sent when it is 15+ min off schedule and has moved to a new 15-minute step
// since the last view -- so drift of a few minutes is not news. The departure's stops
// once the leg is off the ground, the arrival's once it has landed.
const ESTIMATES = [
  { end: 'departure', kind: 'etd', over: ['departed', 'landed'], title: 'departure moved', verb: 'now expected to leave', place: 'origin', pressing: true },
  { end: 'arrival', kind: 'eta', over: ['landed'], title: 'arrival estimate moved', verb: 'now expected', place: 'destination', pressing: false },
] as const;

function estimateEvents(tripId: number, prev: LegView | undefined, next: LegView): AlertEvent[] {
  return ESTIMATES.flatMap(({ end, kind, over, title, verb, place, pressing }) => {
    const eta = next[end].estimated;
    const scheduled = next[end].scheduled;
    if (!eta || !scheduled || (over as readonly string[]).includes(next.phase)) return [];
    if (Math.abs(Date.parse(eta.utc) - Date.parse(scheduled.utc)) < ESTIMATE_STEP_MS) return [];
    const bucket = estimateBucket(eta.utc);
    const prevEta = prev?.[end]?.estimated;
    if (prevEta && estimateBucket(prevEta.utc) === bucket) return [];
    return [{
      dedupeKey: `t${tripId}:${next.flightNumber}:${kind}:${bucket}`,
      slot: legSlot(tripId, next),
      inbox: 'put' as const,
      topic: end,
      title: `${next.flightNumber} ${title}`,
      message: `${next.flightNumber} ${verb} ${next[place] ?? ''} ${eta.local}${delayPhrase(scheduled, eta)}`,
      pressing,
    }];
  });
}

const DISRUPTIONS = [
  { kind: 'cancelled', pattern: /cancel/i },
  { kind: 'diverted', pattern: /divert/i },
] as const;

/** Whether the leg is reported cancelled or diverted now. */
export const disrupted = (leg: Pick<LegView, 'status'>): boolean => DISRUPTIONS.some(({ pattern }) => pattern.test(leg.status ?? ''));

function disruptionEvents(tripId: number, prev: LegView | undefined, next: LegView): AlertEvent[] {
  return DISRUPTIONS.filter(({ pattern }) => pattern.test(next.status ?? '') && !pattern.test(prev?.status ?? ''))
    .map(({ kind }) => ({
      dedupeKey: `t${tripId}:${next.flightNumber}:status:${kind}`,
      slot: legSlot(tripId, next),
      inbox: 'put' as const,
      topic: 'flight' as const,
      title: `${next.flightNumber} ${kind}`,
      message: `${next.flightNumber} ${next.origin ?? '?'} → ${next.destination ?? '?'} is reported ${next.status}`,
      pressing: true,
    }));
}

function connectionEvents(tripId: number, prev: TripView | null, next: TripView): AlertEvent[] {
  return next.connections.flatMap<AlertEvent>((conn, i) => {
    const wasAtRisk = prev?.connections[i]?.atRisk ?? false;
    if (conn.atRisk === wasAtRisk || conn.bestMinutes === null) return [];
    const bucket = Math.floor(conn.bestMinutes / 15) * 15;
    return conn.atRisk
      ? [{
          dedupeKey: `t${tripId}:conn${i}:risk:${bucket}`,
          slot: `t${tripId}:conn${i}`,
          inbox: 'put',
          title: `Connection at ${conn.atAirport ?? '?'} is tight`,
          message: `Only ${conn.bestMinutes} min to connect at ${conn.atAirport ?? '?'} (scheduled ${conn.scheduledMinutes ?? '?'} min)`,
          pressing: true,
        }]
      : [{
          dedupeKey: `t${tripId}:conn${i}:ok:${bucket}`,
          slot: `t${tripId}:conn${i}`,
          inbox: 'clear', // good news needs nothing from the owner: the tight item goes
          title: `Connection at ${conn.atAirport ?? '?'} looks OK again`,
          message: `${conn.bestMinutes} min to connect at ${conn.atAirport ?? '?'}`,
          pressing: false,
        }];
  });
}

/**
 * At most one put per slot: the first in the list, so the list is ranked -- a cancellation
 * outranks a moved departure, which outranks a moved arrival. The others still reach the trip page.
 */
export const onePut = (events: AlertEvent[]): AlertEvent[] =>
  events.map((e, i) => (e.inbox === 'put' && events.findIndex((o) => o.inbox === 'put' && o.slot === e.slot) !== i ? { ...e, inbox: 'none' } : e));

/**
 * While a leg is cancelled or diverted, that is what its item says, across polls: no estimate,
 * milestone or guess puts into its slot or clears it. Only news of the disruption itself (the one
 * put about the whole flight) does.
 */
export const heldByDisruption = (leg: Pick<LegView, 'status'>, events: AlertEvent[]): AlertEvent[] =>
  disrupted(leg) ? events.map((e) => (e.inbox === 'put' && e.topic === 'flight' ? e : { ...e, inbox: 'none' })) : events;

/** Pure diff of two trip views into alert events. Deduping against already-sent alerts is the poller's job. */
export function diffTripViews(tripId: number, prev: TripView | null, next: TripView): AlertEvent[] {
  const legEvents = next.legs.flatMap((leg, i) => heldByDisruption(leg, [
    ...tailEvents(tripId, prev?.legs[i], leg),
    ...milestoneEvents(tripId, prev?.legs[i], leg),
    ...onePut([...disruptionEvents(tripId, prev?.legs[i], leg), ...estimateEvents(tripId, prev?.legs[i], leg)]),
  ]));
  return [...legEvents, ...connectionEvents(tripId, prev, next)];
}
