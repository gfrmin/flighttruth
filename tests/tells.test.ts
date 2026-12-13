import { describe, it, expect, afterEach, vi } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { diffTripViews, type AlertEvent } from '../src/alerts.js';
import { createInbox, type State } from '../src/inbox.js';
import { openStore, type Store, type Trip } from '../src/store.js';
import { inboxTeller, isTravelDay, tellOf, travelDayEnds } from '../src/tells.js';
import { ownerNotify } from '../src/server.js';
import { createTripPoller, pollTrip, type PollerDeps } from '../src/poller.js';
import { deriveTripView, type LegSnapshot, type TripView } from '../src/trip.js';

// An invented two-leg trip: TLV → AUH → HKG on 2026-10-10.
const emptyLeg = (flightNumber: string): LegSnapshot => ({
  flightNumber, date: '2026-10-10', origin: null, destination: null,
  scheduledDeparture: null, actualDeparture: null, scheduledArrival: null, actualArrival: null,
  status: null, tailNumber: null, aircraftType: null,
});
const legA: LegSnapshot = {
  ...emptyLeg('EY101'), origin: 'TLV', destination: 'AUH', tailNumber: 'A6-XAA',
  scheduledDeparture: '2026-10-10T12:05:00.000Z', scheduledArrival: '2026-10-10T15:20:00.000Z', status: 'Scheduled',
};
const legB: LegSnapshot = {
  ...emptyLeg('EY102'), origin: 'AUH', destination: 'HKG',
  scheduledDeparture: '2026-10-10T17:10:00.000Z', scheduledArrival: '2026-10-11T01:00:00.000Z', status: 'Scheduled',
};
const view = (a: LegSnapshot = legA, b: LegSnapshot = legB) => deriveTripView([a, b]);
const BASE = view();

// One event of each kind that needs the owner, so puts a tell.
const KINDS: Record<string, { after: TripView; pressing: boolean }> = {
  'ETA moved': { after: view(legA, { ...legB, estimatedArrival: '2026-10-11T01:40:00.000Z' }), pressing: false },
  'departure moved': { after: view(legA, { ...legB, estimatedDeparture: '2026-10-10T17:40:00.000Z' }), pressing: true },
  cancelled: { after: view(legA, { ...legB, status: 'Cancelled' }), pressing: true },
  diverted: { after: view({ ...legA, status: 'Diverted' }), pressing: true },
  'tight connection': { after: view({ ...legA, actualDeparture: '2026-10-10T13:00:00.000Z', actualArrival: '2026-10-10T16:30:00.000Z' }), pressing: true },
};
const eventOf = (kind: string): AlertEvent => {
  const events = diffTripViews(1, BASE, KINDS[kind].after).filter((e) => !e.at); // milestones are not the kind under test
  expect(events, kind).toHaveLength(1);
  return events[0];
};

const TRAVEL_DAY = new Date('2026-10-10T08:00:00.000Z');
const WEEK_BEFORE = new Date('2026-10-03T08:00:00.000Z');

/** An inbox held to PROTOCOL.md's rules for put and withdraw, reached through the real client. */
function stubInbox() {
  const items = new Map<string, { content: string; state: State }>();
  const calls: { method: string; id: string }[] = [];
  let lose = false;
  let refuse = new Set<string>();
  const answers: { method: string; status: number }[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const id = decodeURIComponent(url.split('/v1/items/')[1]);
    calls.push({ method: init.method!, id });
    if (refuse.has(init.method!)) throw new TypeError('fetch failed'); // the inbox never saw it
    const given = answers.findIndex((a) => a.method === init.method);
    if (given >= 0) {
      const [{ status }] = answers.splice(given, 1); // answered without acting
      return new Response(JSON.stringify({ error: `status ${status}` }), { status });
    }
    const reply = (status: number, body: object) => new Response(JSON.stringify(body), { status });
    const have = items.get(id);
    let answer: Response;
    if (init.method === 'PUT') {
      const content = init.body as string;
      if (!have) items.set(id, { content, state: 'open' });
      answer = have && have.content !== content ? reply(409, { error: 'other content', state: have.state }) : reply(200, { state: items.get(id)!.state });
    } else if (!have) {
      answer = reply(404, { error: 'no such item' });
    } else {
      if (have.state === 'open' || have.state === 'answered') have.state = 'withdrawn';
      answer = reply(200, { state: have.state });
    }
    if (lose) throw new TypeError('fetch failed'); // the inbox acted, but its answer was lost
    return answer;
  }) as unknown as typeof fetch;
  return {
    inbox: createInbox('https://inbox.example:6170', 'tok', fetchImpl),
    items, calls,
    loseAnswers: (on: boolean) => { lose = on; },
    /** The inbox cannot be reached for these methods, and acts on none of them. */
    down: (...methods: string[]) => { refuse = new Set(methods); },
    /** The next call by `method` is answered `status`, and the inbox does nothing. */
    answer: (method: string, status: number) => { answers.push({ method, status }); },
    sent: (id: string) => JSON.parse(items.get(id)!.content),
  };
}

let store: Store;
afterEach(() => {
  try { store?.close(); } catch { /* closed already */ }
  vi.unstubAllGlobals();
});

