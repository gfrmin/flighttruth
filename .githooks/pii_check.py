#!/usr/bin/env python3
"""Structural PII guard for this *public* repository.

The repo enforces an **allowlist of safe shapes**: tracked text may only contain
data shaped like obviously-synthetic test data. Anything shaped like real
personal data is rejected:

  * an email whose domain is not in the allowlist (`@example.{com,org,net}` plus
    `.githooks/pii-allow.txt`);
  * a 9-digit run that *passes* the Israeli-ID checksum (synthetic test IDs are
    chosen to fail it, e.g. ``123456789``, so they pass the guard untouched);
  * a passport shape (two letters then seven digits; one letter after the word
    passport), a Hong Kong identity number, an Israeli mobile or a Hong Kong phone;
  * a name after a title (Mr, Mrs, Ms, Miss, Dr, Prof);
  * an account number after the word account, a ``PREFIX/YEAR/SERIAL`` document
    reference, a number given to a user, owner or chat id;
  * an email with its ``@`` written as a word in brackets;
  * a tailnet address (the CGNAT range 100.64/10) or host name -- fleet topology
    rather than personal data, but public-repo hygiene all the same, and a shape
    rather than a list so it catches addresses not yet allocated;
  * a filesystem path under a non-placeholder root (tracked text must use
    ``/data``, ``/tmp``, ``~/.config`` … — see ``.githooks/pii-path-allow.txt``);
    real machine prefixes (``$HOME`` / the ``$LIFE_AGENT_KB`` mount) are derived
    from the environment and rejected outright. A *bare* personal folder name with
    no path (e.g. a project dir on its own) has no shape and stays the denylist's job.

A small **private denylist** (names / employers / domains — things with no
detectable shape) supplements the shapes. It is loaded from
``$LIFE_AGENT_KB/pii-patterns.txt`` and is *never* stored in this repo.

This catches *novel* PII by construction, unlike a denylist of known values.

A file it cannot read as text is a finding too. Only a picture or a font goes through,
with a line that says it was not read: somebody has to look at it.

Output never echoes a matched value (it could end up in a log); it reports
``path:line: <kind>`` only, with ``commit:`` in front when it read commits (``git show
commit:path`` prints that file). A line containing the marker ``PII-OK`` is exempt from
the shapes, not from the denylist — use sparingly, for reviewed false positives.

The hooks are the only full gate, so they run at both commit and push. Pre-push reads
every file that each pushed commit adds or changes, for each commit that no branch of
the remote has; for a merge commit, the files that differ from all its parents (the
rest came with a parent). So a value that was added and later removed is caught. The
remote is asked what it has (``git ls-remote``); without an answer the push is refused.
CI runs the shape checks too (``--shapes-only``: the tracked tree,
and each commit of a pull request), but without the private denylist, and only once the
content is already pushed. File names and commit messages are read by nothing.

Modes
-----
  (default)      shapes + email allowlist + private denylist.  Fail-closed:
                 if the denylist file is missing, refuse to scan (exit 2).
  --shapes-only  shapes + email allowlist only; no private file needed. What CI
                 runs, and for a scan by hand where there is no denylist.

Inputs (pick one)
-----------------
  --staged           scan the staged blobs                          (pre-commit)
  --prepush NAME URL read ref updates on stdin, scan what each
                     commit new to the remote at URL brings         (pre-push)
  --commits RANGE    scan what each commit of RANGE (A..B) brings   (CI, manual)
  PATH...            scan explicit paths from the working tree      (manual)
  (none)             scan every tracked file in the working tree    (CI, manual)

Exit: 0 clean · 1 PII found · 2 could not check (denylist missing in default mode, or
no answer from the remote).
"""

from __future__ import annotations

import os
import re
import subprocess
import sys
from dataclasses import dataclass

MARKER = "PII-OK"
DEFAULT_ALLOWED_DOMAINS = frozenset({"example.com", "example.org", "example.net"})

