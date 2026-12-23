import { describe, expect, it } from 'vitest';
import { minTurnFor, parseFr24Table, rotation, trackRecord, type Fr24Row } from '../src/enrich.js';

const row = (o: Partial<Fr24Row>): Fr24Row => ({
  flight: null, tail: null, origin: 'HKG', destination: 'ZRH', std: null, atd: null, sta: null,
  status: null, statusTime: null, estimateIsDeparture: false, ...o,
});

// An invented page in the shape of Flightradar24's table: every row carries its cells twice, once
// for phones (which the parser skips) and once for wider screens, and cells are left unclosed.
const tablePage = `<!doctype html><title>LX1 &amp; history</title>
<table id="tbl-datatable"><tbody>
<tr class="hidden-xs data-row"><td class="visible-xs">Landed 09:09
<td class="hidden-xs hidden-sm"><a href="/data/flights/lx1">LX1</a>
<td class="hidden-xs hidden-sm">Zurich <a href="/data/airports/zrh">(ZRH)</a>
<td class="hidden-xs hidden-sm">Lisbon <a href="/data/airports/lis">(LIS)</a>
<td class="hidden-xs hidden-sm">A320 <a href="/data/aircraft/hb-aaa">(HB-AAA)</a>
<td class="hidden-xs hidden-sm" data-timestamp="1762927200" data-time-format="YYYY">12 Nov
<td class="hidden-xs hidden-sm" data-timestamp="1762927200">06:00
<td class="hidden-xs hidden-sm" data-timestamp="1762928100">06:15
<td class="hidden-xs hidden-sm" data-timestamp="1762936200">08:30
<td class="hidden-xs hidden-sm" data-prefix="Landed" data-timestamp="1762936500">Landed&nbsp;08:35
<tr class="data-row"><td class="hidden-xs hidden-sm"><a href="/data/flights/lx1">LX1</a>
<td class="hidden-xs hidden-sm" data-timestamp="">-
<td class="hidden-xs hidden-sm" data-prefix="Estimated" data-timestamp="1763013900">Estimated dep 06:05
<tr class="footer"><td class="hidden-xs hidden-sm">no flight
</table>`;

describe('parseFr24Table', () => {
  it('reads one row per flight, from the cells meant for wider screens', () => {
    expect(parseFr24Table(tablePage)).toEqual([
      {
        flight: 'LX1', tail: 'HB-AAA', origin: 'ZRH', destination: 'LIS',
        std: '2025-11-12T06:00:00.000Z', atd: '2025-11-12T06:15:00.000Z', sta: '2025-11-12T08:30:00.000Z',
        status: 'Landed', statusTime: '2025-11-12T08:35:00.000Z', estimateIsDeparture: false,
      },
      row({ flight: 'LX1', origin: null, destination: null, status: 'Estimated', statusTime: '2025-11-13T06:05:00.000Z', estimateIsDeparture: true }),
    ]);
  });
  it('finds no rows on a page without the table', () => {
    expect(parseFr24Table('<p>Just a moment...')).toEqual([]);
  });
});

describe('trackRecord', () => {
  it('summarises landed flights before ours and ignores future ones', () => {
    const rows = [
      row({ std: '2026-11-12T15:30:00Z', sta: '2026-11-13T05:10:00Z', status: 'Scheduled' }),
      row({ std: '2026-11-10T15:30:00Z', atd: '2026-11-10T16:15:00Z', sta: '2026-11-11T05:10:00Z', status: 'Landed', statusTime: '2026-11-11T05:05:00Z' }),
      row({ std: '2026-11-09T15:30:00Z', atd: '2026-11-09T16:00:00Z', sta: '2026-11-10T05:10:00Z', status: 'Landed', statusTime: '2026-11-10T05:40:00Z' }),
    ];
    const t = trackRecord(rows, '2026-11-11T15:30:00.000Z');
    expect(t.flights).toBe(2);
    expect(t.worstArrivalDelay).toBe(30);
    expect(t.onTimePct).toBe(50);
    expect(t.recent[0]).toMatchObject({ date: '2026-11-10', departureDelay: 45, arrivalDelay: -5 });
  });
});

describe('rotation', () => {
  const ours = row({ flight: 'LX400', origin: 'ZRH', destination: 'LGW', std: '2026-11-12T06:00:00.000Z', sta: '2026-11-12T07:40:00.000Z', status: 'Scheduled' });
  it('flags an inbound landing too close to our departure', () => {
    const inbound = row({ flight: 'LX1', origin: 'LHR', destination: 'ZRH', std: '2026-11-12T04:00:00.000Z', sta: '2026-11-12T05:20:00.000Z', status: 'Estimated', statusTime: '2026-11-12T05:45:00.000Z' });
    const r = rotation([ours, inbound], 'LX400', '2026-11-12T06:00:00.000Z', 'BCS3')!;
    expect(r.previous[0]).toMatchObject({ flight: 'LX1', arrivalDelay: 25 });
    expect(r.turnMinutes).toBe(15);
    expect(r.tight).toBe(true);
  });
  it('does not treat an estimated departure as an arrival', () => {
    const inbound = row({ flight: 'LX1', std: '2026-11-12T03:00:00.000Z', sta: '2026-11-12T04:00:00.000Z', status: 'Estimated', statusTime: '2026-11-12T03:30:00.000Z', estimateIsDeparture: true });
    expect(rotation([ours, inbound], 'LX400', '2026-11-12T06:00:00.000Z', 'BCS3')!.previous[0].arrival).toBe('2026-11-12T04:00:00.000Z');
  });
});

describe('minTurnFor', () => {
  it('gives widebodies longer turns than narrowbodies', () => {
    expect(['Boeing 777-300ER', 'B77W', 'A333', 'Airbus A350-900'].map(minTurnFor)).toEqual([75, 75, 75, 75]);
    expect(['BCS3', 'Airbus A220-300 Passenger', 'A320', 'Boeing 737-800'].map(minTurnFor)).toEqual([35, 35, 35, 35]);
  });
});
