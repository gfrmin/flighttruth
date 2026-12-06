// An agent's side of the inbox: gfrmin/inbox-protocol, PROTOCOL.md version 1, at the tag below.
//
// A port of the protocol's own client (src/inbox_protocol.py), cut to the calls this service
// makes: it only tells, so it puts and withdraws and never reads answers. `plain`, `checked` and
// `ident` follow the Python line for line; tests/inbox.test.ts runs both on the same inputs and
// holds the client file there to the sha256 below.

import { createHash } from 'node:crypto';

export const PROTOCOL = {
  tag: 'v1.1.0',
  clientSha256: 'd0a278f390a2f0c504db5f54f1499c2acfcf79497c98b0a8a5f455834f181437',
} as const;

export const LIMITS = {
  id: 120,
  title: 120,
  body: 3000,
  link: 300,
  options: 4,
  option_id: 24,
  option_label: 24,
  text: 3000,
  hold_max: 3600,
  hold_outward_min: 60,
  expires_days: 30,
  expires_slack: 3600,
  result: 200,
  wait_max: 55,
  answers: 100,
  request_bytes: 131072,
} as const;

/** A tell: what the owner should know. This service offers no options, so it never asks. */
export interface Tell {
  title: string;
  body?: string;
  link?: string;
  urgent?: boolean;
}

export type State = 'open' | 'answered' | 'taken' | 'seen' | 'withdrawn' | 'expired';
const STATES = new Set<string>(['open', 'answered', 'taken', 'seen', 'withdrawn', 'expired']);

/** The inbox did not answer, or not now: the same call again later is right. */
export class Unwell extends Error {}

/** The inbox will not do this, now or later. `state` is the item's, when it said one. */
export class Refused extends Error {
  constructor(readonly status: number, why: string, readonly state: string | null = null) {
    super(`status ${status}: ${why}`);
  }
}

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/;
const TOKEN_RE = /^[!-~]+$/;
// The client's STRICT categories: Cc Cf Cs Co Zl Zp, and Cn (unassigned in this runtime's Unicode).
const STRICT = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Zl}\p{Zp}\p{Cn}]/u;
const UNSEEN = /[\p{Zs}\p{M}]/u; // Zs Mn Mc Me
const JOINERS = new Set(['‌', '‍']);
const IN_BODY = new Set(['\n', '\r', '\t']);
// Python's str.split() and strip() with no argument: the whitespace left once `fits` has run is
// every space separator, plus the tab and carriage return a body keeps.
const SPACES = /[\p{Zs}\t\r]+/u;
const EDGE_SPACES = /^[\p{Zs}\t\r\n]+|[\p{Zs}\t\r\n]+$/gu;
const AGAIN = new Set([408, 425, 429]);
const RESPONSE_BYTES = 4_000_000;

const codePoints = (text: string): string[] => [...text];

/** A character this client lets an item's text hold (PROTOCOL.md, "An item"). */
export const fits = (c: string, lines = false): boolean =>
  JOINERS.has(c) || (lines && IN_BODY.has(c)) || !STRICT.test(c);

/** Whether the text shows anything: some character that is not a space, a joiner or a combining mark. */
export const visible = (text: string): boolean =>
  codePoints(text).some((c) => !JOINERS.has(c) && !UNSEEN.test(c));

/**
 * Text an item may carry, from any text: what does not fit becomes a space, runs of space become
 * one, line ends stay only if `lines`, and it is cut to `limit` with its end marked. Text that
 * would show nothing comes back as "": a title needs a fallback.
 */
export function plain(text: string, limit: number, lines = false): string {
  const kept = codePoints(text).map((c) => (fits(c, lines) ? c : ' ')).join('');
  const rows = kept.split('\n').map((row) => row.split(SPACES).filter(Boolean).join(' '));
  const whole = rows.join('\n').replace(EDGE_SPACES, '');
  const points = codePoints(whole);
  const cut = points.length <= limit
    ? whole
    : points.slice(0, limit - 1).join('').replace(/[\p{Zs}\t\r\n]+$/u, '') + '…';
  return visible(cut) ? cut : '';
}

function text(value: unknown, what: string, limit: number, lines = false, least = 1): string {
  const points = typeof value === 'string' ? codePoints(value) : null;
  if (!points || points.length < least || points.length > limit || points.some((c) => !fits(c, lines))) {
    throw new Error(`${what}: ${least} to ${limit} characters, each one that fits`);
  }
  return value as string;
}

