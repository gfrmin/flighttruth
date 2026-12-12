import { describe, it, expect } from 'vitest';
import { diffTripViews } from '../src/alerts.js';
import { deriveTripView, type LegSnapshot } from '../src/trip.js';

const emptyLeg = (flightNumber: string): LegSnapshot => ({
  flightNumber, date: '2026-10-10', origin: null, destination: null,
  scheduledDeparture: null, actualDeparture: null, scheduledArrival: null, actualArrival: null,
  status: null, tailNumber: null, aircraftType: null,
});

const legA: LegSnapshot = {
  ...emptyLeg('EY101'), origin: 'TLV', destination: 'AUH',
  scheduledDeparture: '2026-10-10T12:05:00.000Z', scheduledArrival: '2026-10-10T15:20:00.000Z',
  status: 'Scheduled', aircraftType: 'Airbus A321neo',
};
const legB: LegSnapshot = {
  ...emptyLeg('EY102'), origin: 'AUH', destination: 'HKG',
  scheduledDeparture: '2026-10-10T17:10:00.000Z', scheduledArrival: '2026-10-11T01:00:00.000Z',
  status: 'Scheduled', tailNumber: 'A6-XBB',
};

const view = (a: LegSnapshot, b: LegSnapshot = legB) => deriveTripView([a, b]);

