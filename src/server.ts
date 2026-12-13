import express from 'express';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { lookupFlight } from './lookupFlight.js';
import { searchRoutes, type RouteSearchOptions } from './routeSearch.js';
import { buildSources, missingSourceWarnings } from './sources/index.js';
import { openStore, type Store } from './store.js';
import { parseTripInput } from './tripInput.js';
import { createCallsignLookup, createPositionLookup } from './livePosition.js';
import { createEnricher } from './enrich.js';
import { scrapeHtml } from './scrape.js';
import { createTripPoller, type PollerDeps } from './poller.js';
import { createInbox } from './inbox.js';
import { inboxTeller, type Teller } from './tells.js';
import type { LookupType, SourceFetcher } from './types.js';
import { placeNames } from './airports.js';
import { createTripUpdates, type TripUpdates } from './tripUpdates.js';
import { pageGuard, pageOrigin, resolveHost, resolvePort } from './pageGuard.js';

export interface AppDeps {
  /** The page's own origin (see pageOrigin): the only one whose requests may change or look up. */
  origin: string;
  store?: Store;
  pollNow?: (tripId: number) => Promise<void>;
  /** Shared with the poller so throttled API sources reuse one quota-saving memory. */
  sources?: SourceFetcher[];
  /** Saved-state notices the poller publishes; the trip page listens through /events. */
  updates?: TripUpdates;
  /** The paid route search behind /api/routes; defaults to the FlightStats scrape. */
  routeSearch?: RouteSearchOptions['search'];
  /** Where lookups and route searches are cached; defaults to ./cache. */
  cacheDir?: string;
}

const HEARTBEAT_MS = 25_000;

function tripsRouter({ store, pollNow, updates }: AppDeps): express.Router {
  const router = express.Router();
  router.use((_req, res, next) => {
    if (!store || !pollNow) {
      res.status(503).json({ error: 'trip tracking is not configured' });
      return;
    }
    next();
  });

  const findTrip = (req: express.Request, res: express.Response) => {
    const trip = store!.getTrip(Number(req.params.id));
    if (!trip) res.status(404).json({ error: 'no such trip' });
    return trip;
  };

  router.get('/', (_req, res) => {
    res.json(store!.listTrips());
  });

  router.post('/', (req, res) => {
    const input = req.body?.input;
    if (typeof input !== 'string') {
      res.status(400).json({ error: 'input is required' });
      return;
    }
    const parsed = parseTripInput(input);
    if ('error' in parsed) {
      res.status(400).json({ error: parsed.error });
      return;
    }
    const label = typeof req.body.label === 'string' && req.body.label.trim()
      ? req.body.label.trim()
      : parsed.legs.map((l) => l.flightNumber).join(' → ');
    const trip = store!.addTrip(label, parsed.legs);
    void pollNow!(trip.id).catch(() => {});
    res.status(201).json(trip);
  });

  router.get('/:id', (req, res) => {
    const trip = findTrip(req, res);
    if (trip) res.json({ ...trip, alerts: store!.listAlerts(trip.id), places: placeNames(trip.lastView) });
  });

  // Server-sent events: one "updated" event each time a poll saves this trip's state.
  router.get('/:id/events', (req, res) => {
    const trip = findTrip(req, res);
    if (!trip) return;
    if (!updates) {
      res.status(503).json({ error: 'live updates are not configured' });
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.write(': connected\n\n');
    const unsubscribe = updates.subscribe(trip.id, () => res.write('event: updated\ndata: {}\n\n'));
    const heartbeat = setInterval(() => res.write(': heartbeat\n\n'), HEARTBEAT_MS);
    res.on('close', () => {
      clearInterval(heartbeat);
      unsubscribe();
    });
  });

  router.post('/:id/poll', async (req, res) => {
    const trip = findTrip(req, res);
    if (!trip) return;
    await pollNow!(trip.id);
    res.json(store!.getTrip(trip.id));
  });

  router.delete('/:id', (req, res) => {
    const trip = findTrip(req, res);
    if (!trip) return;
    store!.setTripActive(trip.id, false);
    res.json(store!.getTrip(trip.id));
  });

  return router;
}

const asString = (v: unknown) => (typeof v === 'string' ? v : undefined);

export function createApp(deps: AppDeps) {
  const app = express();
  app.use(pageGuard(deps.origin));
  app.use(express.static('public'));
  app.use(express.json());
  app.use('/api/trips', tripsRouter(deps));

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true });
  });

  // Lookups can reach paid sources, so they are POSTs that only the page itself can make.
  app.get(['/api/flight', '/api/routes'], (_req, res) => {
    res.set('Allow', 'POST').status(405).json({ error: 'use POST with a JSON body' });
  });

  app.post('/api/flight', async (req, res) => {
    const type = req.body?.type;
    const queryValue = asString(req.body?.query);
    const date = asString(req.body?.date);
    const refresh = req.body?.refresh === true;

    if ((type !== 'number' && type !== 'tail') || typeof queryValue !== 'string' || typeof date !== 'string') {
      res.status(400).json({ error: 'type must be "number" or "tail"; query and date are required' });
      return;
    }

    const result = await lookupFlight(
      { type: type as LookupType, query: queryValue, date },
      deps.sources ?? buildSources(process.env),
      { forceRefresh: refresh, cacheDir: deps.cacheDir }
    );

    const allFailed = result.sourceResults.every((r) => r.error);
    if (allFailed) {
      res.status(502).json({ error: 'all sources failed', result });
      return;
    }

    res.json(result);
  });

  app.post('/api/routes', async (req, res) => {
    const origin = asString(req.body?.origin);
    const destination = asString(req.body?.destination);
    const date = asString(req.body?.date);
    const refresh = req.body?.refresh === true;

    if (typeof origin !== 'string' || typeof destination !== 'string' || typeof date !== 'string') {
      res.status(400).json({ error: 'origin, destination, and date are required' });
      return;
    }

    const result = await searchRoutes(
      { origin, destination, date },
      { forceRefresh: refresh, cacheDir: deps.cacheDir, search: deps.routeSearch }
    );
    if (result.error && result.candidates.length === 0) {
      res.status(502).json({ error: result.error, result });
      return;
    }

    res.json(result);
  });

  return app;
}

