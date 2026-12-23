// The guard that keeps personal data out of this public repo (.githooks/). Every value here is made
// up; a line that holds a shape the guard blocks ends in PII-OK, or the guard would block this file.
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const repo = fileURLToPath(new URL('..', import.meta.url));
const hooks = join(repo, '.githooks');
const guard = join(hooks, 'pii_check.py');

const newDir = () => mkdtempSync(join(tmpdir(), 'pii-check-'));
let dir = '';

function run(cmd: string, args: string[], cwd: string, input = '') {
  // Nothing of the machine that runs the tests: no git settings, no private list.
  const env = {
    PATH: process.env.PATH,
    HOME: dir,
    LIFE_AGENT_KB: join(dir, 'kb'),
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };
  const { status, stdout, stderr } = spawnSync(cmd, args, { cwd, env, input, encoding: 'utf8' });
  return { status, out: stdout + stderr };
}

/** For each line of text, the kinds that the shape rules name: none when it may pass. */
function kinds(lines: readonly string[]): Record<string, string[]> {
  const file = join(dir, 'lines.txt');
  writeFileSync(file, lines.join('\n'));
  const { out } = run('python3', [guard, '--shapes-only', file], repo);
  const found = [...out.matchAll(/lines\.txt:(\d+): (.*)/g)];
  return Object.fromEntries(lines.map((line, i) => [line, found.filter((m) => Number(m[1]) === i + 1).map((m) => m[2])]));
}

it('blocks each shape', () => {
  const blocked = [
    ['email (non-allowlisted domain)', 'mail chan@example.test'], // PII-OK
    ['israeli-id (checksum-valid)', 'id 123456782'], // PII-OK
    ['passport-shape', 'AB1234567'], // PII-OK
    ['israeli-mobile-shape', 'call 0541234567'], // PII-OK
    ['personal-path (non-placeholder root)', 'see /srv/trips'], // PII-OK
    ['personal-path (machine prefix)', `see ${dir}/trips`],
    ['hk-phone-shape', 'call 2345 6789 today'], // PII-OK
    ['hk-phone-shape', 'HK 9123-4567'], // PII-OK
    ['hk-phone-shape', 'whatsapp +85291234567'], // PII-OK
    ['hk-phone-shape', 'whatsapp +852 2130 2245'], // PII-OK
    ['hk-phone-shape', 'office (852) 2345 6789'], // PII-OK
    ['hk-phone-shape', 'office 852-2345-6789'], // PII-OK
    ['hk-phone-shape', '{"phone": "91234567"}'], // PII-OK
    ['hk-phone-shape', 'Mobile no. 91234567'], // PII-OK
    ['hk-phone-shape', 'Tel: 2130 2245'], // PII-OK
    ['hk-phone-shape', 'Fax: 91234567'], // PII-OK
    ['hk-phone-shape', 'cell 91234567'], // PII-OK
    ['hk-phone-shape', 'MOB 5234 1530'], // PII-OK
    ['hk-phone-shape', 'KLM 5234 1530, call 9123 4567'], // PII-OK
    ['hk-phone-shape', 'KLM 9123-4567'], // PII-OK
    ['hk-phone-shape', 'about flight 9123 4567'], // PII-OK
    ['hk-phone-shape', 'altitude 3500-4500, call 9123-4567'], // PII-OK
    ['hk-phone-shape', 'altitude 9123 4567'], // PII-OK
    ['hk-phone-shape', 'HKD 3000-5000 from 9123-4567'], // PII-OK
    ['hkid-shape', 'HKID A123456(7)'], // PII-OK
    ['personal-name (title)', 'pick up Mr Chan Tai Man'], // PII-OK
    ['personal-name (title)', 'seat for Dr. Chan'], // PII-OK
    ['personal-name (title)', 'seat for Mrs Chan'], // PII-OK
    ['personal-name (title)', 'seat for Ms Chan'], // PII-OK
    ['personal-name (title)', 'seat for Miss Chan'], // PII-OK
    ['personal-name (title)', 'seat for Prof. Chan'], // PII-OK
    ['personal-name (title)', "Don't Miss Your Flight, Miss Chan"], // PII-OK
    ['israeli-mobile-shape', 'Mobile: 054-123-4567'], // PII-OK
    ['israeli-mobile-shape', 'call +972-54-123-4567'], // PII-OK
    ['passport-shape', 'Passport no. K1234567'], // PII-OK
    ['account-number-shape', 'Account no. 12-345-678901'], // PII-OK
    ['account-number-shape', 'acct 12-345-678901'], // PII-OK
    ['account-number-shape', 'a/c 12-345-678901'], // PII-OK
    ['document-ref-shape', 'ref INV/2026/00042'], // PII-OK
    ['email (hidden separator)', 'mail chan.taiman [at] example.test'], // PII-OK
    ['email (hidden separator)', 'mail chan (at) example (dot) test'], // PII-OK
    ['tailnet-address (CGNAT 100.64/10)', 'http://100.64.0.1:3000'], // PII-OK
    ['tailnet-host', 'http://examplebox.tail1a2b.ts.net'], // PII-OK
    ['person-id', 'const TELEGRAM_CHAT_ID = 448120973;'], // PII-OK
    ['person-id', '{"user_id": 448120973}'], // PII-OK
    ['person-id', 'owner_id = 448120973'], // PII-OK
    ['person-id', '{"telegramId": "448120973"}'], // PII-OK
  ];
  expect(kinds(blocked.map(([, line]) => line))).toEqual(Object.fromEntries(blocked.map(([kind, line]) => [line, [kind]])));
});