function setup(now: Date, baseUrl: string | null = null) {
  store = openStore(':memory:');
  const trip = store.addTrip('Hong Kong', [{ flightNumber: 'EY101', date: '2026-10-10' }, { flightNumber: 'EY102', date: '2026-10-10' }]);
  const stub = stubInbox();
  const logged: string[] = [];
  let clock = now;
  const teller = inboxTeller(stub.inbox, store, () => clock, baseUrl, (m) => logged.push(m));
  return { trip, stub, logged, setNow: (d: Date) => { clock = d; }, ...teller };
}

describe('a flight change as a tell', () => {
  for (const kind of Object.keys(KINDS)) {
    it(`${kind}: a tell with the trip and what changed as its title, urgent only if pressing on a travel day`, async () => {
      for (const [now, travelling] of [[TRAVEL_DAY, true], [WEEK_BEFORE, false]] as const) {
        const { trip, stub, notify } = setup(now);
        const event = eventOf(kind);
        expect(event.pressing, kind).toBe(KINDS[kind].pressing);
        await notify(event, trip, KINDS[kind].after);
        expect(stub.items.size).toBe(1);
        const [id] = stub.items.keys();
        expect(id).toMatch(/^change\.[0-9a-f]{16}$/);
        const sent = stub.sent(id);
        expect(sent.title).toBe(`Hong Kong: ${event.title}`);
        expect(sent.body).toBe(event.message);
        expect(sent.urgent ?? false, `${kind}, travel day ${travelling}`).toBe(KINDS[kind].pressing && travelling);
      }
    });
  }

  it('puts nothing for a change that needs nothing from the owner', async () => {
    const { trip, stub, notify } = setup(TRAVEL_DAY);
    const swapped = view({ ...legA, tailNumber: 'A6-XCC' });
    const [swap] = diffTripViews(1, BASE, swapped);
    expect([swap.title, swap.inbox]).toEqual(['EY101 aircraft swapped', 'none']);
    await notify(swap, trip, swapped);
    expect(stub.calls).toEqual([]);
    expect(store.unsettledTells()).toEqual([]);
  });

  it('is never urgent on a day the trip does not travel, whatever the change', async () => {
    const { trip, stub, notify } = setup(WEEK_BEFORE);
    for (const kind of Object.keys(KINDS)) await notify(eventOf(kind), trip, KINDS[kind].after);
    expect(stub.items.size).toBe(Object.keys(KINDS).length);
    expect([...stub.items.keys()].map((id) => stub.sent(id).urgent ?? false)).toEqual(Object.keys(KINDS).map(() => false));
  });

  it('links to the trip page only when the page is served over https', () => {
    const trip = { id: 4, label: 'x', legs: [] } as unknown as Trip;
    const event = eventOf('cancelled');
    expect(tellOf(event, { trip, view: BASE, now: WEEK_BEFORE, baseUrl: 'https://flights.example/' }).link).toBe('https://flights.example/trips.html?id=4');
    expect(tellOf(event, { trip, view: BASE, now: WEEK_BEFORE, baseUrl: 'http://flights.example:3000' }).link).toBeUndefined();
    expect(tellOf(event, { trip, view: BASE, now: WEEK_BEFORE, baseUrl: null }).link).toBeUndefined();
  });

  it('passes words from outside through plain(), with a fallback title', () => {
    const trip = { id: 1, label: 'Trip‮ evil\x07', legs: [] } as unknown as Trip;
    const event = { ...eventOf('cancelled'), title: '​', message: 'a\x00b\n\nc' };
    expect(tellOf(event, { trip, view: BASE, now: WEEK_BEFORE, baseUrl: null })).toEqual({ title: 'Trip evil: Flight change', body: 'a b\n\nc' });
  });
});

describe('the travel-day rule', () => {
  const trip = { id: 1, label: 't', legs: [{ seq: 0, flightNumber: 'EY101', date: '2026-10-10' }, { seq: 1, flightNumber: 'EY102', date: '2026-10-10' }] } as unknown as Trip;

  it('is the day a leg leaves, where it leaves from', () => {
    expect(isTravelDay(trip, BASE, new Date('2026-10-09T21:30:00.000Z'))).toBe(true); // 00:30 on the 10th in TLV
    expect(isTravelDay(trip, BASE, new Date('2026-10-09T20:30:00.000Z'))).toBe(true); // 23:30 on the 9th in TLV, but 00:30 on the 10th in AUH
    expect(isTravelDay(trip, BASE, new Date('2026-10-09T19:30:00.000Z'))).toBe(false); // the 9th in TLV and in AUH
  });

  it('is also the day an overnight leg lands, where it lands', () => {
    expect(isTravelDay(trip, BASE, new Date('2026-10-11T10:00:00.000Z'))).toBe(true); // 18:00 on the 11th in HKG
    expect(isTravelDay(trip, BASE, new Date('2026-10-11T16:30:00.000Z'))).toBe(false); // 00:30 on the 12th in HKG
  });

  it('falls back to the leg dates in UTC before any source has the flights', () => {
    expect(isTravelDay(trip, null, new Date('2026-10-10T23:00:00.000Z'))).toBe(true);
    expect(isTravelDay(trip, null, new Date('2026-10-11T00:30:00.000Z'))).toBe(false);
  });
});