# Require an alphabetic TLD (≥2 letters): real email domains never end in a
# numeric label, so this skips `package@1.2.3` version strings without missing
# any real address.
_EMAIL_RE = re.compile(r"\b[A-Za-z0-9._%+-]+@((?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,})\b")
# 9-digit / mobile runs must be a standalone token, not part of a longer
# alphanumeric blob (e.g. a sha256 hash in a lockfile) — hence the alnum-aware
# look-around rather than a digit-only one.
_NINE_DIGITS_RE = re.compile(r"(?<![A-Za-z0-9])\d{9}(?![A-Za-z0-9])")
_PASSPORT_RE = re.compile(r"\b[A-Z]{2}\d{7}\b")
# After the word passport one letter is enough. Without the word it is not: [A-Z]\d{7}
# is a common piece of an id. _LABEL_GAP is what stands between such a word and its value.
_LABEL_GAP = r"(?:\s*(?:no|num|number|nr|ref|#)\.?)?[^A-Za-z0-9]{0,6}"
_PASSPORT_ONE_LETTER_RE = re.compile(rf"passport{_LABEL_GAP}\b[A-Z]\d{{7}}\b", re.I)
# 05x-1234567, 05x-123-4567, and the same number after +972.
_IL_MOBILE_RE = re.compile(
    r"(?:(?<![A-Za-z0-9])05|\+972[-\s]?5)\d[-\s]?\d{3}[-\s]?\d{4}(?![A-Za-z0-9])"
)
# Hong Kong phones: eight digits that start with 2, 3, 5, 6 or 9, mostly written as two
# groups of four. This repo is full of clock times and flight numbers of four digits, so
# without a +852 or a word like "tel" the rule lets through: two times (2130 2245; that
# also covers years, 2025-2026), a flight and a time (UA 5234 1530), a number in a longer
# row or id, a CVE number, and a range with a unit (3000-5000 ft) or right after a word
# that says what it is (HKD 3000-5000).
_TIME = r"(?:[01]\d|2[0-3])[0-5]\d"
_TWO_TIMES = rf"{_TIME}[-\s]{_TIME}\b"
_YYYYMMDD = r"20\d\d(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\b"


def _right_after(*words: str) -> str:
    return "(?:" + "|".join(rf"(?<=\b{word}\s)" for word in words) + ")"


