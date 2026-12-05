import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { createApp, type AppDeps } from '../src/server.js';
import { openStore } from '../src/store.js';
import { createTripUpdates } from '../src/tripUpdates.js';
import type { SourceFetcher } from '../src/types.js';

type App = ReturnType<typeof createApp>;

const HOST = 'flights.example:3000';
const ORIGIN = `http://${HOST}`;

/** A request as the page itself makes it: its own Host, and its own Origin. */
const fromPage = (r: request.Test) => r.set('Host', HOST).set('Origin', ORIGIN);
/** A read as the browser makes it from the page: Host only. */
const read = (r: request.Test) => r.set('Host', HOST);

let cacheDir: string;
beforeEach(() => { cacheDir = mkdtempSync(join(tmpdir(), 'flighttruth-server-')); });
afterEach(() => { rmSync(cacheDir, { recursive: true, force: true }); });

/** An app whose every way to a paid source (flight sources, route search, polls) is counted. */
function harness(extra: Partial<AppDeps> = {}) {
  const calls = { source: 0, routes: 0, polls: [] as number[] };
  const source: SourceFetcher = {
    id: 'flightaware',
    fetch: async () => {
      calls.source++;
      return { source: 'flightaware', fetchedAt: new Date().toISOString(), fields: { aircraftType: { value: 'B738', paywalled: false, raw: 'B738' } } };
    },
  };
  const store = openStore(':memory:');
  const app = createApp({
    origin: ORIGIN,
    store,
    pollNow: async (id) => { calls.polls.push(id); },
    sources: [source],
    routeSearch: async () => { calls.routes++; return { candidates: [{ flightNumber: 'ZZ100' } as never] }; },
    cacheDir,
    updates: createTripUpdates(),
    ...extra,
  });
  return { app, store, calls };
}

const FLIGHT = { type: 'number', query: 'ZZ100', date: '2026-10-10' };
const ROUTE = { origin: 'AAA', destination: 'BBB', date: '2026-10-10' };