describe('one item for one flight', () => {
  const eta = (at: string) => view(legA, { ...legB, estimatedArrival: at });

  it('withdraws the earlier tell for the same flight in the same run', async () => {
    const { trip, stub, notify } = setup(TRAVEL_DAY);
    const first = diffTripViews(1, BASE, eta('2026-10-11T01:40:00.000Z'))[0];
    const second = diffTripViews(1, eta('2026-10-11T01:40:00.000Z'), eta('2026-10-11T02:10:00.000Z'))[0];
    expect(second.slot).toBe(first.slot);
    await notify(first, trip, eta('2026-10-11T01:40:00.000Z'));
    await notify(second, trip, eta('2026-10-11T02:10:00.000Z'));
    const [a, b] = stub.items.keys();
    expect([stub.items.get(a)!.state, stub.items.get(b)!.state]).toEqual(['withdrawn', 'open']);
    expect(stub.calls.map((c) => c.method)).toEqual(['PUT', 'PUT', 'DELETE']);
  });

  it('withdraws the tight-connection tell once the connection looks OK again', async () => {
    const { trip, stub, notify } = setup(TRAVEL_DAY);
    const tight = KINDS['tight connection'].after;
    const ok = view({ ...legA, actualDeparture: '2026-10-10T13:00:00.000Z' });
    await notify(diffTripViews(1, ok, tight).find((e) => e.slot === 't1:conn0')!, trip, tight);
    await notify(diffTripViews(1, tight, ok).find((e) => e.slot === 't1:conn0')!, trip, ok);
    expect([...stub.items.values()].map((i) => [JSON.parse(i.content).urgent ?? false, i.state])).toEqual([[true, 'withdrawn']]);
    expect(stub.calls.map((c) => c.method)).toEqual(['PUT', 'DELETE']);
    expect(store.unsettledTells()).toEqual([]);
  });

  it('replaces each change to a flight with the next, and leaves other flights and connections standing', async () => {
    const { trip, stub, notify } = setup(TRAVEL_DAY);
    for (const kind of Object.keys(KINDS)) await notify(eventOf(kind), trip, KINDS[kind].after);
    // ETA moved, departure moved and cancelled are all EY102: each replaces the one before.
    expect([...stub.items.values()].map((i) => [JSON.parse(i.content).title.replace('Hong Kong: ', ''), i.state])).toEqual([
      ['EY102 arrival estimate moved', 'withdrawn'],
      ['EY102 departure moved', 'withdrawn'],
      ['EY102 cancelled', 'open'],
      ['EY101 diverted', 'open'],
      ['Connection at AUH is tight', 'open'],
    ]);
    expect(stub.calls.map((c) => c.method)).toEqual(['PUT', 'PUT', 'DELETE', 'PUT', 'DELETE', 'PUT', 'PUT']);
  });

  it('withdraws an earlier tell whose put reached the inbox though its answer was lost', async () => {
    const { trip, stub, notify } = setup(TRAVEL_DAY);
    stub.loseAnswers(true);
    await expect(notify(diffTripViews(1, BASE, eta('2026-10-11T01:40:00.000Z'))[0], trip, BASE)).rejects.toThrow();
    stub.loseAnswers(false);
    await notify(diffTripViews(1, eta('2026-10-11T01:40:00.000Z'), eta('2026-10-11T02:10:00.000Z'))[0], trip, BASE);
    expect([...stub.items.values()].map((i) => i.state)).toEqual(['withdrawn', 'open']);
  });

  it('lets a tell the owner has already seen stay seen', async () => {
    const { trip, stub, notify } = setup(TRAVEL_DAY);
    await notify(diffTripViews(1, BASE, eta('2026-10-11T01:40:00.000Z'))[0], trip, BASE);
    stub.items.values().next().value!.state = 'seen';
    await notify(diffTripViews(1, eta('2026-10-11T01:40:00.000Z'), eta('2026-10-11T02:10:00.000Z'))[0], trip, BASE);
    expect([...stub.items.values()].map((i) => i.state)).toEqual(['seen', 'open']);
    expect(store.unsettledTells(diffTripViews(1, BASE, eta('2026-10-11T01:40:00.000Z'))[0].slot)).toHaveLength(1);
  });
});

