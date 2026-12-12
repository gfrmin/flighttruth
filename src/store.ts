import { createRequire } from 'node:module';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { SourceResult } from './types.js';
import type { TripView } from './trip.js';
import type { AlertEvent } from './alerts.js';

export interface TripLeg {
  seq: number;
  flightNumber: string;
  date: string;
}

export interface Trip {
  id: number;
  label: string;
  createdAt: string;
  active: boolean;
  legs: TripLeg[];
  lastView: TripView | null;
  nextPollAt: string | null;
}

/** An alert as the trip page's timeline shows it. Rows from before 2026-11-17 have no title or event time. */
export interface TripAlert {
  sentAt: string;
  title: string | null;
  message: string;
  at: string | null;
  pushed: boolean;
}

export interface UnsettledTell {
  id: string;
  slot: string;
  /** Null only for tells written down before the content was kept; those count as put. */
  content: string | null;
  put: boolean;
  newest: boolean;
  dedupeKey: string | null;
  /** For an urgent tell: when its travel day ends, after which it should not ring. */
  ringsUntil: string | null;
  /** What the tell is about (src/alerts.ts, Topic); null for tells written before topics were kept. */
  topic: string | null;
  /** Not a tell but a mark that what its slot showed is over: nothing is put for it, and settling withdraws what came before. */
  clears: boolean;
}

export interface Store {
  addTrip(label: string, legs: Omit<TripLeg, 'seq'>[]): Trip;
  getTrip(id: number): Trip | null;
  /** Newest first. */
  listTrips(): Trip[];
  setTripActive(id: number, active: boolean): void;
  saveTripState(id: number, view: TripView, nextPollAt: string | null): void;
  /** Append-only: one row per reported field, plus one row (field NULL) per errored source. */
  recordSourceResults(subjectKey: string, results: SourceResult[]): void;
  /** One observation row per field, e.g. an aircraft's live position under its registration. */
  recordObservations(kind: 'flight' | 'aircraft', subjectKey: string, source: string, observedAt: string, fields: Record<string, string | null>): void;
  countObservations(): number;
  hasAlert(dedupeKey: string): boolean;
  /** First record per dedupe key wins; `pushed` is false for events marked sent without telling the owner. */
  recordAlert(event: Pick<AlertEvent, 'dedupeKey' | 'title' | 'message' | 'at'>, pushed: boolean): void;
  /** Newest first. */
  listAlerts(tripId: number): TripAlert[];
  /**
   * Writes down the tell (its JSON) for one event before it is put in the inbox under `slot`.
   * One tell per event: when the event's dedupe key already has one, or the id is known, a no-op.
   */
  recordTell(slot: string, id: string, content: string, dedupeKey: string, ringsUntil: string | null, topic?: string | null): void;
  /** Writes down that what `slot` showed is over, for one event: newer in its slot than every tell before. */
  recordClear(slot: string, dedupeKey: string): void;
  /** Writes `old`'s event down again under a new id and content, newer in its slot, not urgent. */
  restateTell(old: UnsettledTell, id: string, content: string): void;
  /** Tells not yet withdrawn (in one slot, or all), oldest first, each marked if it is its slot's newest. */
  unsettledTells(slot?: string): UnsettledTell[];
  markTellPut(id: string): void;
  markTellWithdrawn(id: string): void;
  close(): void;
}