_FLIGHT_AND_TIME = (
    _right_after("[A-Z0-9]{2}", "[A-Z]{3}", "(?i:flight)") + rf"\d{{4}}\s{_TIME}\b"
)
_NAMED_RANGE = (
    _right_after("(?i:altitude)", "(?i:height)", "(?i:ports)", "HKD", "USD", "EUR", "GBP")
    + r"\d{4}-\d{4}\b"
)
_HK_GROUPS = r"[23569]\d{3}[-\s]?\d{4}(?![A-Za-z0-9])"
_HK_PHONE_RES = (
    re.compile(rf"\+852[-\s]?{_HK_GROUPS}"),
    re.compile(rf"(?<![A-Za-z0-9])852[-\s]?(?!{_TWO_TIMES}){_HK_GROUPS}"),
    re.compile(
        rf"(?:(?<![a-z])tel|phone|fax|mob|mobile|cell){_LABEL_GAP}"
        rf"(?<![A-Za-z0-9])(?!{_YYYYMMDD}){_HK_GROUPS}",
        re.I,
    ),
    re.compile(
        rf"(?<![A-Za-z0-9])(?<!\d[-\s.])(?<!CVE-)(?!{_TWO_TIMES})"
        rf"(?!{_FLIGHT_AND_TIME})(?!{_NAMED_RANGE})"
        r"[23569]\d{3}[-\s]\d{4}(?![A-Za-z0-9])(?![-\s.]\d)"
        r"(?!\s?(?:ft|feet|m|metres|km|mi|miles|nm|kt|kts|kg)\b)"
    ),
)
# Hong Kong identity number: one or two letters, six digits, a check character in brackets.
_HKID_RE = re.compile(r"\b[A-Z]{1,2}\d{6}\(\s*[0-9A]\s*\)")
# A title, then a word with a capital. Not an airport named after a doctor: those stand in
# data/ and in captured pages, where no marker fits. Nor "Don't Miss Your Flight". A bare
# name has no shape.
_TITLED_NAME_RE = re.compile(
    r"\b(?:Mr|Mrs|Ms|Miss(?!\s+(?:Your|Out|The|This|Any|It)\b)|Prof"
    r"|Dr(?!\.?(?:\s+[A-ZÀ-Þ][\w'’.-]*)+\s+(?:Airport|International)\b))"
    r"\.?\s+[A-ZÀ-Þ]"
)
# Three groups of digits after the word account. "a/c" is an aircraft here too, so two
# clock times at the end are let through.
_ACCOUNT_RE = re.compile(
    rf"(?:account|acct\.?|a/c){_LABEL_GAP}(?<![A-Za-z0-9])"
    rf"\d{{1,4}}[-\s](?!{_TWO_TIMES})\d{{2,6}}[-\s]\d{{4,8}}(?![A-Za-z0-9])",
    re.I,
)
# INV/2026/00042  PII-OK. A date (LHR/2026/12/23) has only two digits after the year.
_DOC_REF_RE = re.compile(r"\b[A-Z]{2,6}/(?:19|20)\d{2}/\d{3,8}\b")
# name [at] example [dot] com  PII-OK. Only with brackets: a bare "at" is an ordinary word.
# `if (at)` is code: `at` is a common name for a time here.
_HIDDEN_EMAIL_RE = re.compile(
    r"\b(?!(?:if|while)\b)[A-Za-z0-9._%+-]{1,64}\s*(?:\[\s*at\s*\]|\(\s*at\s*\))\s*"
    r"(?:[A-Za-z0-9-]+\s*(?:\[\s*dot\s*\]|\(\s*dot\s*\)|\.)\s*)+[A-Za-z]{2,}\b",
    re.I,
)
# chat_id = 1234567, "userId": "1234567"  PII-OK. Not accountId: in a captured page that is
# the site's own account with a tracking service.
_PERSON_ID_RE = re.compile(
    r"(?:user|owner|chat|telegram)_?id[\"']?\s*[:=]\s*[\"']?\d{7,}", re.I
)
# A tailnet address: the CGNAT range 100.64/10 (RFC 6598) that Tailscale hands
# out. This is *fleet* identity rather than personal data, but it belongs to the
# same gate for the same reason -- this repo is public, it is one app of a private
# fleet, and an address plus a hostname is a map of that fleet. The addresses are
# unroutable from the internet, so the exposure is topology, not reachability;
# that makes this a hygiene rule, not an incident, which is exactly why it needs
# to be mechanical. It went unnoticed through three commits precisely because
# every review of it was a human deciding it was "not really a secret".
#
# A SHAPE, not a list: the whole range is describable in public without any of
# our addresses being written down here, so this catches an address nobody has
# thought of yet -- the same property that makes the ID and email rules work.
# A tailnet host name in full (name.tail1a2b.ts.net  PII-OK) has a shape too; a bare one
# has none, so it stays the private denylist's job.
#
# 100.64-127.x.x. The look-around keeps it from firing inside a longer dotted
# run (a version string, a 4-octet mask in a larger token).
_TAILNET_IP_RE = re.compile(
    r"(?<![\w.])100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}(?![\w.])"
)
_TAILNET_HOST_RE = re.compile(r"\b[a-z0-9-]{1,63}\.tail[0-9a-f]{4,}\.ts\.net\b", re.I)
# A filesystem-path literal worth checking. Home-relative (tilde-rooted, >=1 path
# segment — inherently personal) OR absolute (slash-rooted, >=2 path segments). The
# 2-segment floor for absolute paths skips the noise of single-name HTTP routes,
# REPL commands and glob fragments (a leading-slash dotname) which reveal nothing
# personal. The look-behind drops URL schemes, plain relative, dot-relative, and
# placeholder-rooted docs like `<root>/sources/...` (the slash follows a `>`).
_PATH_RE = re.compile(
    r"(?<![:\w@~./>\-])"
    r"(?:~/[A-Za-z0-9._-]+(?:/[A-Za-z0-9._-]+)*"
    r"|/[A-Za-z0-9._-]+(?:/[A-Za-z0-9._-]+)+)"
)