describe('the poller with the inbox', () => {
  const lookupOf = (snapshot: Record<string, LegSnapshot>): PollerDeps['lookup'] => async (q) => ({
    query: q, fetchedAt: '', codeshareFlightNumbers: [],
    distributions: Object.entries(snapshot[q.query]).filter(([k, v]) => v !== null && !['flightNumber', 'date'].includes(k)).map(([field, value]) => ({
      field: field as never, values: [{ value: String(value), weight: 1, sources: ['flightstats'] }], unconfirmed: true, paywalledAt: [],
    })),
    sourceResults: [{ source: 'flightstats', fetchedAt: '', fields: {} }],
  });

  it('leaves an event unsent while the inbox is down, and tells it once the inbox is back', async () => {
    const { trip, stub, notify, settle } = setup(TRAVEL_DAY);
    const deps: PollerDeps = {
      store, notify, settle, now: () => TRAVEL_DAY, log: () => {},
      lookup: lookupOf({ EY101: legA, EY102: { ...legB, status: 'Cancelled' } }),
    };
    stub.loseAnswers(true);
    await pollTrip(trip, deps);
    expect(store.hasAlert('t1:EY102:status:cancelled')).toBe(false);
    stub.loseAnswers(false);
    await pollTrip(store.getTrip(trip.id)!, deps);
    expect(store.hasAlert('t1:EY102:status:cancelled')).toBe(true);
    const cancelled = [...stub.items.values()].map((i) => JSON.parse(i.content)).filter((t) => t.title.endsWith('EY102 cancelled'));
    expect(cancelled).toEqual([{ title: 'Hong Kong: EY102 cancelled', body: 'EY102 AUH → HKG is reported Cancelled', urgent: true }]);
  });

  // Events from a change alone (a swap, a connection OK again) are not raised again once the
  // poll that saw the change has saved its view: what did not reach the inbox is retried anyway.
  const polls = (sequence: Record<string, LegSnapshot>[]) => {
    let i = 0;
    const lookup: PollerDeps['lookup'] = async (q) => lookupOf(sequence[Math.min(i, sequence.length - 1)])(q);
    return { lookup, next: () => { i += 1; } };
  };
  const tight = { EY101: { ...legA, actualDeparture: '2026-10-10T13:00:00.000Z', actualArrival: '2026-10-10T16:30:00.000Z' }, EY102: legB };
  const ok = { EY101: { ...legA, actualDeparture: '2026-10-10T13:00:00.000Z' }, EY102: legB };
  const connTells = (stub: ReturnType<typeof stubInbox>) => [...stub.items.values()]
    .map((i) => ({ ...JSON.parse(i.content), state: i.state }))
    .filter((t) => t.title.includes('Connection'))
    .map((t) => [t.title.replace('Hong Kong: ', ''), t.urgent ?? false, t.state]);

  it("withdraws the tight-connection tell on a later poll when the withdrawal failed at 'OK again'", async () => {
    const { trip, stub, notify, settle } = setup(TRAVEL_DAY);
    const seq = polls([tight, ok]);
    const deps: PollerDeps = { store, notify, settle, now: () => TRAVEL_DAY, log: () => {}, lookup: seq.lookup };
    await pollTrip(trip, deps);
    seq.next();
    stub.down('DELETE');
    await pollTrip(store.getTrip(trip.id)!, deps);
    expect(connTells(stub)).toEqual([['Connection at AUH is tight', true, 'open']]);
    stub.down();
    await pollTrip(store.getTrip(trip.id)!, deps);
    expect(connTells(stub)).toEqual([['Connection at AUH is tight', true, 'withdrawn']]);
    expect(store.unsettledTells()).toEqual([]);
  });

  it('puts a moved departure on a later poll when its put failed', async () => {
    const { trip, stub, notify, settle } = setup(WEEK_BEFORE);
    const seq = polls([{ EY101: legA, EY102: legB }, { EY101: { ...legA, estimatedDeparture: '2026-10-10T12:45:00.000Z' }, EY102: legB }]);
    const deps: PollerDeps = { store, notify, settle, now: () => WEEK_BEFORE, log: () => {}, lookup: seq.lookup };
    await pollTrip(trip, deps);
    seq.next();
    stub.down('PUT');
    await pollTrip(store.getTrip(trip.id)!, deps);
    stub.down();
    await pollTrip(store.getTrip(trip.id)!, deps);
    const titles = [...stub.items.values()].map((i) => [JSON.parse(i.content).title, i.state]);
    expect(titles).toEqual([['Hong Kong: EY101 departure moved', 'open']]);
  });

  it('never puts a tell that a later one in its slot replaced before it got through', async () => {
    const { trip, stub, notify, settle } = setup(TRAVEL_DAY);
    const seq = polls([tight, ok]);
    const deps: PollerDeps = { store, notify, settle, now: () => TRAVEL_DAY, log: () => {}, lookup: seq.lookup };
    stub.down('PUT');
    await pollTrip(trip, deps);
    seq.next();
    stub.down();
    await pollTrip(store.getTrip(trip.id)!, deps);
    await pollTrip(store.getTrip(trip.id)!, deps);
    expect(connTells(stub)).toEqual([]);
    expect(store.unsettledTells()).toEqual([]);
  });

  // The flight from the issue, poll by poll: every change is recorded on the trip page, but the
  // inbox only ever shows one item for the flight, replaced in the run that saw the change.
  /** EY101 polled through the real poller and store: each run changes the leg, polls, and says what the inbox was asked and shows. */
  const flight = (extra: Partial<PollerDeps> = {}) => {
    const { trip, stub, notify, settle } = setup(TRAVEL_DAY);
    let clock = TRAVEL_DAY;
    let legNow: LegSnapshot = legA;
    const deps: PollerDeps = {
      store, notify, settle, now: () => clock, log: () => {},
      lookup: async (q) => lookupOf({ EY101: legNow, EY102: legB })(q),
      ...extra,
    };
    const open = () => [...stub.items.values()].filter((i) => i.state === 'open').map((i) => JSON.parse(i.content).title.replace('Hong Kong: ', ''));
    const run = async (at: string, change: Partial<LegSnapshot>) => {
      clock = new Date(at);
      legNow = { ...legNow, ...change };
      const before = stub.calls.length;
      await pollTrip(store.getTrip(trip.id)!, deps);
      return { calls: stub.calls.slice(before).map((c) => c.method), open: open() };
    };
    return { trip, run };
  };

  it('leaves one item for one flight, from the first estimate to the gate', async () => {
    const { trip, run } = flight();
    const steps = [
      // the plane is assigned: the owner can do nothing about it
      [await run('2026-10-10T08:00:00.000Z', {}), [], []],
      // the arrival estimate moves a few minutes
      [await run('2026-10-10T09:00:00.000Z', { estimatedArrival: '2026-10-10T15:25:00.000Z' }), [], []],
      // the departure slips 40 minutes, and the arrival with it: one item, not two
      [await run('2026-10-10T10:00:00.000Z', { estimatedDeparture: '2026-10-10T12:45:00.000Z', estimatedArrival: '2026-10-10T15:40:00.000Z' }), ['PUT'], ['EY101 departure moved']],
      // it slips again: the new item, and the one before withdrawn, in the same run
      [await run('2026-10-10T11:00:00.000Z', { estimatedDeparture: '2026-10-10T13:10:00.000Z', estimatedArrival: '2026-10-10T15:50:00.000Z' }), ['PUT', 'DELETE'], ['EY101 departure moved']],
      // the aircraft is swapped
      [await run('2026-10-10T11:05:00.000Z', { tailNumber: 'A6-XCC' }), [], ['EY101 departure moved']],
      // it leaves the gate and takes off: the departure is no longer news
      [await run('2026-10-10T13:20:00.000Z', { gateDeparture: '2026-10-10T13:05:00.000Z', actualDeparture: '2026-10-10T13:15:00.000Z' }), ['DELETE'], []],
      // in the air, the arrival estimate moves on by a step
      [await run('2026-10-10T14:00:00.000Z', { estimatedArrival: '2026-10-10T16:00:00.000Z' }), ['PUT'], ['EY101 arrival estimate moved']],
      // it lands: the last item is withdrawn
      [await run('2026-10-10T16:05:00.000Z', { actualArrival: '2026-10-10T15:58:00.000Z' }), ['DELETE'], []],
      // at the gate
      [await run('2026-10-10T16:15:00.000Z', { gateArrival: '2026-10-10T16:06:00.000Z' }), [], []],
    ] as const;
    expect(steps.map(([got]) => got)).toEqual(steps.map(([, calls, open]) => ({ calls, open })));
    const timeline = store.listAlerts(trip.id).map((a) => [a.title, a.pushed]).reverse();
    expect(timeline).toEqual([
      ['EY101 aircraft assigned', false],
      ['EY101 departure moved', true],
      ['EY101 arrival estimate moved', false],
      ['EY101 departure moved', true],
      ['EY101 arrival estimate moved', false],
      ['EY101 aircraft swapped', false],
      ['EY101 left the gate', false],
      ['EY101 took off', false],
      ['EY101 arrival estimate moved', true],
      ['EY101 landed', false],
      ['EY101 at the gate', false],
    ]);
    expect(store.unsettledTells()).toEqual([]);
  });

  it('keeps a cancelled flight saying cancelled, whatever estimates come after', async () => {
    const { run } = flight();
    const steps = [
      [await run('2026-10-10T08:00:00.000Z', { status: 'Cancelled' }), ['PUT'], ['EY101 cancelled']],
      [await run('2026-10-10T09:00:00.000Z', { estimatedDeparture: '2026-10-10T12:45:00.000Z' }), [], ['EY101 cancelled']],
      [await run('2026-10-10T10:00:00.000Z', { estimatedArrival: '2026-10-10T16:10:00.000Z' }), [], ['EY101 cancelled']],
    ] as const;
    expect(steps.map(([got]) => got)).toEqual(steps.map(([, calls, open]) => ({ calls, open })));
  });

  it('keeps a diverted flight saying diverted once it has landed', async () => {
    const { run } = flight();
    const steps = [
      [await run('2026-10-10T12:20:00.000Z', { actualDeparture: '2026-10-10T12:15:00.000Z' }), [], []],
      [await run('2026-10-10T14:00:00.000Z', { status: 'Diverted' }), ['PUT'], ['EY101 diverted']],
      [await run('2026-10-10T14:40:00.000Z', { actualArrival: '2026-10-10T14:35:00.000Z' }), [], ['EY101 diverted']],
      [await run('2026-10-10T14:50:00.000Z', { gateArrival: '2026-10-10T14:45:00.000Z' }), [], ['EY101 diverted']],
    ] as const;
    expect(steps.map(([got]) => got)).toEqual(steps.map(([, calls, open]) => ({ calls, open })));
  });

  it('lets a late-reported departure end news of the departure only, never of the arrival', async () => {
    const { run } = flight();
    const steps = [
      [await run('2026-10-10T12:20:00.000Z', { actualDeparture: '2026-10-10T12:15:00.000Z' }), [], []],
      [await run('2026-10-10T13:00:00.000Z', { estimatedArrival: '2026-10-10T16:00:00.000Z' }), ['PUT'], ['EY101 arrival estimate moved']],
      [await run('2026-10-10T13:10:00.000Z', { gateDeparture: '2026-10-10T12:05:00.000Z' }), [], ['EY101 arrival estimate moved']],
      [await run('2026-10-10T16:05:00.000Z', { actualArrival: '2026-10-10T15:58:00.000Z' }), ['DELETE'], []],
    ] as const;
    expect(steps.map(([got]) => got)).toEqual(steps.map(([, calls, open]) => ({ calls, open })));
  });

  it('keeps a late arrival standing when the flight leaves after it replaced the moved departure', async () => {
    const { run } = flight();
    const steps = [
      [await run('2026-10-10T10:00:00.000Z', { estimatedDeparture: '2026-10-10T12:45:00.000Z', estimatedArrival: '2026-10-10T15:40:00.000Z' }), ['PUT'], ['EY101 departure moved']],
      [await run('2026-10-10T11:00:00.000Z', { estimatedArrival: '2026-10-10T16:00:00.000Z' }), ['PUT', 'DELETE'], ['EY101 arrival estimate moved']],
      [await run('2026-10-10T12:50:00.000Z', { gateDeparture: '2026-10-10T12:45:00.000Z' }), [], ['EY101 arrival estimate moved']],
      [await run('2026-10-10T13:00:00.000Z', { actualDeparture: '2026-10-10T12:55:00.000Z' }), [], ['EY101 arrival estimate moved']],
    ] as const;
    expect(steps.map(([got]) => got)).toEqual(steps.map(([, calls, open]) => ({ calls, open })));
  });

  it("lets the airline's moved departure, not the inbound plane's guess, be the item when both come in one poll", async () => {
    const tightInbound = {
      previous: [{ flight: 'EY100', origin: 'AUH', destination: 'TLV', std: null, atd: null, sta: '2026-10-10T11:30:00.000Z', status: 'Estimated', arrival: '2026-10-10T11:50:00.000Z', arrivalDelay: 20, arrivalLocal: null }],
      turnMinutes: 15, minTurnMinutes: 35, tight: true,
    };
    const { run } = flight({ enrich: async (leg) => ({ trackRecord: null, rotation: leg.flightNumber === 'EY101' ? tightInbound : null }) as never });
    const got = await run('2026-10-10T10:00:00.000Z', { estimatedDeparture: '2026-10-10T12:45:00.000Z' });
    expect(got).toEqual({ calls: ['PUT'], open: ['EY101 departure moved'] });
    expect(store.listAlerts(1).map((a) => [a.title, a.pushed])).toContainEqual(["EY101's plane is running tight", false]);
  });
});

