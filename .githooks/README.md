# Git hooks — structural PII guard

This is a **public** repo for a program that watches real trips: the tree must never
carry personal data. These version-controlled hooks block committing or pushing
content shaped like real personal data. Activate them once per clone:

    git config core.hooksPath .githooks

(Git ≥2.9. Scripts need the executable bit; if a clone dropped it, run
`chmod +x .githooks/pre-commit .githooks/pre-push`.)

`pii_check.py` blocks **shapes**: an email outside `@example.*` and `pii-allow.txt`, a
phone, identity, passport or account number, a name after a title, a tailnet address, a
filesystem path outside `pii-path-allow.txt`, a file it cannot read as text (the whole
list is at the top of the script). So it catches data nobody listed. It supplements this
with a **private denylist** of things with no shape (names, employers, private domains)
read from `$LIFE_AGENT_KB/pii-patterns.txt`, which is never stored in any repo. Output
reports `path:line: kind` and never echoes the matched value.

```
python3 .githooks/pii_check.py                             # scan the whole tracked tree
python3 .githooks/pii_check.py --commits master..HEAD      # each commit of a range
python3 .githooks/pii_check.py --shapes-only               # no private list needed
```

Without the private list the hooks **fail closed** (exit 2, refuse to scan blind) —
by design. They look for it in `$LIFE_AGENT_KB`, or in `~/.life-agent/kb` when that is
unset.

The commit hook reads the staged files. The push hook reads every commit, merges too,
that no branch of the remote has. It asks the remote first, less than a second on GitHub;
when the remote does not answer, the push is refused. A hit in a commit
(`commit:path:line`) stays until that commit is rewritten, also when a later one fixed it.

Exempt a reviewed false positive with an inline `PII-OK` marker on that line. Use
it sparingly: it exempts the *whole line from every shape* (never from the denylist),
so prefer a `pii-path-allow.txt` entry when the issue is only a path shape.

**A picture or a font** (`.png`, `.jpg`, `.ico`, `.woff2`; `_PICTURE_SUFFIXES` has them all)
goes through, but the guard cannot read it and prints a line that says so. Look at it
before you commit it: no real trip, no name, no place in the photo's own details (EXIF). Any
other file with a NUL byte in it is refused, a PDF too. If one must go in, read it, then
add its full path to `_SKIP_PATHS` in the script.

**Known false alarms.** Reword the line, or mark it:
- a street that ends in "Dr", with a capital after it: that looks the same as a doctor's
  name. A comma helps ("N Harbor Dr, San Diego");
- a range of two numbers of four digits, when nothing says what they are. A unit after it
  helps, or one of these words right before it: altitude, height, ports, HKD, USD, EUR, GBP.

`tests/piiCheck.test.ts` (part of `npm test`) has for each shape a made-up line that must
be blocked, and the ordinary flight text that must not be. Add a line there first when you
change a rule.

## What CI checks

CI (`.github/workflows/ci.yml`) runs `--shapes-only` over the tracked tree on every
pull request and every push to `master`, and over each commit of a pull request, so the
shapes are checked even when somebody never turned the hooks on. It does not replace them:

- it has no private denylist, so a name or a private domain passes;
- it runs after the push, when the content is already public.

Nothing reads file names or commit messages.

## Provenance

`pii_check.py` here is this repo's own source: change it in this repo. It began as
a copy of the guard in [life-agent](https://github.com/gfrmin/life-agent), but is no
longer the same, so do not copy that file over this one. The two `.txt` allowlists are
this repo's too. The private denylist is shared across repos via `$LIFE_AGENT_KB`, so one
list protects all of them.

## What's tuned for this repo

Most path-shaped strings in the tree are **HTTP routes**, not filesystem paths: this
server's own (`/api/trips/1`, `/api/flight`) and those of the flight sites it reads
(`/data/flights/lx1`, `/flight-tracker/...`), which also fill the captured fixtures.
They trip the path heuristic purely by having two segments, so the route namespaces
are allowlisted in `pii-path-allow.txt`, with the real machine-path rule still active.