# The shapes that need no more than a match: (what a finding says, the patterns).
_LINE_SHAPES = (
    ("passport-shape", (_PASSPORT_RE, _PASSPORT_ONE_LETTER_RE)),
    ("israeli-mobile-shape", (_IL_MOBILE_RE,)),
    ("hk-phone-shape", _HK_PHONE_RES),
    ("hkid-shape", (_HKID_RE,)),
    ("personal-name (title)", (_TITLED_NAME_RE,)),
    ("account-number-shape", (_ACCOUNT_RE,)),
    ("document-ref-shape", (_DOC_REF_RE,)),
    ("email (hidden separator)", (_HIDDEN_EMAIL_RE,)),
    ("person-id", (_PERSON_ID_RE,)),
    ("tailnet-address (CGNAT 100.64/10)", (_TAILNET_IP_RE,)),
    ("tailnet-host", (_TAILNET_HOST_RE,)),
)


def _path_allowed(p: str, allow: tuple[str, ...]) -> bool:
    return any(p == a or p.startswith(a.rstrip("/") + "/") for a in allow)


# The files the guard does not read, each by its full path: a name alone would let through
# any file of that name, anywhere. A lockfile is hashes, versions and URLs.
_SKIP_PATHS = frozenset({"package-lock.json"})

# A file with a NUL byte in it is let through unread when its name ends like this: a person
# sees what is in it. Not .pdf, .zip or a database: those hold text that looking can miss.
_PICTURE_SUFFIXES = (
    ".png", ".jpg", ".jpeg", ".gif", ".ico", ".webp", ".ttf", ".woff", ".woff2",
)


def il_id_valid(s: str) -> bool:
    """True if ``s`` is a 9-digit string whose Israeli-ID check digit is valid.

    Algorithm: weight digits by 1,2,1,2,…; replace any product ≥10 by the sum
    of its two digits (== product - 9); the grand total must be 0 (mod 10).
    Synthetic fixtures are deliberately chosen to *fail* this, so they pass the
    guard; real IDs pass the checksum and are therefore flagged.
    """
    if len(s) != 9 or not s.isdigit():
        return False
    total = 0
    for i, ch in enumerate(s):
        product = int(ch) * (1 if i % 2 == 0 else 2)
        total += product if product < 10 else product - 9
    return total % 10 == 0


@dataclass(frozen=True)
class Finding:
    """One offending location. ``kind`` names the rule; the value is never kept,
    so neither logs nor public CI output can re-leak it."""

    path: str
    lineno: int
    kind: str


def scan_text(
    path: str,
    text: str,
    *,
    denylist: list[re.Pattern[str]],
    allowed_domains: frozenset[str],
    path_allow: tuple[str, ...] = (),
    forbidden_prefixes: tuple[str, ...] = (),
) -> list[Finding]:
    """Return every PII shape / denylist hit in ``text``. Pure; no IO."""
    out: list[Finding] = []
    for lineno, line in enumerate(text.splitlines(), start=1):
        # Before the marker: that is for a made-up value with a real shape, and a made-up
        # value has no real name in it.
        if any(pat.search(line) for pat in denylist):
            out.append(Finding(path, lineno, "private-denylist"))
        if MARKER in line:
            continue
        for m in _EMAIL_RE.finditer(line):
            if m.group(1).lower() not in allowed_domains:
                out.append(Finding(path, lineno, "email (non-allowlisted domain)"))
        for m in _NINE_DIGITS_RE.finditer(line):
            if il_id_valid(m.group(0)):
                out.append(Finding(path, lineno, "israeli-id (checksum-valid)"))
        for kind, shapes in _LINE_SHAPES:
            if any(shape.search(line) for shape in shapes):
                out.append(Finding(path, lineno, kind))
        for m in _PATH_RE.finditer(line):
            p = m.group(0)
            if any(p == fp or p.startswith(fp.rstrip("/") + "/") for fp in forbidden_prefixes):
                out.append(Finding(path, lineno, "personal-path (machine prefix)"))
            elif not _path_allowed(p, path_allow):
                out.append(Finding(path, lineno, "personal-path (non-placeholder root)"))
    return out