describe('what the inbox answers', () => {
  const cancelled = () => eventOf('cancelled');
  const open = (stub: ReturnType<typeof stubInbox>) => [...stub.items.values()].filter((i) => i.state === 'open').map((i) => JSON.parse(i.content).title);

  for (const status of [401, 403, 301, 404, 409]) {
    it(`keeps a tell the inbox answered ${status}, and puts it on the next settle`, async () => {
      const { trip, stub, notify, settle } = setup(TRAVEL_DAY);
      stub.answer('PUT', status);
      await expect(notify(cancelled(), trip, KINDS.cancelled.after)).rejects.toMatchObject({ status });
      expect(open(stub)).toEqual([]);
      await settle();
      expect(open(stub)).toEqual(['Hong Kong: EY102 cancelled']);
    });
  }

  it('says a 401 on every poll until the token is known, then tells (the probe)', async () => {
    const { trip, stub, notify, settle } = setup(TRAVEL_DAY);
    const logs: string[] = [];
    const deps: PollerDeps = {
      store, notify, settle, now: () => TRAVEL_DAY, log: (m) => logs.push(m),
      lookup: async (q) => ({ query: q, fetchedAt: '', codeshareFlightNumbers: [], distributions: [], sourceResults: [] }),
    };
    stub.answer('PUT', 401);
    await expect(notify(cancelled(), trip, KINDS.cancelled.after)).rejects.toMatchObject({ status: 401 });
    stub.answer('PUT', 401);
    await pollTrip(store.getTrip(trip.id)!, deps);
    expect(logs.filter((m) => m.includes('status 401'))).toHaveLength(1);
    await pollTrip(store.getTrip(trip.id)!, deps);
    expect(open(stub).filter((t) => t.endsWith('cancelled'))).toEqual(['Hong Kong: EY102 cancelled']);
  });

  for (const status of [400, 413]) {
    it(`sets aside a tell the inbox answered ${status}, says so once, and does not try it again`, async () => {
      const { trip, stub, notify, settle, logged } = setup(TRAVEL_DAY);
      stub.answer('PUT', status);
      await notify(cancelled(), trip, KINDS.cancelled.after);
      await settle();
      expect(stub.calls.filter((c) => c.method === 'PUT')).toHaveLength(1);
      expect(logged.filter((m) => m.includes('setting it aside'))).toHaveLength(1);
    });
  }
});

