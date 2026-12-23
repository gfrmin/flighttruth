# Git hooks — structural PII guard

This is a **public** repo for a program that watches real trips: the tree must never
carry personal data. These version-controlled hooks block committing or pushing
content shaped like real personal data. Activate them once per clone:

    git config core.hooksPath .githooks

(Git ≥2.9. Scripts need the executable bit; if a clone dropped it, run
`chmod +x .githooks/pre-commit .githooks/pre-push`.)

`pii_check.py` enforces an **allowlist of safe shapes** — only `@example.*` emails
(plus `pii-allow.txt`), no checksum-valid Israeli IDs, no passport/mobile shapes,
no tailnet addresses, no filesystem paths outside `pii-path-allow.txt`, and real
machine paths (derived live from `$HOME`) rejected outright. It supplements this with
a **private denylist** of shapeless things (names, employers, private domains) read
from `$LIFE_AGENT_KB/pii-patterns.txt`, which is never stored in any repo. Because the
shapes are an allowlist, this catches *novel* PII by construction rather than only
known values. Output reports `path:line: kind` and never echoes the matched value.

```
python3 .githooks/pii_check.py                  # scan the whole tracked tree
python3 .githooks/pii_check.py --shapes-only    # no private list needed
```

Without that private file the hooks **fail closed** (exit 2, refuse to scan blind) —
by design. They look for it in `$LIFE_AGENT_KB`, or in `~/.life-agent/kb` when that is
unset. Use `--shapes-only` for a scan without it.

Exempt a reviewed false positive with an inline `PII-OK` marker on that line. Use
it sparingly: it exempts the *whole line from every rule*, including the denylist,
so prefer a `pii-path-allow.txt` entry when the issue is only a path shape.

## What CI checks

CI (`.github/workflows/ci.yml`) runs `--shapes-only` over the tracked tree on every
pull request and every push to `master`, so the shapes are checked even when somebody
never turned the hooks on. It does not replace them:

- it has no private denylist, so a name or a private domain passes;
- it runs after the push, when the content is already public;
- it reads the tree as it is at the end, not each commit on the way there.

The push hook reads each pushed commit only when the branch is already on the remote,
and even then not what a merge commit alone changes. For a new branch or a forced push
it too reads only the files at the end. A value that was added and later removed there
is caught by the commit hook or not at all.

## Provenance

`pii_check.py` here is this repo's own source: change it in this repo. It began as
a copy of the guard in [life-agent](https://github.com/gfrmin/life-agent), but the
two have since gone separate ways (each has rules the other lacks), so do not copy
that file over this one. The two `.txt` allowlists are this repo's too. The private
denylist is shared across repos via `$LIFE_AGENT_KB`, so one list protects all of
them.

## What's tuned for this repo

Most path-shaped strings in the tree are **HTTP routes**, not filesystem paths: this
server's own (`/api/trips/1`, `/api/flight`) and those of the flight sites it reads
(`/data/flights/lx1`, `/flight-tracker/...`), which also fill the captured fixtures.
They trip the path heuristic purely by having two segments, so the route namespaces
are allowlisted in `pii-path-allow.txt`, with the real machine-path rule still active.