# --- environment / config loading ----------------------------------------


def kb_root() -> str:
    """The knowledge-base root. Owner sets ``LIFE_AGENT_KB``; public default is
    ``~/.life-agent/kb`` (see README) — never a machine-specific path in tree."""
    return os.environ.get("LIFE_AGENT_KB") or os.path.expanduser("~/.life-agent/kb")


def load_denylist(kb: str) -> list[re.Pattern[str]] | None:
    """Compile ``$LIFE_AGENT_KB/pii-patterns.txt`` (one regex per line, blanks /
    ``#`` comments skipped). Returns ``None`` if the file is absent (fail-closed
    signal for the caller)."""
    path = os.path.join(kb, "pii-patterns.txt")
    if not os.path.isfile(path):
        return None
    pats: list[re.Pattern[str]] = []
    with open(path, encoding="utf-8") as fh:
        for raw in fh:
            line = raw.rstrip("\n")
            if line and not line.lstrip().startswith("#"):
                pats.append(re.compile(line, re.IGNORECASE))
    return pats


def load_allowed_domains(repo_root: str) -> frozenset[str]:
    """Default safe domains plus any in the committed ``.githooks/pii-allow.txt``
    (public-safe extras like ``github.com``). The file holds no PII."""
    extra: set[str] = set()
    path = os.path.join(repo_root, ".githooks", "pii-allow.txt")
    if os.path.isfile(path):
        with open(path, encoding="utf-8") as fh:
            for raw in fh:
                line = raw.strip().lower()
                if line and not line.startswith("#"):
                    extra.add(line)
    return DEFAULT_ALLOWED_DOMAINS | frozenset(extra)


def load_path_allow(repo_root: str) -> tuple[str, ...]:
    """Allowed placeholder / system path roots, from committed
    ``.githooks/pii-path-allow.txt`` (no PII — public-safe). A tracked filesystem
    path whose prefix is not one of these is flagged."""
    out: list[str] = []
    path = os.path.join(repo_root, ".githooks", "pii-path-allow.txt")
    if os.path.isfile(path):
        with open(path, encoding="utf-8") as fh:
            for raw in fh:
                line = raw.strip()
                if line and not line.startswith("#"):
                    out.append(line)
    return tuple(out)


_GENERIC_ROOTS = frozenset(
    {"/home", "/Users", "/mnt", "/media", "/var", "/usr", "/", "~"}  # PII-OK
)

# Standard XDG base dirs. When $LIFE_AGENT_KB lives under one of these, that base is
# generic (shared by many apps), NOT a private data mount — so the "data mount = KB
# parent" heuristic must not forbid it, else it blocks another app's XDG paths. (A
# genuinely private mount, by contrast, has a non-XDG parent that stays forbidden.)
_XDG_BASES = frozenset({"~/.local/share", "~/.local/state", "~/.config", "~/.cache"})  # PII-OK


def load_forbidden_prefixes() -> tuple[str, ...]:
    """Real machine paths to forbid outright, derived live from ``$HOME`` /
    ``$LIFE_AGENT_KB`` so no personal path is ever stored in this committed file.
    Empty if the environment is unset (Layer-1 allowlist still applies). Generic /
    too-short roots are dropped so the prefixes never over-match."""
    cands: set[str] = set()
    home = os.environ.get("HOME", "")
    kb = os.environ.get("LIFE_AGENT_KB", "")
    for base in filter(None, (home, kb)):
        cands.add(base)
        cands.add(os.path.realpath(base))
    for b in ({kb, os.path.realpath(kb)} if kb else set()):
        parent = os.path.dirname(b)  # the data mount = the KB's parent …
        tilde = ("~" + parent[len(home):]) if home and parent.startswith(home + "/") else parent
        if tilde not in _XDG_BASES:  # … unless that parent is a generic XDG base
            cands.add(parent)
    if home:
        for c in list(cands):
            if c.startswith(home + "/"):
                cands.add("~" + c[len(home):])  # tilde form of a home-rooted prefix
    return tuple(sorted(
        p
        for p in cands
        if p and len(p) >= 5 and p.rstrip("/") not in _GENERIC_ROOTS
    ))