describe('an urgent tell held back past its travel day', () => {
  it('goes out not urgent, and the urgent one never does', async () => {
    const { trip, stub, notify, settle, setNow } = setup(TRAVEL_DAY);
    stub.down('PUT');
    await expect(notify(eventOf('cancelled'), trip, KINDS.cancelled.after)).rejects.toThrow();
    stub.down();
    setNow(new Date('2026-10-12T09:00:00.000Z')); // the trip's last travel day, the 11th in HKG, is over
    await settle();
    expect([...stub.items.values()].map((i) => [JSON.parse(i.content), i.state])).toEqual([
      [{ title: 'Hong Kong: EY102 cancelled', body: 'EY102 AUH → HKG is reported Cancelled' }, 'open'],
    ]);
    const slot = eventOf('cancelled').slot;
    expect(store.unsettledTells(slot).map((t) => [t.put, t.newest])).toEqual([[true, true]]);
  });

  it('still rings when it goes out before its travel day ends', async () => {
    const { trip, stub, notify, settle, setNow } = setup(TRAVEL_DAY);
    stub.down('PUT');
    await expect(notify(eventOf('cancelled'), trip, KINDS.cancelled.after)).rejects.toThrow();
    stub.down();
    setNow(new Date('2026-10-10T19:00:00.000Z'));
    await settle();
    expect([...stub.items.values()].map((i) => JSON.parse(i.content).urgent)).toEqual([true]);
  });

  it('knows when the travel day ends, by the latest clock it is a travel day on', () => {
    const trip = () => ({ id: 1, label: 't', legs: [{ seq: 0, flightNumber: 'EY101', date: '2026-10-10' }, { seq: 1, flightNumber: 'EY102', date: '2026-10-10' }] }) as unknown as Trip;
    expect(travelDayEnds(trip(), BASE, TRAVEL_DAY)?.toISOString()).toBe('2026-10-10T21:00:00.000Z'); // midnight in TLV, the later of TLV's and AUH's
    expect(travelDayEnds(trip(), BASE, new Date('2026-10-11T10:00:00.000Z'))?.toISOString()).toBe('2026-10-11T16:00:00.000Z'); // midnight in HKG
    expect(travelDayEnds(trip(), BASE, WEEK_BEFORE)).toBeNull();
  });
});

