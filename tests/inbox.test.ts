// The inbox client (src/inbox.ts) held to gfrmin/inbox-protocol at its pinned tag: the client
// file and PROTOCOL.md are fetched at the tag and checked against their sha256, the limits are
// the document's own, and plain/ident run beside the Python client on the same inputs.
import { describe, it, expect, beforeAll } from 'vitest';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checked, createInbox, ident, LIMITS, plain, PROTOCOL, Refused, Unwell, type Tell } from '../src/inbox.js';

const AT_TAG = `https://raw.githubusercontent.com/gfrmin/inbox-protocol/${PROTOCOL.tag}`;
const PROTOCOL_MD_SHA256 = 'ec27f15424d2065d2f1bddc656af27a8edbf17450c1ddb185167d7a332387c7d';

const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
async function published(path: string): Promise<Buffer> {
  const res = await fetch(`${AT_TAG}/${path}`);
  if (!res.ok) throw new Error(`${path} at ${PROTOCOL.tag}: ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

let clientDir = '';
let protocolMd = '';

beforeAll(async () => {
  const [client, doc] = await Promise.all([published('src/inbox_protocol.py'), published('PROTOCOL.md')]);
  expect(sha256(client), `src/inbox_protocol.py at ${PROTOCOL.tag}`).toBe(PROTOCOL.clientSha256);
  expect(sha256(doc), `PROTOCOL.md at ${PROTOCOL.tag}`).toBe(PROTOCOL_MD_SHA256);
  clientDir = mkdtempSync(join(tmpdir(), 'inbox-client-'));
  writeFileSync(join(clientDir, 'inbox_protocol.py'), client);
  protocolMd = doc.toString('utf8');
}, 30_000);

/** Runs the pinned Python client on each case: [fn, ...args] → its result, or "ValueError". */
function python(cases: unknown[][]): unknown[] {
  const script = `
import json, sys
sys.path.insert(0, ${JSON.stringify(clientDir)})
import inbox_protocol as inbox
out = []
for fn, *args in json.loads(sys.stdin.read()):
    try:
        out.append(getattr(inbox, fn)(*args))
    except ValueError:
        out.append("ValueError")
print(json.dumps(out))
`;
  const run = spawnSync('python3', ['-I', '-c', script], { input: JSON.stringify(cases), encoding: 'utf8' });
  if (run.status !== 0) throw new Error(`python3 (3.12 or later) runs the pinned client: ${run.stderr || run.error}`);
  return JSON.parse(run.stdout);
}

const ours = (fn: string, args: unknown[]): unknown => {
  try {
    if (fn === 'plain') return plain(...(args as [string, number, boolean]));
    if (fn === 'ident') return ident(...(args as [string, Tell]));
    throw new Error(fn);
  } catch (err) {
    if ((err as Error).message === fn) throw err;
    return 'ValueError';
  }
};

// Characters where a port could go wrong: controls, format and direction marks, joiners,
// combining marks, every kind of space and line end, private use, astral, unassigned.
const POOL = [
  'a', 'Z', '7', ' ', '  ', '\t', '\n', '\r', '\r\n', '\x00', '\x07', '\x1f', '\x7f', '\x85', ' ', '­',
  '́', 'ः', '⃝', '؜', '​', '‌', '‍', '‎', '‏', ' ', ' ',
  '‪', '‮', '⁦', '⁩', ' ', ' ', ' ', ' ', '　', '﻿', '',
  '\u{f0000}', '\ud800', '͸', 'é', 'ש', 'ب', '中', '👨', '👩', '✈', '→', '…', '"', '\\', '{',
];

function fuzz(seed: number, count: number): string[] {
  let x = seed;
  const next = () => ((x = (x * 1103515245 + 12345) & 0x7fffffff), x);
  return Array.from({ length: count }, () => Array.from({ length: next() % 40 }, () => POOL[next() % POOL.length]).join(''));
}

describe('the inbox client against the pinned protocol', () => {
  it('uses the limits PROTOCOL.md publishes as data', () => {
    const block = /### Limits, as data[\s\S]*?```json\n([\s\S]*?)```/.exec(protocolMd);
    expect(block).not.toBeNull();
    expect(LIMITS).toEqual(JSON.parse(block![1]));
  });

  it("passes the Python client's own plain() examples", () => {
    expect(plain('  a\x00b\tc \n d  ', 120)).toBe('a b c d');
    expect(plain('one  \n\n two\x07', 1500, true)).toBe('one\n\ntwo');
    expect(plain('x'.repeat(130), 120)).toBe('x'.repeat(119) + '…');
    for (const text of ['', '   ', '​', '‏', '‌́', '\x00\t']) expect(plain(text, 120)).toBe('');
    expect(plain('a‮b c', 120)).toBe('a b c');
    expect(plain('👨‍👩', 120)).toBe('👨‍👩');
    expect(plain('one\r\ntwo', 1500, true)).toBe('one\ntwo');
  });

  it('makes the same text as the Python client from any text', () => {
    const texts = [...fuzz(11, 400), 'x'.repeat(5000), `${'é'.repeat(118)}  tail`, `${'👨'.repeat(119)} b`];
    const cases = texts.flatMap((t) => [['plain', t, 120, false], ['plain', t, 3000, true], ['plain', t, 10, true]]);
    const theirs = python(cases);
    cases.forEach((c, i) => expect(ours(c[0] as string, c.slice(1)), JSON.stringify(c)).toEqual(theirs[i]));
  });

  it('makes the same id as the Python client for the same tell, and refuses what it refuses', () => {
    const tells: Tell[] = [
      { title: 'Trip: EY101 cancelled' },
      { title: 'Trip: EY101 cancelled', urgent: true },
      { title: 'Trip: EY101 cancelled', body: 'EY101 TLV → AUH is reported Cancelled\nsecond line\ttab', urgent: true },
      { title: 'é → 中 ✈ "q" \\ {', body: '', link: 'https://flights.example/trips.html?id=3' },
      { title: 'x', urgent: false, body: '' },
      { title: '' },
      { title: 'a‮b' },
      { title: 't', link: 'http://flights.example/' },
      { title: 't', link: 'https://a b' },
      { title: '‌́' },
      ...fuzz(23, 200).map((t) => ({ title: plain(t, 120) || 'fallback', body: plain(t, 3000, true) })),
      ...fuzz(31, 100).map((t) => ({ title: t || 'x' })),
    ];
    const cases = tells.map((t) => ['ident', 'change', t]);
    const theirs = python(cases);
    cases.forEach((c, i) => expect(ours('ident', c.slice(1)), JSON.stringify(c)).toEqual(theirs[i]));
  });

  it('sends a tell without what is only a default', () => {
    expect(checked({ title: 't', body: '', urgent: false })).toEqual({ title: 't' });
    expect(() => checked({ title: 't', options: [] } as unknown as Tell)).toThrow();
  });
});

describe('the inbox client on the wire', () => {
  interface Asked { method: string; url: string; headers: Record<string, string>; body: unknown; redirect?: string }
  const wire = (...answers: (Response | Error)[]) => {
    const asked: Asked[] = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      asked.push({
        method: init.method!, url, headers: init.headers as Record<string, string>,
        body: init.body ? JSON.parse(init.body as string) : undefined, redirect: init.redirect,
      });
      const next = answers.shift()!;
      if (next instanceof Error) throw next;
      return next;
    }) as unknown as typeof fetch;
    return { asked, fetchImpl };
  };
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

  // PROTOCOL.md, "With curl": PUT $INBOX/v1/items/<id> with the bearer token and a JSON item.
  it('puts as the published example does', async () => {
    const { asked, fetchImpl } = wire(json(200, { state: 'open' }));
    const inbox = createInbox('https://inbox.example:6170/', 'tok-3f9a\n', fetchImpl);
    expect(await inbox.put('backup-2026-12-04', { title: 'Backup failed twice', urgent: false })).toBe('open');
    expect(asked).toEqual([{
      method: 'PUT', url: 'https://inbox.example:6170/v1/items/backup-2026-12-04',
      headers: { Authorization: 'Bearer tok-3f9a', 'Content-Type': 'application/json' },
      body: { title: 'Backup failed twice' }, redirect: 'manual',
    }]);
  });

  it('withdraws with DELETE, and an id the inbox never had is null', async () => {
    const { asked, fetchImpl } = wire(json(200, { state: 'withdrawn' }), json(404, { error: 'no such item' }));
    const inbox = createInbox('https://inbox.example', 'tok', fetchImpl);
    expect(await inbox.withdraw('change.0123456789abcdef')).toBe('withdrawn');
    expect(await inbox.withdraw('change.fedcba9876543210')).toBeNull();
    expect(asked.map((a) => [a.method, a.url, a.body])).toEqual([
      ['DELETE', 'https://inbox.example/v1/items/change.0123456789abcdef', undefined],
      ['DELETE', 'https://inbox.example/v1/items/change.fedcba9876543210', undefined],
    ]);
  });

  it('reads the statuses as the protocol does: some again later, the rest never', async () => {
    for (const status of [408, 425, 429, 500, 503]) {
      await expect(createInbox('https://i.example', 't', wire(json(status, { error: 'busy' })).fetchImpl).put('a', { title: 't' })).rejects.toBeInstanceOf(Unwell);
    }
    for (const status of [301, 400, 401, 409, 413]) {
      const put = createInbox('https://i.example', 't', wire(json(status, { error: 'no', state: 'seen' })).fetchImpl).put('a', { title: 't' });
      await expect(put).rejects.toBeInstanceOf(Refused);
      await expect(put).rejects.toMatchObject({ status });
    }
    await expect(createInbox('https://i.example', 't', wire(new TypeError('fetch failed')).fetchImpl).put('a', { title: 't' })).rejects.toBeInstanceOf(Unwell);
    await expect(createInbox('https://i.example', 't', wire(json(200, { state: 'lost' })).fetchImpl).put('a', { title: 't' })).rejects.toBeInstanceOf(Unwell);
    await expect(createInbox('https://i.example', 't', wire(json(200, [])).fetchImpl).put('a', { title: 't' })).rejects.toBeInstanceOf(Unwell);
  });

  it('refuses before the wire what the inbox would refuse', async () => {
    const { asked, fetchImpl } = wire();
    expect(() => createInbox('http://inbox.example', 't', fetchImpl)).toThrow(/HTTPS/);
    expect(() => createInbox('https://inbox.example', 'two words', fetchImpl)).toThrow(/token/);
    const inbox = createInbox('https://inbox.example', 't', fetchImpl);
    await expect(inbox.put('-bad', { title: 't' })).rejects.toThrow(/id/);
    await expect(inbox.put('ok', { title: 'a‮b' })).rejects.toThrow(/title/);
    expect(asked).toEqual([]);
  });
});