it('lets ordinary text through', () => {
  const ordinary = [
    ['an address made for examples', 'mail user@example.com'],
    ['nine digits that are no identity number', 'id 123456789'],
    ['a route of the server', 'GET /api/trips/1'],
    ['two clock times', 'LHR-JFK 2130 2245, back 2300-0610'],
    ['two years', 'Copyright (C) 2025-2026'],
    ['a flight number, then a time', 'UA 5234 1530'],
    ['the same with an airline code of three letters', 'KLM 5234 1530'],
    ['the same with the word flight', 'Flight 5234 1530'],
    ['a flight number of three digits, then two times', 'BA 852 2130 2245'],
    ['heights', 'between 3000-5000 ft'],
    ['other units', '3000-5000 feet, 3000-5000 m, 3000-5000 metres, 3000-5000 km, 3000-5000 mi, 3000-5000 miles, 3000-5000 nm, 3000-5000 kt, 3000-5000 kts, 3000-5000 kg'],
    ['words before a range', 'altitude 3000-5000, height 3000-5000, ports 3000-5000, HKD 3000-5000, USD 3000-5000, EUR 3000-5000, GBP 3000-5000'],
    ['a row of numbers', '<svg viewBox="0 0 2400 1200">'],
    ['a position', '51.5074 2345.6'],
    ['part of a longer id', '0f8b2c1d-5234-4321-9abc-0123456789ab'],
    ['a booking number after a word that ends like tel', 'Hotel: 23456789'],
    ['a CVE number', 'fixed in vite 8.1 (CVE-2026-9358)'],
    ['a date after a contact word', 'mobile-20261223.html'],
    ['a flight number and its code share', 'AA6942 / BA1530 (AA100)'],
    ['an airport named after a doctor', '"name": "Dr. Babasaheb Ambedkar International Airport"'],
    ['the same without Airport', '"name": "Dr. Babasaheb Ambedkar International"'],
    ['the same without International', '"name": "Dr. Babasaheb Ambedkar Airport"'],
    ['Miss that is no title', "Don't Miss Your, Miss Out, Miss The, Miss This, Miss Any, Miss It"],
    ['airline MS', 'MS 777 to Cairo, 350 ms later'],
    ['a flight that starts with 05', 'flight 052 at 12:34, 053 1234'],
    ['the word passport', 'passport control, gate K12, flight 1234567'],
    ['a/c for aircraft', 'a/c 320 2130 2245'],
    ['a date in a path', 'LHR/2026/12/23'],
    ['a flight number that looks like a year', 'https://example.com/flight-tracker/AA/2023?year=2026'],
    ['code with a variable called at', 'if (at) trip.done = seen[at].status;'],
    ['a public address', 'http://100.200.0.1 and version 100.64.0.1.2'],
    ['a flight id', 'const flightId = 448120973;'],
    ['the account of a site with a tracking service', 'loader_config={accountID:"1234567"}'],
  ];
  expect(kinds(ordinary.map(([, line]) => line))).toEqual(Object.fromEntries(ordinary.map(([, line]) => [line, []])));
});