/** The systemd credential holding the inbox token: one line, read from $CREDENTIALS_DIRECTORY. */
export const INBOX_CREDENTIAL = 'inbox_token';

/**
 * How the owner hears of a change: a tell in their inbox when INBOX_URL is set, with the token
 * from the systemd credential; otherwise only a log line, and nothing is sent anywhere.
 */
export function ownerNotify(
  env: NodeJS.ProcessEnv,
  store: Store,
  now: () => Date,
  baseUrl: string | null,
  log: (msg: string) => void,
  readFile: (path: string) => string = (path) => readFileSync(path, 'utf8'),
): Teller {
  const url = env.INBOX_URL;
  if (!url) return { notify: async (e) => log(`[no INBOX_URL] ${e.title}: ${e.message}`), settle: async () => {}, endTrip: async () => {} };
  const dir = env.CREDENTIALS_DIRECTORY;
  if (!dir) throw new Error(`INBOX_URL is set but there is no ${INBOX_CREDENTIAL} credential (CREDENTIALS_DIRECTORY is unset)`);
  return inboxTeller(createInbox(url, readFile(join(dir, INBOX_CREDENTIAL))), store, now, baseUrl, log);
}

function main() {
  if (existsSync('.env')) process.loadEnvFile('.env');
  missingSourceWarnings(process.env).forEach((w) => console.warn(`warning: ${w}`));
  const sources = buildSources(process.env);
  const store = openStore(process.env.FLIGHTTRUTH_DB ?? join(homedir(), '.local/share/flighttruth/flighttruth.db'));
  const baseUrl = process.env.FLIGHTTRUTH_URL ?? null;
  const log = (msg: string) => console.log(msg);
  const now = () => new Date();
  const updates = createTripUpdates();

  const deps: PollerDeps = {
    store,
    lookup: (q) => lookupFlight(q, sources, { forceRefresh: true }),
    ...ownerNotify(process.env, store, now, baseUrl, log),
    now,
    log,
    position: createPositionLookup(),
    positionByCallsign: createCallsignLookup(),
    enrich: process.env.BRIGHTDATA_API_KEY ? createEnricher((url) => scrapeHtml(url), { log }) : undefined,
    onSaved: updates.publish,
  };
  const poller = createTripPoller(deps);
  const host = resolveHost(process.env.HOST);
  const port = resolvePort(process.env.PORT);
  const origin = pageOrigin(process.env);
  poller.start();
  createApp({ origin, store, pollNow: poller.pollNow, sources, updates }).listen(port, host, () => {
    console.log(`flighttruth listening on http://${host}:${port}; the page's own origin is ${origin}`);
  });
}

if (import.meta.url === `file://${process.argv[1]}`) main();