describe('settling', () => {
  it('runs one at a time, so two polls at once put a tell once', async () => {
    const { trip, stub, notify, settle } = setup(TRAVEL_DAY);
    stub.down('PUT');
    await expect(notify(eventOf('cancelled'), trip, KINDS.cancelled.after)).rejects.toThrow();
    stub.down();
    await Promise.all([settle(), settle(), settle()]);
    expect(stub.calls.filter((c) => c.method === 'PUT')).toHaveLength(2); // the failed one, then one
  });

  it('keeps going after a settle that failed', async () => {
    const { trip, stub, notify, settle } = setup(TRAVEL_DAY);
    stub.down('PUT');
    await expect(notify(eventOf('cancelled'), trip, KINDS.cancelled.after)).rejects.toThrow();
    await expect(settle()).rejects.toThrow();
    stub.down();
    await settle();
    expect([...stub.items.values()].map((i) => i.state)).toEqual(['open']);
  });
});

describe('a trip no longer watched', () => {
  // Items left in the inbox from before one slot per flight: several open at once in one slot.
  const leftover = (stub: ReturnType<typeof stubInbox>, slot: string, ids: string[]) => {
    for (const id of ids) {
      store.recordTell(slot, id, JSON.stringify({ title: id }), `${slot}:${id}`, null, 'flight');
      store.markTellPut(id);
      stub.items.set(id, { content: JSON.stringify({ title: id }), state: 'open' });
    }
  };
  const states = (stub: ReturnType<typeof stubInbox>) => Object.fromEntries([...stub.items].map(([id, i]) => [id, i.state]));
  const startPoller = (teller: Pick<PollerDeps, 'notify' | 'settle' | 'endTrip'>, logged: string[] = []) =>
    createTripPoller({
      store, ...teller, now: () => TRAVEL_DAY, log: (m) => logged.push(m),
      lookup: async () => { throw new Error('no trip is due, so nothing is looked up'); },
    }).start(5);

  it('withdraws every slot of a finished trip at startup, and leaves an active trip one item per slot', async () => {
    const { trip, stub, notify, settle, endTrip } = setup(TRAVEL_DAY);
    const active = store.addTrip('Bangkok', [{ flightNumber: 'EY406', date: '2026-10-11' }]);
    store.saveTripState(active.id, BASE, '2026-10-11T00:00:00.000Z'); // watched, not due yet
    store.setTripActive(trip.id, false);
    store.saveTripState(trip.id, BASE, null); // finished: no next poll
    leftover(stub, 't1:EY101@2026-10-10', ['a1', 'a2', 'a3']);
    leftover(stub, 't1:EY102@2026-10-10', ['b1']);
    leftover(stub, 't1:conn0', ['c1']);
    leftover(stub, `t${active.id}:EY406@2026-10-11`, ['d1', 'd2']);

    const stop = startPoller({ notify, settle, endTrip });
    await vi.waitFor(() => expect(store.unsettledTells().map((t) => t.id)).toEqual(['d2']));
    stop();
    expect(states(stub)).toEqual({
      a1: 'withdrawn', a2: 'withdrawn', a3: 'withdrawn', b1: 'withdrawn', c1: 'withdrawn',
      d1: 'withdrawn', d2: 'open',
    });
    expect(stub.calls.filter((c) => c.method === 'PUT')).toEqual([]); // ending a trip puts nothing
  });

  it('withdraws the items of a trip the owner stopped watching', async () => {
    const { trip, stub, notify, settle, endTrip } = setup(TRAVEL_DAY);
    leftover(stub, 't1:EY101@2026-10-10', ['a1']);
    store.saveTripState(trip.id, BASE, '2026-10-10T09:00:00.000Z');
    store.setTripActive(trip.id, false); // stopped before it was over: it still has a next poll
    const stop = startPoller({ notify, settle, endTrip });
    await vi.waitFor(() => expect(states(stub)).toEqual({ a1: 'withdrawn' }));
    stop();
  });

  it('tries again on the next tick when the inbox could not be reached', async () => {
    const { trip, stub, notify, settle, endTrip } = setup(TRAVEL_DAY);
    leftover(stub, 't1:EY101@2026-10-10', ['a1', 'a2']);
    store.setTripActive(trip.id, false);
    stub.down('DELETE');
    const logged: string[] = [];
    const stop = startPoller({ notify, settle, endTrip }, logged);
    await vi.waitFor(() => expect(logged.some((m) => m.startsWith('trip 1: withdrawing its items failed'))).toBe(true));
    expect(states(stub)).toEqual({ a1: 'open', a2: 'open' });
    stub.down();
    await vi.waitFor(() => expect(states(stub)).toEqual({ a1: 'withdrawn', a2: 'withdrawn' }));
    stop();
    expect(store.unsettledTells()).toEqual([]);
  });

  it("ends only the trip's own slots, not those of a trip whose id starts with the same digits", async () => {
    const { trip, stub, endTrip } = setup(TRAVEL_DAY);
    leftover(stub, 't1:EY101@2026-10-10', ['a1']);
    leftover(stub, 't12:EY406@2026-10-11', ['d1']);
    await endTrip(trip.id);
    expect(states(stub)).toEqual({ a1: 'withdrawn', d1: 'open' });
  });

  it('clears a trip watched again and ended again', async () => {
    const { trip, stub, notify, endTrip } = setup(TRAVEL_DAY);
    await notify(eventOf('cancelled'), trip, KINDS.cancelled.after);
    await endTrip(trip.id);
    await notify(eventOf('ETA moved'), trip, KINDS['ETA moved'].after); // the same flight's slot
    await endTrip(trip.id);
    expect([...stub.items.values()].map((i) => i.state)).toEqual(['withdrawn', 'withdrawn']);
    expect(store.unsettledTells()).toEqual([]);
  });
});