/** The tell as it is sent: checked against every limit, without what is only a default. */
export function checked(tell: Tell): Tell {
  const known = new Set(['title', 'body', 'link', 'urgent']);
  if (Object.keys(tell).some((k) => !known.has(k))) throw new Error('a tell is a title and any of body, link, urgent');
  const title = text(tell.title, 'title', LIMITS.title);
  if (!visible(title)) throw new Error('title: something that shows');
  const body = text(tell.body ?? '', 'body', LIMITS.body, true, 0);
  const link = tell.link ?? null;
  if (link !== null) {
    if (!text(link, 'link', LIMITS.link).startsWith('https://')) throw new Error('link: https:// only');
    if (link.includes(' ')) throw new Error('link: no spaces');
  }
  const urgent = tell.urgent ?? false;
  if (typeof urgent !== 'boolean') throw new Error('urgent: true or false');
  return { title, ...(body ? { body } : {}), ...(link !== null ? { link } : {}), ...(urgent ? { urgent } : {}) };
}

/** One spelling of a tell's content, as the Python client's json.dumps(sort_keys=True) writes it. */
export function canonical(tell: Tell): string {
  const sent: Record<string, unknown> = { ...checked(tell) };
  const sorted = Object.fromEntries(Object.keys(sent).sort().map((k) => [k, sent[k]]));
  return JSON.stringify(sorted);
}

/** An id made from the content: other content, other id. */
export function ident(prefix: string, tell: Tell): string {
  const name = `${prefix}.${createHash('sha256').update(canonical(tell)).digest('hex').slice(0, 16)}`;
  if (!ID_RE.test(name)) throw new Error('an id is 1 to 120 of A-Z a-z 0-9 . _ : -, the first a letter or digit');
  return name;
}

export interface Inbox {
  /** This needs the owner: the item's state, `open` when it is new. */
  put(id: string, tell: Tell): Promise<State>;
  /** It no longer needs the owner. The state after, or null: the inbox never had it. */
  withdraw(id: string): Promise<State | null>;
}

export function createInbox(url: string, token: string, fetchImpl: typeof fetch = fetch, timeoutMs = 20_000): Inbox {
  if (!url.startsWith('https://')) throw new Error('the inbox is asked over HTTPS alone');
  const bearer = token.trim();
  if (!TOKEN_RE.test(bearer)) throw new Error('a token is printable ASCII with no spaces');
  const base = `${url.replace(/\/+$/, '')}/v1`;

  async function call(method: string, path: string[], body?: object): Promise<Record<string, unknown>> {
    const target = [base, ...path.map(encodeURIComponent)].join('/');
    let res: Response;
    let raw: string;
    try {
      res = await fetchImpl(target, {
        method,
        headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: 'manual', // a token goes nowhere else
        signal: AbortSignal.timeout(timeoutMs),
      });
      raw = await res.text();
    } catch (err) {
      throw new Unwell((err as Error).name);
    }
    const parsed = (): unknown => {
      try { return raw.length <= RESPONSE_BYTES ? JSON.parse(raw) : null; } catch { return null; }
    };
    if (res.status !== 200) {
      const said = parsed() as { error?: unknown; state?: unknown } | null;
      const why = said && typeof said === 'object' ? String(said.error) : 'no reason given';
      if (AGAIN.has(res.status) || res.status >= 500) throw new Unwell(`status ${res.status}: ${why}`);
      throw new Refused(res.status, why, said && typeof said.state === 'string' ? said.state : null);
    }
    const found = parsed();
    if (!found || typeof found !== 'object' || Array.isArray(found)) throw new Unwell('the answer is not an object');
    return found as Record<string, unknown>;
  }

  const stateOf = (found: Record<string, unknown>): State => {
    if (typeof found.state !== 'string' || !STATES.has(found.state)) throw new Unwell('the answer names no state');
    return found.state as State;
  };

  const checkId = (id: string) => {
    if (!ID_RE.test(id)) throw new Error('an id is 1 to 120 of A-Z a-z 0-9 . _ : -, the first a letter or digit');
  };

  return {
    async put(id, tell) {
      checkId(id);
      return stateOf(await call('PUT', ['items', id], checked(tell)));
    },
    async withdraw(id) {
      checkId(id);
      try {
        return stateOf(await call('DELETE', ['items', id]));
      } catch (err) {
        if (err instanceof Refused && err.status === 404) return null;
        throw err;
      }
    },
  };
}