// A clone with these hooks on, its remote, and a private list that holds one made-up word.
// Built once; each test gets a copy.
let seed: string;
let work: string;

beforeAll(() => {
  dir = seed = newDir();
  work = join(dir, 'work');
  mkdirSync(join(dir, 'kb'));
  writeFileSync(join(dir, 'kb', 'pii-patterns.txt'), 'zzyzx\n');
  mkdirSync(work);
  git('init', '--quiet', '--initial-branch=master');
  git('init', '--quiet', '--bare', '../remote.git');
  git('config', 'core.hooksPath', '.githooks');
  git('remote', 'add', 'origin', '../remote.git');
  cpSync(hooks, join(work, '.githooks'), { recursive: true, filter: (f) => !f.includes('__pycache__') });
  commit('start', { 'notes.txt': 'hello\n' });
  git('push', '--quiet', '--no-verify', 'origin', 'master');
});

afterAll(() => rmSync(seed, { recursive: true, force: true }));

beforeEach(() => {
  dir = newDir();
  work = join(dir, 'work');
  cpSync(seed, dir, { recursive: true });
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

function git(...args: string[]): string {
  const { status, out } = run('git', args, work);
  expect(status, out).toBe(0);
  return out.trim();
}

function write(files: Record<string, string>) {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(work, name)), { recursive: true });
    writeFileSync(join(work, name), text);
  }
}

/** Commit past the commit hook, as a clone would that never turned the hooks on. */
function commit(message: string, files: Record<string, string>): string {
  write(files);
  git('add', '--all');
  git('commit', '--quiet', '--no-verify', '-m', message);
  return git('rev-parse', '--short=10', 'HEAD');
}

const push = (...args: string[]) => run('git', ['push', ...args], work);

const leak = 'call 2345 6789\n'; // PII-OK
const blocked = (at: string, file = 'notes.txt') => `${at}:${file}:1: hk-phone-shape`;