describe('server', () => {
  it('responds to health check', async () => {
    const res = await read(request(harness().app).get('/api/health'));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
  });

  it('returns 400 when a flight lookup is missing fields', async () => {
    const res = await fromPage(request(harness().app).post('/api/flight')).send({ type: 'number' });
    expect(res.status).toBe(400);
  });

  it('returns 503 for trips when no store is configured', async () => {
    const res = await read(request(createApp({ origin: ORIGIN })).get('/api/trips'));
    expect(res.status).toBe(503);
  });

  it('creates, lists, polls and deactivates a trip', async () => {
    const { app, store, calls } = harness();

    const created = await fromPage(request(app).post('/api/trips')).send({ label: 'Holiday', input: 'EY101 EY102 2026-10-10' });
    expect(created.status).toBe(201);
    expect(created.body.legs).toHaveLength(2);

    const fetched = await read(request(app).get(`/api/trips/${created.body.id}`));
    expect(fetched.body.label).toBe('Holiday');
    expect((await read(request(app).get('/api/trips'))).body).toHaveLength(1);

    expect((await fromPage(request(app).post(`/api/trips/${created.body.id}/poll`)).send({})).status).toBe(200);
    expect(calls.polls).toContain(created.body.id);

    expect((await fromPage(request(app).delete(`/api/trips/${created.body.id}`))).status).toBe(200);
    expect(store.getTrip(created.body.id)!.active).toBe(false);
    store.close();
  });

  it('returns the parser error for bad trip input', async () => {
    const res = await fromPage(request(harness().app).post('/api/trips')).send({ input: 'EY101 17/10/2026' });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('dates must be YYYY-MM-DD');
  });

  it('returns 404 for an unknown trip', async () => {
    expect((await read(request(harness().app).get('/api/trips/99'))).status).toBe(404);
  });

  it('returns 400 when a route search is missing fields', async () => {
    const res = await fromPage(request(harness().app).post('/api/routes')).send({ origin: 'HKG' });
    expect(res.status).toBe(400);
  });

  it('GET /api/trips/:id includes the trip\'s alerts', async () => {
    const { app, store } = harness();
    const created = await fromPage(request(app).post('/api/trips')).send({ input: 'U21234 2026-11-10' });
    store.recordAlert({ dedupeKey: `t${created.body.id}:U21234:takeoff`, title: 'U21234 took off', message: 'U21234 took off from LPA 12:57' }, true);
    const res = await read(request(app).get(`/api/trips/${created.body.id}`));
    expect(res.body.alerts[0].message).toBe('U21234 took off from LPA 12:57');
  });

  it('GET /api/trips/:id names the places in its view', async () => {
    const { app, store } = harness();
    const created = await fromPage(request(app).post('/api/trips')).send({ input: 'LX1 2026-11-18' });
    const leg = { origin: 'LGW', destination: 'ZRH', extras: { rotation: { previous: [{ origin: 'HKG', destination: 'LGW' }] } } };
    store.saveTripState(created.body.id, { legs: [leg], connections: [], totalMinutes: null, state: 'upcoming' } as never, null);
    const res = await read(request(app).get(`/api/trips/${created.body.id}`));
    expect(res.body.places).toEqual({ LGW: 'London', ZRH: 'Zurich', HKG: 'Hong Kong' });
  });

  it('GET /api/trips/:id/events tells the page when a poll saved new data', async () => {
    const store = openStore(':memory:');
    const updates = createTripUpdates();
    const id = store.addTrip('t', [{ flightNumber: 'LX1', date: '2026-11-18' }] as never).id;
    // fetch can't set Host, so here the page's origin is the loopback address the server listens on.
    const server = createServer().listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const { port } = server.address() as AddressInfo;
    server.on('request', createApp({ origin: `http://127.0.0.1:${port}`, store, pollNow: async () => {}, updates }));
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/trips/${id}/events`);
      expect(res.headers.get('content-type')).toContain('text/event-stream');
      const reader = res.body!.getReader();
      const first = new TextDecoder().decode((await reader.read()).value);
      expect(first).toContain(': connected');
      updates.publish(id + 1);
      updates.publish(id);
      const next = new TextDecoder().decode((await reader.read()).value);
      expect(next).toBe('event: updated\ndata: {}\n\n');
      await reader.cancel();
      for (let i = 0; i < 50 && updates.listenerCount(id) > 0; i++) await new Promise((r) => setTimeout(r, 10));
      expect(updates.listenerCount(id)).toBe(0);
    } finally {
      server.close();
    }
  });

  it('GET /api/trips/:id/events is 404 for an unknown trip', async () => {
    expect((await read(request(harness().app).get('/api/trips/99/events'))).status).toBe(404);
  });

  it('GET / serves the trips home', async () => {
    const res = await read(request(harness().app).get('/'));
    expect(res.text).toContain('id="add-trip"');
  });

  it('GET /lookup.html serves the flight lookup', async () => {
    const res = await read(request(harness().app).get('/lookup.html'));
    expect(res.text).toContain('id="search-form"');
  });
});

describe('changes and paid lookups only from the page itself', () => {
  /** Each request that changes something or can reach a paid source. `id` is a trip to act on. */
  const actions: { name: string; send: (app: App, id: number) => request.Test; body?: object }[] = [
    { name: 'add a trip', send: (app) => request(app).post('/api/trips'), body: { input: 'ZZ100 2026-10-10' } },
    { name: 'poll a trip', send: (app, id) => request(app).post(`/api/trips/${id}/poll`), body: {} },
    { name: 'stop a trip', send: (app, id) => request(app).delete(`/api/trips/${id}`) },
    { name: 'look up a flight', send: (app) => request(app).post('/api/flight'), body: FLIGHT },
    { name: 'search routes', send: (app) => request(app).post('/api/routes'), body: ROUTE },
  ];

  const withBody = (r: request.Test, body?: object) => (body === undefined ? r : r.send(body));

  /** A fresh app with one active trip, and a snapshot of everything a refused request must leave alone. */
  function setup() {
    const h = harness();
    const id = h.store.addTrip('Seed', [{ flightNumber: 'ZZ100', date: '2026-10-10' }] as never).id;
    const snapshot = () => ({ trips: h.store.listTrips(), source: h.calls.source, routes: h.calls.routes, polls: [...h.calls.polls] });
    return { ...h, id, before: snapshot(), snapshot };
  }

  const badOrigins: [string, string | undefined][] = [
    ['a cross-site Origin', 'http://evil.example'],
    ['its own host on another port', 'http://flights.example:3001'],
    ['https in place of http', 'https://flights.example:3000'],
    ['Origin: null', 'null'],
    ['no Origin', undefined],
  ];

  for (const action of actions) {
    for (const [label, origin] of badOrigins) {
      it(`refuses to ${action.name} with ${label}, and changes nothing`, async () => {
        const { app, id, before, snapshot } = setup();
        const r = action.send(app, id).set('Host', HOST);
        const res = await withBody(origin === undefined ? r : r.set('Origin', origin), action.body);
        expect(res.status).toBe(403);
        expect(snapshot()).toEqual(before);
      });
    }

    it(`refuses to ${action.name} at a wrong Host, and changes nothing`, async () => {
      const { app, id, before, snapshot } = setup();
      const r = action.send(app, id).set('Host', 'rebound.example:3000').set('Origin', 'http://rebound.example:3000');
      const res = await withBody(r, action.body);
      expect(res.status).toBe(421);
      expect(snapshot()).toEqual(before);
    });

    it(`does ${action.name} from the page itself`, async () => {
      const { app, id, before, snapshot } = setup();
      const res = await withBody(fromPage(action.send(app, id)), action.body);
      expect(res.status).toBeLessThan(300);
      expect(snapshot()).not.toEqual(before);
    });

    if (action.body !== undefined) {
      it(`refuses to ${action.name} with a text/plain body, and changes nothing`, async () => {
        const { app, id, before, snapshot } = setup();
        const res = await fromPage(action.send(app, id)).set('Content-Type', 'text/plain').send(JSON.stringify(action.body));
        expect(res.status).toBe(415);
        expect(snapshot()).toEqual(before);
      });
    }
  }

  it('refuses a POST with no body', async () => {
    const { app, id, before, snapshot } = setup();
    const res = await fromPage(request(app).post(`/api/trips/${id}/poll`));
    expect(res.status).toBe(415);
    expect(snapshot()).toEqual(before);
  });

  it('refuses a read at a wrong Host, so a rebound DNS name cannot read the page', async () => {
    const { app } = setup();
    for (const path of ['/', '/lookup.html', '/api/trips', '/api/health']) {
      expect((await request(app).get(path).set('Host', 'rebound.example:3000')).status, path).toBe(421);
    }
    expect((await request(app).get('/api/trips')).status).toBe(421); // supertest's own loopback Host
  });

  it('takes the Host in any case, and with the default port spelled out', async () => {
    const app = createApp({ origin: 'http://flights.example' });
    expect((await request(app).get('/api/health').set('Host', 'FLIGHTS.example')).status).toBe(200);
    expect((await request(app).get('/api/health').set('Host', 'flights.example:80')).status).toBe(200);
  });

  it('no GET calls a source', async () => {
    const { app, id, calls } = setup();
    const query = new URLSearchParams({ ...FLIGHT, ...ROUTE, refresh: 'true' }).toString();
    const paths = ['/', '/index.html', '/lookup.html', '/trips.html', '/app.js', '/api/health', '/api/trips', `/api/trips/${id}`,
      `/api/flight?${query}`, `/api/routes?${query}`, `/api/trips/${id}/poll`];
    for (const path of paths) {
      const res = await fromPage(request(app).get(path));
      expect(res.status, path).toBeLessThan(500);
    }
    expect(calls).toEqual({ source: 0, routes: 0, polls: [] });
  });

  it('answers a GET of a lookup with 405, pointing to POST', async () => {
    const { app } = setup();
    for (const path of ['/api/flight', '/api/routes']) {
      const res = await read(request(app).get(path).query({ ...FLIGHT, ...ROUTE }));
      expect(res.status, path).toBe(405);
      expect(res.headers.allow).toBe('POST');
    }
  });
});