# --- git plumbing: produce (path, content) pairs to scan ------------------


def _git(args: list[str], stdin: bytes | None = None) -> bytes:
    return subprocess.run(
        ["git", *args], input=stdin, capture_output=True, check=True
    ).stdout


def _names(raw: bytes) -> list[str]:
    """The fields of git's ``-z`` output."""
    return [os.fsdecode(name) for name in raw.split(b"\0") if name]


def gather_staged() -> list[tuple[str, bytes]]:
    names = _git(["diff", "--cached", "--name-only", "--diff-filter=ACMR",
                  "--ignore-submodules", "-z"])
    return [
        (name, _git(["show", f":{name}"]))  # the staged index blob
        for name in _names(names)
        if name not in _SKIP_PATHS
    ]


def _introduced_blobs(revs: list[str]) -> list[tuple[str, str]]:
    """``("commit:path", blob id)`` for every file that a commit of ``git rev-list REVS``
    adds or changes, oldest commit first. Per commit, not the net change, so a value that
    was added and later removed is still read. ``-c`` lists for a merge commit the files
    that differ from all its parents; ``--root`` lists the files of a first commit."""
    commits = _git(["rev-list", "--reverse", *revs, "--"])
    fields = iter(_names(_git(
        ["diff-tree", "--stdin", "--root", "-r", "-c", "--raw", "--no-renames",
         "--no-abbrev", "-z"],
        stdin=commits,
    )))
    blobs: list[tuple[str, str]] = []
    commit = ""
    for field in fields:
        if not field.startswith(":"):
            commit = field
            continue
        # One colon, one mode and one blob id for each parent, then those of the result.
        parents = len(field) - len(field.lstrip(":"))
        meta, path = field.lstrip(":").split(), next(fields)
        mode, blob = meta[parents], meta[2 * parents + 1]
        # 000000 is a deleted file, 160000 the commit id of a submodule.
        if mode not in ("000000", "160000") and path not in _SKIP_PATHS:
            blobs.append((f"{commit[:10]}:{path}", blob))
    return blobs


def _read_blobs(ids: list[str]) -> list[bytes]:
    """The content of each blob, all from one git process, so a long range stays quick."""
    raw = _git(["cat-file", "--batch"], stdin="".join(f"{i}\n" for i in ids).encode())
    out: list[bytes] = []
    pos = 0
    for _ in ids:  # "<id> blob <size>\n<content>\n"
        start = raw.index(b"\n", pos) + 1
        _id, _type, size = raw[pos:start].split()
        pos = start + int(size) + 1
        out.append(raw[start : pos - 1])
    return out


def gather_commits(revs: list[str]) -> list[tuple[str, bytes]]:
    blobs = _introduced_blobs(revs)
    contents = _read_blobs([blob for _, blob in blobs])
    return [(name, content) for (name, _), content in zip(blobs, contents, strict=True)]


def _rev_exists(sha: str) -> bool:
    return (
        subprocess.run(
            ["git", "cat-file", "-e", f"{sha}^{{commit}}"], capture_output=True
        ).returncode
        == 0
    )


def _branch_ends(url: str) -> list[str]:
    """The last commit of each branch that the remote at ``url`` has now."""
    asked = subprocess.run(["git", "ls-remote", "--heads", "--", url], stdout=subprocess.PIPE)
    if asked.returncode != 0:
        sys.stderr.write(
            "pii_check: the remote did not say which commits it has (git ls-remote "
            "failed), so this push is refused. Try again.\n"
        )
        raise SystemExit(2)
    return [line.split("\t")[0] for line in asked.stdout.decode().splitlines()]