describe('the push hook', () => {
  it('reads each commit of a new branch, not only the end', () => {
    git('switch', '--quiet', '-c', 'new');
    const at = commit('add', { 'notes.txt': leak });
    commit('remove', { 'notes.txt': 'hello again\n' });
    const { status, out } = push('origin', 'new');
    expect(status).not.toBe(0);
    expect(out).toContain(blocked(at));
    expect(out).not.toContain('2345');
  });

  it('reads each commit of a branch the remote has', () => {
    const at = commit('add', { 'notes.txt': leak });
    commit('remove', { 'notes.txt': 'hello again\n' });
    expect(push('origin', 'master').out).toContain(blocked(at));
  });

  it('reads each commit of a forced push', () => {
    commit('first try', { 'notes.txt': 'first\n' });
    git('push', '--quiet', 'origin', 'master');
    git('reset', '--quiet', '--hard', 'HEAD^');
    const at = commit('add', { 'notes.txt': leak });
    commit('remove', { 'notes.txt': 'second\n' });
    expect(push('--force', 'origin', 'master').out).toContain(blocked(at));
  });

  it('reads what a merge commit alone changes', () => {
    git('switch', '--quiet', '-c', 'side');
    commit('side', { 'side.txt': 'side\n' });
    git('switch', '--quiet', 'master');
    commit('main', { 'main.txt': 'main\n' });
    git('merge', '--quiet', '--no-commit', '--no-ff', 'side');
    const at = commit('merge', { 'notes.txt': leak });
    commit('remove', { 'notes.txt': 'hello\n' });
    expect(push('origin', 'master').out).toContain(blocked(at));
  });

  it('reads the first commit of a history the remote does not have', () => {
    git('switch', '--quiet', '--orphan', 'other');
    git('checkout', '--quiet', 'master', '--', '.githooks');
    const at = commit('add', { 'notes.txt': leak });
    commit('remove', { 'notes.txt': 'hello\n' });
    expect(push('origin', 'other').out).toContain(blocked(at));
  });

  it('goes over a commit that deletes a file', () => {
    rmSync(join(work, 'notes.txt'));
    commit('remove', { 'more.txt': 'more\n' });
    expect(push('origin', 'master')).toMatchObject({ status: 0 });
  });

  it('reads a commit that is named with a space', () => {
    const at = commit('add a line', { 'notes.txt': leak });
    expect(push('origin', 'HEAD^{/add a}:refs/heads/new').out).toContain(blocked(at));
  });

  it('does not read again what the remote has', () => {
    commit('add', { 'notes.txt': leak });
    commit('remove', { 'notes.txt': 'hello again\n' });
    git('push', '--quiet', '--no-verify', 'origin', 'master');
    git('switch', '--quiet', '-c', 'new', 'HEAD~2');
    commit('new', { 'new.txt': 'new\n' });
    git('merge', '--quiet', '--no-verify', 'master');
    expect(push('origin', 'new')).toMatchObject({ status: 0 });
  });

  it('does not read again what the remote has when it is given as a URL', () => {
    commit('add', { 'notes.txt': leak });
    commit('remove', { 'notes.txt': 'hello again\n' });
    git('push', '--quiet', '--no-verify', '../remote.git', 'master');
    commit('more', { 'notes.txt': 'more\n' });
    expect(push('../remote.git', 'master')).toMatchObject({ status: 0 });
  });

  // What this clone last saw of the remote (refs/remotes) stays when a leak is taken off it.
  it('reads again a commit that left the remote with its branch', () => {
    git('switch', '--quiet', '-c', 'topic');
    const at = commit('add', { 'notes.txt': leak });
    git('push', '--quiet', '--no-verify', 'origin', 'topic');
    git('-C', '../remote.git', 'branch', '--quiet', '-D', 'topic');
    git('fetch', '--quiet', 'origin');
    for (const ref of ['topic', 'topic:other']) expect(push('origin', ref).out).toContain(blocked(at));
  });

  it('reads again a commit that left the remote when master was set back', () => {
    const at = commit('add', { 'notes.txt': leak });
    git('push', '--quiet', '--no-verify', 'origin', 'master');
    git('-C', '../remote.git', 'update-ref', 'refs/heads/master', 'master^');
    commit('more', { 'more.txt': 'more\n' });
    expect(push('origin', 'master').out).toContain(blocked(at));
  });

  it('asks the place it pushes to, not the one it fetches from', () => {
    const at = commit('add', { 'notes.txt': leak });
    git('push', '--quiet', '--no-verify', 'origin', 'master');
    git('init', '--quiet', '--bare', '../second.git');
    git('config', 'remote.origin.pushurl', '../second.git');
    expect(push('origin', 'master').out).toContain(blocked(at));
  });

  it('refuses the push when the remote does not say what it has', () => {
    const update = `refs/heads/new ${git('rev-parse', 'HEAD')} refs/heads/new ${'0'.repeat(40)}\n`;
    for (const at of [['origin', '../gone.git'], []]) {
      const { status, out } = run('python3', [guard, '--prepush', ...at], work, update);
      expect(status).toBe(2);
      expect(out).toContain('this push is refused');
      expect(out).not.toContain('Traceback');
    }
  });

  it('refuses a tag on a file or a folder, which no commit names', () => {
    writeFileSync(join(work, 'loose.txt'), leak);
    git('tag', 'file', git('hash-object', '-w', 'loose.txt'));
    git('tag', '-a', '-m', 'a file', 'note', 'file');
    git('tag', 'folder', git('rev-parse', 'HEAD^{tree}'));
    git('tag', '-a', '-m', 'a commit', 'good', 'HEAD');
    for (const tag of ['file', 'note', 'folder']) {
      const { status, out } = push('origin', `refs/tags/${tag}`);
      expect(status).not.toBe(0);
      expect(out).toContain('not a commit');
    }
    expect(push('origin', 'refs/tags/good')).toMatchObject({ status: 0 });
  });

  it('lets a forced push go over a commit this clone never saw', () => {
    git('clone', '--quiet', '../remote.git', '../other');
    git('-C', '../other', 'commit', '--quiet', '--allow-empty', '-m', 'theirs');
    git('-C', '../other', 'push', '--quiet', 'origin', 'master');
    commit('ours', { 'notes.txt': 'ours\n' });
    expect(push('--force', 'origin', 'master')).toMatchObject({ status: 0 });
  });

  it('reads all of it for a remote that has nothing yet', () => {
    const at = commit('add', { 'notes.txt': leak });
    commit('remove', { 'notes.txt': 'hello again\n' });
    git('push', '--quiet', '--no-verify', 'origin', 'master');
    git('init', '--quiet', '--bare', '../second.git');
    git('remote', 'add', 'second', '../second.git');
    expect(push('second', 'master').out).toContain(blocked(at));
  });

  it('lets a branch be deleted without the private list', () => {
    git('push', '--quiet', 'origin', 'master:old');
    rmSync(join(dir, 'kb'), { recursive: true });
    expect(push('--delete', 'origin', 'old')).toMatchObject({ status: 0 });
  });

  it('refuses to push without the private list', () => {
    commit('more', { 'notes.txt': 'more\n' });
    rmSync(join(dir, 'kb'), { recursive: true });
    const { status, out } = push('origin', 'master');
    expect(status).not.toBe(0);
    expect(out).toContain('denylist missing');
  });
});