describe('where changes go', () => {
  const quiet = () => {};

  it('nowhere but the log when INBOX_URL is unset, even with an old NTFY_TOPIC', async () => {
    store = openStore(':memory:');
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const logged: string[] = [];
    const { notify } = ownerNotify({ NTFY_TOPIC: 'left-over-topic' }, store, () => TRAVEL_DAY, null, (m) => logged.push(m));
    const trip = store.addTrip('t', [{ flightNumber: 'EY102', date: '2026-10-10' }]);
    await notify(eventOf('cancelled'), trip, BASE);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(logged).toEqual(['[no INBOX_URL] EY102 cancelled: EY102 AUH → HKG is reported Cancelled']);
  });

  it('to the inbox, with the token from the systemd credential, when INBOX_URL is set', async () => {
    store = openStore(':memory:');
    const asked: { url: string; auth: string }[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      asked.push({ url, auth: (init.headers as Record<string, string>).Authorization });
      return new Response('{"state":"open"}', { status: 200 });
    });
    const read = (path: string) => { expect(path).toBe(join('/run/credentials/flighttruth.service', 'inbox_token')); return 'tok-from-file\n'; };
    const { notify } = ownerNotify({ INBOX_URL: 'https://inbox.example:6170', CREDENTIALS_DIRECTORY: '/run/credentials/flighttruth.service' }, store, () => TRAVEL_DAY, null, quiet, read);
    const trip = store.addTrip('t', [{ flightNumber: 'EY102', date: '2026-10-10' }]);
    await notify(eventOf('cancelled'), trip, BASE);
    expect(asked).toHaveLength(1);
    expect(asked[0].url).toMatch(/^https:\/\/inbox\.example:6170\/v1\/items\/change\.[0-9a-f]{16}$/);
    expect(asked[0].auth).toBe('Bearer tok-from-file');
  });

  it('refuses to start with INBOX_URL set but no credential', () => {
    store = openStore(':memory:');
    expect(() => ownerNotify({ INBOX_URL: 'https://inbox.example' }, store, () => TRAVEL_DAY, null, quiet)).toThrow(/inbox_token/);
  });

  it('never to ntfy: no code, page, unit or setting names it', () => {
    const root = join(import.meta.dirname, '..');
    const files = (dir: string): string[] => readdirSync(join(root, dir)).flatMap((name) => {
      const path = join(dir, name);
      return statSync(join(root, path)).isDirectory() ? files(path) : [path];
    });
    const shipped = [...files('src'), ...files('public'), ...files('packaging'), '.env.example', 'package.json', 'README.md'];
    const namesNtfy = (file: string) => new RegExp('ntfy', 'i').test(readFileSync(join(root, file), 'utf8'));
    expect(shipped.filter(namesNtfy)).toEqual([]);
  });
});