// Loaded via require: vitest 2's resolver doesn't know node:sqlite and strips the prefix.
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS trip (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  label TEXT NOT NULL,
  created_at TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  last_view TEXT,
  next_poll_at TEXT
);
CREATE TABLE IF NOT EXISTS trip_leg (
  trip_id INTEGER NOT NULL REFERENCES trip(id),
  seq INTEGER NOT NULL,
  flight_number TEXT NOT NULL,
  date TEXT NOT NULL,
  PRIMARY KEY (trip_id, seq)
);
CREATE TABLE IF NOT EXISTS observation (
  observed_at TEXT NOT NULL,
  source TEXT NOT NULL,
  subject_kind TEXT NOT NULL,
  subject_key TEXT NOT NULL,
  field TEXT,
  value TEXT,
  paywalled INTEGER NOT NULL DEFAULT 0,
  error TEXT
);
CREATE INDEX IF NOT EXISTS observation_subject ON observation (subject_kind, subject_key, observed_at);
CREATE TABLE IF NOT EXISTS alert (
  dedupe_key TEXT PRIMARY KEY,
  sent_at TEXT NOT NULL,
  body TEXT NOT NULL
);
-- put_at is when the tell was written down; put is 1 once the inbox took it.
CREATE TABLE IF NOT EXISTS tell (
  id TEXT PRIMARY KEY,
  slot TEXT NOT NULL,
  put_at TEXT NOT NULL,
  withdrawn_at TEXT,
  content TEXT,
  put INTEGER,
  dedupe_key TEXT,
  rings_until TEXT,
  clears INTEGER NOT NULL DEFAULT 0,
  topic TEXT
);
CREATE INDEX IF NOT EXISTS tell_slot ON tell (slot, withdrawn_at);
`;

interface AlertRow {
  sent_at: string;
  title: string | null;
  event_at: string | null;
  pushed: number | null;
  body: string;
}

const NOT_PUSHED_PREFIX = '[not pushed, stale] ';

// Alert keys start "t<tripId>:" (see alerts.ts and poller.ts).
const tripIdOf = (dedupeKey: string): number | null => {
  const m = /^t(\d+):/.exec(dedupeKey);
  return m ? Number(m[1]) : null;
};

// Rows from before the timeline existed carry only the body, with stale ones prefixed.
const toTripAlert = (r: AlertRow): TripAlert => {
  const legacyUnpushed = r.pushed === null && r.body.startsWith(NOT_PUSHED_PREFIX);
  return {
    sentAt: r.sent_at,
    title: r.title,
    message: legacyUnpushed ? r.body.slice(NOT_PUSHED_PREFIX.length) : r.body,
    at: r.event_at,
    pushed: r.pushed === null ? !legacyUnpushed : r.pushed === 1,
  };
};

// A leg's slot once had the kind of change after it (t1:EY101@2026-10-10:eta); now one slot holds
// every change to the leg (src/alerts.ts, legSlot), and "no data" has its own (blindSlot).
const OLD_LEG_SLOT = /^(t\d+):([^:@]+@\d{4}-\d{2}-\d{2}):([a-z-]+)$/;
const newSlot = (slot: string): string | null => {
  const [, trip, leg, kind] = OLD_LEG_SLOT.exec(slot) ?? [];
  if (!leg) return null;
  return kind === 'blind' ? `${trip}:blind:${leg}` : `${trip}:${leg}`;
};

// Tell rows written before their content was kept have neither column; they count as put.
// Rows from when a leg had a slot per kind of change join the leg's one slot, so the next settle
// withdraws all but the newest of them.
function migrateTellTable(db: InstanceType<typeof DatabaseSync>): void {
  const have = new Set((db.prepare('PRAGMA table_info(tell)').all() as { name: string }[]).map((c) => c.name));
  for (const [name, type] of [['content', 'TEXT'], ['put', 'INTEGER'], ['dedupe_key', 'TEXT'], ['rings_until', 'TEXT'], ['clears', 'INTEGER NOT NULL DEFAULT 0'], ['topic', 'TEXT']]) {
    if (!have.has(name)) db.exec(`ALTER TABLE tell ADD COLUMN ${name} ${type}`);
  }
  const rejoin = db.prepare('UPDATE tell SET slot = ? WHERE id = ?');
  for (const { id, slot } of db.prepare('SELECT id, slot FROM tell').all() as { id: string; slot: string }[]) {
    const now = newSlot(slot);
    if (now) rejoin.run(now, id);
  }
}

function migrateAlertTable(db: InstanceType<typeof DatabaseSync>): void {
  const have = new Set((db.prepare('PRAGMA table_info(alert)').all() as { name: string }[]).map((c) => c.name));
  for (const [name, type] of [['trip_id', 'INTEGER'], ['title', 'TEXT'], ['event_at', 'TEXT'], ['pushed', 'INTEGER']]) {
    if (!have.has(name)) db.exec(`ALTER TABLE alert ADD COLUMN ${name} ${type}`);
  }
}

interface TripRow {
  id: number;
  label: string;
  created_at: string;
  active: number;
  last_view: string | null;
  next_poll_at: string | null;
}

interface LegRow {
  seq: number;
  flight_number: string;
  date: string;
}

export function openStore(path: string): Store {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(SCHEMA);
  migrateAlertTable(db);
  migrateTellTable(db);

  const legsOf = (tripId: number): TripLeg[] =>
    (db.prepare('SELECT seq, flight_number, date FROM trip_leg WHERE trip_id = ? ORDER BY seq').all(tripId) as unknown as LegRow[])
      .map((r) => ({ seq: r.seq, flightNumber: r.flight_number, date: r.date }));

  const toTrip = (row: TripRow): Trip => ({
    id: row.id,
    label: row.label,
    createdAt: row.created_at,
    active: row.active === 1,
    legs: legsOf(row.id),
    lastView: row.last_view ? JSON.parse(row.last_view) : null,
    nextPollAt: row.next_poll_at,
  });

  const getTrip = (id: number): Trip | null => {
    const row = db.prepare('SELECT * FROM trip WHERE id = ?').get(id) as unknown as TripRow | undefined;
    return row ? toTrip(row) : null;
  };

  const insertObservation = db.prepare(
    `INSERT INTO observation (observed_at, source, subject_kind, subject_key, field, value, paywalled, error)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  );

  return {
    addTrip(label, legs) {
      const { lastInsertRowid } = db
        .prepare('INSERT INTO trip (label, created_at) VALUES (?, ?)')
        .run(label, new Date().toISOString());
      const id = Number(lastInsertRowid);
      const insertLeg = db.prepare('INSERT INTO trip_leg (trip_id, seq, flight_number, date) VALUES (?, ?, ?, ?)');
      legs.forEach((leg, seq) => insertLeg.run(id, seq, leg.flightNumber, leg.date));
      return getTrip(id)!;
    },
    getTrip,
    listTrips: () =>
      (db.prepare('SELECT * FROM trip ORDER BY id DESC').all() as unknown as TripRow[]).map(toTrip),
    setTripActive(id, active) {
      db.prepare('UPDATE trip SET active = ? WHERE id = ?').run(active ? 1 : 0, id);
    },
    saveTripState(id, view, nextPollAt) {
      db.prepare('UPDATE trip SET last_view = ?, next_poll_at = ? WHERE id = ?').run(JSON.stringify(view), nextPollAt, id);
    },
    recordSourceResults(subjectKey, results) {
      for (const r of results) {
        const fields = Object.entries(r.fields).filter(([, v]) => v !== undefined);
        if (r.error && fields.length === 0) {
          insertObservation.run(r.fetchedAt, r.source, 'flight', subjectKey, null, null, 0, r.error);
        }
        for (const [field, v] of fields) {
          insertObservation.run(r.fetchedAt, r.source, 'flight', subjectKey, field, v!.value, v!.paywalled ? 1 : 0, r.error ?? null);
        }
      }
    },
    recordObservations(kind, subjectKey, source, observedAt, fields) {
      for (const [field, value] of Object.entries(fields)) {
        insertObservation.run(observedAt, source, kind, subjectKey, field, value, 0, null);
      }
    },
    countObservations: () => (db.prepare('SELECT count(*) AS n FROM observation').get() as { n: number }).n,
    hasAlert: (key) => db.prepare('SELECT 1 FROM alert WHERE dedupe_key = ?').get(key) !== undefined,
    recordAlert(event, pushed) {
      db.prepare('INSERT OR IGNORE INTO alert (dedupe_key, sent_at, body, trip_id, title, event_at, pushed) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(event.dedupeKey, new Date().toISOString(), event.message, tripIdOf(event.dedupeKey), event.title, event.at ?? null, pushed ? 1 : 0);
    },
    recordTell(slot, id, content, dedupeKey, ringsUntil, topic = null) {
      db.prepare(
        `INSERT OR IGNORE INTO tell (id, slot, put_at, content, put, dedupe_key, rings_until, topic) SELECT ?, ?, ?, ?, 0, ?, ?, ?
         WHERE NOT EXISTS (SELECT 1 FROM tell WHERE dedupe_key = ?)`
      ).run(id, slot, new Date().toISOString(), content, dedupeKey, ringsUntil, topic, dedupeKey);
    },
    recordClear(slot, dedupeKey) {
      db.prepare(
        `INSERT OR IGNORE INTO tell (id, slot, put_at, content, put, dedupe_key, clears) SELECT ?, ?, ?, NULL, 1, ?, 1
         WHERE NOT EXISTS (SELECT 1 FROM tell WHERE dedupe_key = ?)`
      ).run(`clear:${dedupeKey}`, slot, new Date().toISOString(), dedupeKey, dedupeKey);
    },
    restateTell(old, id, content) {
      db.prepare('INSERT OR IGNORE INTO tell (id, slot, put_at, content, put, dedupe_key, topic) VALUES (?, ?, ?, ?, 0, ?, ?)')
        .run(id, old.slot, new Date().toISOString(), content, old.dedupeKey, old.topic);
    },
    unsettledTells: (slot) =>
      (db.prepare(
        `SELECT id, slot, content, put, dedupe_key, rings_until, clears, topic, NOT EXISTS (SELECT 1 FROM tell later WHERE later.slot = t.slot AND later.rowid > t.rowid) AS newest
         FROM tell t WHERE withdrawn_at IS NULL AND (? IS NULL OR slot = ?) ORDER BY rowid`
      ).all(slot ?? null, slot ?? null) as unknown as { id: string; slot: string; content: string | null; put: number | null; newest: number; dedupe_key: string | null; rings_until: string | null; clears: number; topic: string | null }[])
        .map((r) => ({
          id: r.id, slot: r.slot, content: r.content, put: r.put !== 0 || r.content === null, newest: r.newest === 1,
          dedupeKey: r.dedupe_key, ringsUntil: r.rings_until, topic: r.topic, clears: r.clears === 1,
        })),
    markTellPut(id) {
      db.prepare('UPDATE tell SET put = 1 WHERE id = ?').run(id);
    },
    markTellWithdrawn(id) {
      db.prepare('UPDATE tell SET withdrawn_at = ? WHERE id = ? AND withdrawn_at IS NULL').run(new Date().toISOString(), id);
    },
    listAlerts: (tripId) =>
      (db.prepare(
        `SELECT sent_at, title, event_at, pushed, body FROM alert
         WHERE trip_id = ? OR (trip_id IS NULL AND dedupe_key LIKE ?)
         ORDER BY sent_at DESC, rowid DESC`
      ).all(tripId, `t${tripId}:%`) as unknown as AlertRow[]).map(toTripAlert),
    close: () => db.close(),
  };
}