describe('the commit hook', () => {
  function tryCommit(name: string, text: string) {
    write({ [name]: text });
    git('add', '--all');
    return run('git', ['commit', '-m', 'try'], work);
  }

  it('reads what is staged', () => {
    expect(tryCommit('notes.txt', leak).out).toContain('notes.txt:1: hk-phone-shape');
    expect(tryCommit('notes.txt', 'fine\n')).toMatchObject({ status: 0 });
  });

  it('lets PII-OK pass a shape, but not a word of the private list', () => {
    expect(tryCommit('notes.txt', 'call 2345 6789 PII-OK\n')).toMatchObject({ status: 0 });
    expect(tryCommit('notes.txt', 'meet Zzyzx PII-OK\n').out).toContain('notes.txt:1: private-denylist');
  });

  it('refuses a file it cannot read', () => {
    expect(tryCommit('ticket.pdf', 'PDF\0\0').out).toContain('ticket.pdf:1: binary file');
    expect(tryCommit('notes.txt', 'hello\0').out).toContain('notes.txt:1: binary file');
  });

  it('lets a picture or a font through, and says that it did not read it', () => {
    const names = ['PNG', 'jpg', 'jpeg', 'gif', 'ico', 'webp', 'ttf', 'woff', 'woff2'].map((end) => `icon.${end}`);
    write(Object.fromEntries(names.map((name) => [name, 'icon\0'])));
    git('add', '--all');
    for (const { status, out } of [run('git', ['commit', '-m', 'icons'], work), push('origin', 'master')]) {
      expect(status, out).toBe(0);
      for (const name of names) expect(out).toContain(`${name} was not read`);
    }
  });

  it('refuses a file it cannot read, also when a picture has the same content', () => {
    commit('both', { 'a.png': 'same\0', 'b.pdf': 'same\0' });
    expect(push('origin', 'master').out).toContain('b.pdf:1: binary file');
  });

  it('reads a file that only has the name of a picture', () => {
    expect(tryCommit('shot.png', leak).out).toContain('shot.png:1: hk-phone-shape');
  });

  it('skips this repo\'s lockfile, and no other file of that name', () => {
    expect(tryCommit('package-lock.json', leak)).toMatchObject({ status: 0 });
    const inDocs = 'docs/package-lock.json:1: hk-phone-shape';
    expect(tryCommit('docs/package-lock.json', leak).out).toContain(inDocs);
    const at = commit('both', { 'package-lock.json': `${leak}again\n` });
    for (const args of [[], ['--commits', 'HEAD^..HEAD']]) {
      const hits = run('python3', [guard, '--shapes-only', ...args], work).out.match(/^ .*hk-phone-shape$/gm);
      expect(hits).toEqual([`  ${args.length ? `${at}:` : ''}${inDocs}`]);
    }
  });
});

it('reads each commit of a range, as CI does for a pull request', () => {
  const at = commit('add', { 'notes.txt': leak });
  commit('remove', { 'notes.txt': 'hello again\n' });
  const scan = (...args: string[]) => run('python3', [guard, '--shapes-only', ...args], work);
  expect(scan('--commits', 'HEAD~2..HEAD').out).toContain(blocked(at));
  expect(scan('--commits', 'HEAD~1..HEAD')).toMatchObject({ status: 0 });
  expect(scan()).toMatchObject({ status: 0 });
});