describe('diffTripViews', () => {
  it('emits nothing for a first view with no data', () => {
    expect(diffTripViews(1, null, deriveTripView([emptyLeg('EY101'), emptyLeg('EY102')]))).toEqual([]);
  });

  it('records an aircraft assignment, which needs nothing from the owner', () => {
    const events = diffTripViews(1, view(legA), view({ ...legA, tailNumber: 'A6-XAA' }));
    expect(events).toHaveLength(1);
    expect(events[0].dedupeKey).toBe('t1:EY101:tail:A6-XAA');
    expect(events[0].message).toContain('A6-XAA');
    expect(events[0]).toMatchObject({ slot: 't1:EY101@2026-10-10', inbox: 'none', pressing: false });
  });

  it('records an aircraft swap in the leg slot, putting nothing', () => {
    const events = diffTripViews(1, view({ ...legA, tailNumber: 'A6-XAA' }), view({ ...legA, tailNumber: 'A6-XCC' }));
    expect(events.map((e) => [e.dedupeKey, e.slot, e.inbox, e.pressing])).toEqual([['t1:EY101:tail:A6-XCC', 't1:EY101@2026-10-10', 'none', false]]);
    expect(events[0].title).toBe('EY101 aircraft swapped');
  });

  it('reports a departure in local time with its delay', () => {
    const events = diffTripViews(1, view(legA), view({ ...legA, actualDeparture: '2026-10-10T11:30:00.000Z' }));
    const takeoff = events.find((e) => e.dedupeKey === 't1:EY101:takeoff')!;
    expect(takeoff.title).toBe('EY101 took off');
    expect(takeoff.message).toContain('14:30');
    expect(takeoff.at).toBe('2026-10-10T11:30:00.000Z');
  });

  it('reports a landing', () => {
    const events = diffTripViews(
      1,
      view({ ...legA, actualDeparture: '2026-10-10T12:20:00.000Z' }),
      view({ ...legA, actualDeparture: '2026-10-10T12:20:00.000Z', actualArrival: '2026-10-10T15:50:00.000Z' })
    );
    const landed = events.find((e) => e.dedupeKey === 't1:EY101:landed')!;
    expect(landed.message).toBe('EY101 landed at AUH 19:50 Sat 10 Oct');
  });

  it('reports pushback with its delay against the schedule', () => {
    const events = diffTripViews(1, view(legA), view({ ...legA, gateDeparture: '2026-10-10T12:25:00.000Z', departureGate: 'B4' }));
    const pushback = events.find((e) => e.dedupeKey === 't1:EY101:pushback')!;
    expect(pushback.message).toBe('EY101 left gate B4 at TLV 15:25 Sat 10 Oct (20 min late)');
  });

  it('reports arrival at the gate with gate and baggage belt', () => {
    const landed = { ...legA, actualArrival: '2026-10-10T15:10:00.000Z' };
    const events = diffTripViews(1, view(landed), view({ ...landed, gateArrival: '2026-10-10T15:18:00.000Z', arrivalTerminal: 'A', arrivalGate: 'C27', baggage: '10' }));
    const atGate = events.find((e) => e.dedupeKey === 't1:EY101:at-gate')!;
    expect(atGate.message).toBe('EY101 at gate C27, terminal A, AUH 19:18 Sat 10 Oct (on time). Baggage belt 10');
  });

  it('pushes a moved arrival estimate once per 15-minute step', () => {
    const late = (eta: string) => view(legA, { ...legB, estimatedArrival: eta });
    const first = diffTripViews(1, view(legA), late('2026-10-11T01:20:00.000Z'));
    expect(first.map((e) => e.dedupeKey)).toEqual(['t1:EY102:eta:2026-10-11T01:15']);
    expect(first[0].message).toBe('EY102 now expected HKG 09:20 Sun 11 Oct (20 min late)');
    expect(diffTripViews(1, late('2026-10-11T01:20:00.000Z'), late('2026-10-11T01:25:00.000Z'))).toEqual([]);
    expect(diffTripViews(1, view(legA), late('2026-10-11T01:05:00.000Z'))).toEqual([]);
    expect(first[0]).toMatchObject({ slot: 't1:EY102@2026-10-10', inbox: 'put', pressing: false });
  });

  it('reports a moved departure once per 15-minute step, as pressing', () => {
    const late = (etd: string) => view(legA, { ...legB, estimatedDeparture: etd });
    const first = diffTripViews(1, view(legA), late('2026-10-10T17:40:00.000Z'));
    expect(first.map((e) => [e.dedupeKey, e.slot, e.inbox, e.pressing])).toEqual([['t1:EY102:etd:2026-10-10T17:30', 't1:EY102@2026-10-10', 'put', true]]);
    expect(first[0].title).toBe('EY102 departure moved');
    expect(first[0].message).toBe('EY102 now expected to leave AUH 21:40 Sat 10 Oct (30 min late)');
    expect(diffTripViews(1, late('2026-10-10T17:40:00.000Z'), late('2026-10-10T17:44:00.000Z'))).toEqual([]);
    expect(diffTripViews(1, view(legA), late('2026-10-10T17:20:00.000Z'))).toEqual([]);
    const later = diffTripViews(1, late('2026-10-10T17:40:00.000Z'), late('2026-10-10T18:10:00.000Z'));
    expect(later.map((e) => e.dedupeKey)).toEqual(['t1:EY102:etd:2026-10-10T18:00']);
  });

  it('reports no moved departure once the leg is off the ground', () => {
    const gone = { ...legB, actualDeparture: '2026-10-10T17:50:00.000Z', estimatedDeparture: '2026-10-10T17:50:00.000Z' };
    expect(diffTripViews(1, view(legA), view(legA, gone)).some((e) => e.dedupeKey.includes(':etd:'))).toBe(false);
  });

  it('warns when the connection becomes tight, and when it recovers', () => {
    const tight = view({ ...legA, actualDeparture: '2026-10-10T13:00:00.000Z', actualArrival: '2026-10-10T16:30:00.000Z' });
    const ok = view({ ...legA, actualDeparture: '2026-10-10T13:00:00.000Z' });
    const risk = diffTripViews(1, ok, tight).find((e) => e.dedupeKey.startsWith('t1:conn0:risk'))!;
    expect(risk).toMatchObject({ dedupeKey: 't1:conn0:risk:30', slot: 't1:conn0', inbox: 'put', pressing: true });
    const recovered = diffTripViews(1, tight, ok).find((e) => e.dedupeKey.startsWith('t1:conn0:ok'))!;
    expect(recovered).toMatchObject({ slot: 't1:conn0', inbox: 'clear', pressing: false });
  });

  it('reports a cancellation as pressing', () => {
    const events = diffTripViews(1, view(legA), view({ ...legA, status: 'Cancelled' }));
    expect(events.map((e) => [e.dedupeKey, e.slot, e.inbox, e.pressing])).toEqual([['t1:EY101:status:cancelled', 't1:EY101@2026-10-10', 'put', true]]);
  });

  it('reports a diversion as pressing', () => {
    const events = diffTripViews(1, view(legA), view({ ...legA, status: 'Diverted' }));
    expect(events.find((e) => e.dedupeKey === 't1:EY101:status:diverted')).toMatchObject({ pressing: true });
  });

  it('marks only cancelled, diverted, a tight connection and a moved departure as pressing', () => {
    const before = view(legA, legB);
    const after = view(
      { ...legA, tailNumber: 'A6-XCC', actualDeparture: '2026-10-10T13:00:00.000Z', actualArrival: '2026-10-10T16:30:00.000Z', status: 'Diverted' },
      { ...legB, tailNumber: 'A6-XDD', status: 'Cancelled', estimatedDeparture: '2026-10-10T16:40:00.000Z', estimatedArrival: '2026-10-11T02:00:00.000Z' },
    );
    const pressing = diffTripViews(1, before, after).filter((e) => e.pressing).map((e) => e.title).sort();
    expect(pressing).toEqual(['Connection at AUH is tight', 'EY101 diverted', 'EY102 cancelled', 'EY102 departure moved']);
  });

  it('withdraws the leg item at each milestone, since each one ends what it said', () => {
    const before = view(legA);
    const after = view({ ...legA, gateDeparture: '2026-10-10T12:10:00.000Z', actualDeparture: '2026-10-10T12:20:00.000Z', actualArrival: '2026-10-10T15:10:00.000Z', gateArrival: '2026-10-10T15:18:00.000Z' });
    expect(diffTripViews(1, before, after).filter((e) => e.slot === 't1:EY101@2026-10-10').map((e) => [e.dedupeKey, e.inbox])).toEqual([
      ['t1:EY101:pushback', 'clear'], ['t1:EY101:takeoff', 'clear'], ['t1:EY101:landed', 'clear'], ['t1:EY101:at-gate', 'clear'],
    ]);
  });

  it('puts at most one item per leg from one diff: a cancellation over a moved departure over a moved arrival', () => {
    const late = { ...legB, estimatedDeparture: '2026-10-10T17:40:00.000Z', estimatedArrival: '2026-10-11T01:40:00.000Z' };
    const moved = diffTripViews(1, view(legA), view(legA, late));
    expect(moved.map((e) => [e.dedupeKey, e.inbox])).toEqual([['t1:EY102:etd:2026-10-10T17:30', 'put'], ['t1:EY102:eta:2026-10-11T01:30', 'none']]);
    const cancelled = diffTripViews(1, view(legA), view(legA, { ...late, status: 'Cancelled' }));
    expect(cancelled.filter((e) => e.inbox === 'put').map((e) => e.dedupeKey)).toEqual(['t1:EY102:status:cancelled']);
  });

  it('emits nothing when nothing changed', () => {
    const v = view({ ...legA, tailNumber: 'A6-XAA' });
    expect(diffTripViews(1, v, v)).toEqual([]);
  });
});