def gather_prepush(stdin: str, url: str) -> list[tuple[str, bytes]]:
    """Read every commit being published that no branch of the remote has. The remote is
    asked, at the address being pushed to. What this clone last saw of it (``refs/remotes``)
    is not enough: that stays when a leak was taken off the remote, by deleting its branch or
    setting it back, and the next push would publish the leak again, unread."""
    # From the right: git gives the local ref as it was typed, which may have spaces.
    ids = [line.rsplit(" ", 3)[1] for line in stdin.splitlines()]
    pushed = [i for i in ids if i.strip("0")]  # zeros: a branch is being deleted
    if not pushed:
        return []
    if not all(map(_rev_exists, pushed)):  # git rev-list names nothing for these
        sys.stderr.write(
            "pii_check: this push has something that is not a commit (a tag on a file or a "
            "folder), and the guard reads only commits. It is refused.\n"
        )
        raise SystemExit(2)
    # An end that this clone never saw is left out, so more is read, not less.
    return gather_commits([*pushed, "--not", *filter(_rev_exists, _branch_ends(url))])


def gather_paths(paths: list[str]) -> list[tuple[str, bytes]]:
    out = []
    for path in paths:
        if path not in _SKIP_PATHS and os.path.isfile(path):
            with open(path, "rb") as fh:
                out.append((path, fh.read()))
    return out


def gather_tracked() -> list[tuple[str, bytes]]:
    return gather_paths(_names(_git(["ls-files", "-z"])))


# --- entry point ----------------------------------------------------------


def main(argv: list[str]) -> int:
    args = set(a for a in argv if a.startswith("--"))
    paths = [a for a in argv if not a.startswith("--")]
    shapes_only = "--shapes-only" in args

    repo_root = os.fsdecode(_git(["rev-parse", "--show-toplevel"])).strip()
    allowed_domains = load_allowed_domains(repo_root)
    path_allow = load_path_allow(repo_root)
    forbidden = load_forbidden_prefixes()

    if "--staged" in args:
        files = gather_staged()
    elif "--prepush" in args:
        files = gather_prepush(sys.stdin.read(), paths[-1] if paths else "")
    elif "--commits" in args:
        files = gather_commits(paths)
    elif paths:
        files = gather_paths(paths)
    else:
        files = gather_tracked()

    # Nothing to scan. A branch deletion sends a zero local sha and introduces no
    # blobs at all; so does a push whose range is already on the remote. Return
    # BEFORE the fail-closed denylist check below, which would otherwise refuse
    # the push -- `git push --delete` was blocked four times this way.
    #
    # This does not weaken the guarantee. Fail-closed exists so real content is
    # never scanned blind; an empty work set is not content, and there is nothing
    # to be blind about.
    if not files:
        return 0

    if shapes_only:
        denylist: list[re.Pattern[str]] = []
    else:
        loaded = load_denylist(kb_root())
        if loaded is None:
            sys.stderr.write(
                f"pii_check: denylist missing at {kb_root()}/pii-patterns.txt — "  # PII-OK
                "refusing to scan blind. Set LIFE_AGENT_KB, or pass --shapes-only.\n"
            )
            return 2
        denylist = loaded

    findings: list[Finding] = []
    for path, raw in files:
        if b"\x00" in raw and path.lower().endswith(_PICTURE_SUFFIXES):
            sys.stderr.write(f"pii_check: {path} was not read. Look at it yourself.\n")
            continue
        if b"\x00" in raw:
            findings.append(Finding(path, 1, "binary file (the guard cannot read it)"))
            continue
        findings.extend(
            scan_text(
                path,
                raw.decode("utf-8", errors="replace"),
                denylist=denylist,
                allowed_domains=allowed_domains,
                path_allow=path_allow,
                forbidden_prefixes=forbidden,
            )
        )

    if findings:
        sys.stderr.write("pii_check BLOCKED — possible PII (values withheld):\n")
        for f in findings:
            sys.stderr.write(f"  {f.path}:{f.lineno}: {f.kind}\n")
        sys.stderr.write(
            "Fix the data (use synthetic, checksum-invalid values), or mark the "
            "line with  # PII-OK  if it is a reviewed false positive (for a binary file "
            "see .githooks/README.md). Where a commit is named, rewrite that commit: a "
            "later one does not take it out.\n"
        )
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
