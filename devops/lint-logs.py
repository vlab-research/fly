#!/usr/bin/env python3
"""Fail when Fly source code writes whole objects or payloads into logs.

Usage: python3 -I devops/lint-logs.py [--root DIR] [--allow FILE]

The rules and the reasoning are documented in documentation/logging.md. Every
hit prints `path:line: [rule] message`; the exit status is 1 when any hit is
not covered by an entry in the allow-list (devops/lint-logs.allow).

Stdlib only, line based. It joins a log call's continuation lines into one
statement so a multi-line call is judged as a whole, and it masks string
literals before looking for identifiers so the word "event" inside a message
does not count. It is a tripwire for the common ways a payload reaches a log,
not a parser: the wrappers (logging module, pino redact, hermes formatter) are
what guarantee a clean line.
"""
import argparse
import fnmatch
import os
import re
import sys

SKIP_DIRS = {
    ".git", "node_modules", "vendor", "target", "dist", "build", ".venv",
    "__pycache__", "planning", "documentation", "docs",
    # Browser code: console output goes to the user's devtools, not to Loki.
    "dashboard-client", "moviehouse",
}

TEST_PATH = re.compile(
    r"(_test\.go$|test_helpers\.go$|\.test\.[jt]sx?$|\.spec\.[jt]sx?$|"
    r"(^|/)(tests?|__tests__|testdata|mocks?|testrunner)/|(^|/)conftest\.py$|"
    r"(^|/)test_[^/]*\.py$)"
)

JS_EXT = (".js", ".mjs", ".cjs", ".ts")

# A bare reference to a payload object, with no property access after it.
# `report.user` is a field read and fine; `report` itself would dump everything.
BARE_PAYLOAD = re.compile(
    r"(?<![\w.$])(?:state|report|event|newState|body|md|qa)\b(?!\s*(?:[.\[]|&&|\|\||\?|[=!]==?|:))|"
    r"\breq\.body\b(?!\s*[.\[])")
# Never-log fields, flagged even as a property of something else.
NEVER_LOG_PROP = re.compile(r"\bstate_json\b|\bnewState\b|\.(?:md|qa)\b(?!\s*\()")
# Calls that print their argument whole; any other function decides for itself
# what it returns (`summarize(event, state)` is the intended pattern).
TRANSPARENT_CALLS = ("JSON.stringify", "util.inspect", "inspect", "String")

# A log call is recognised by its opener. The statement runs to the matching
# close paren (at most MAX_JOIN lines).
OPENERS = {
    "js": re.compile(
        r"\bconsole\.(?:log|error|warn|info|debug)\(|"
        r"\b(?:logger|log)\.(?:trace|debug|info|warn|error|fatal)\("),
    "go": re.compile(
        r"\blog\.(?:Print\w*|Fatal\w*|Panic\w*)\(|\bslog\.\w+\(|"
        r"\b(?:logger|Logger)\.\w+\(|\.(?:Info|Warn|Error|Debug)(?:Context)?\(|"
        r"\bfmt\.(?:Print\w*|Errorf|Fprint\w*)\("),
    "rs": re.compile(r"\b(?:tracing::)?(?:trace|debug|info|warn|error)!\("),
    "py": re.compile(r"\b(?:log|logger|logging)\.(?:debug|info|warning|warn|error|exception|critical)\(|\bprint\("),
}
MAX_JOIN = 10


def lang_of(rel):
    if rel.endswith(JS_EXT):
        return "js"
    if rel.endswith(".go"):
        return "go"
    if rel.endswith(".rs"):
        return "rs"
    if rel.endswith(".py"):
        return "py"
    return None


def mask_strings(s, lang):
    """Blank string-literal contents, keeping `${...}` interpolations in JS
    template literals and `{...}` in Python f-strings, which hold identifiers."""
    out, i, n = [], 0, len(s)
    while i < n:
        c = s[i]
        if c in "\"'`" and not (lang == "rs" and c == "'"):
            quote, j = c, i + 1
            out.append(c)
            while j < n and s[j] != quote:
                if s[j] == "\\":
                    out.append(" ")
                    j += 1
                elif quote == "`" and s[j:j + 2] == "${":
                    k = s.find("}", j)
                    k = n - 1 if k < 0 else k
                    out.append(s[j:k + 1])
                    j = k
                elif lang == "py" and quote != "`" and s[j] == "{" and s[j - 1] != "{":
                    k = s.find("}", j)
                    k = n - 1 if k < 0 else k
                    out.append(s[j:k + 1])
                    j = k
                else:
                    out.append(" ")
                j += 1
            out.append(quote)
            i = j + 1
        else:
            out.append(c)
            i += 1
    return "".join(out)


def strip_comment(s, lang):
    marker = "#" if lang == "py" else "//"
    i = s.find(marker)
    return s if i < 0 else s[:i]


def statements(lines, lang):
    """Yield (first_line_no, raw_text) for each log call, joined across lines."""
    opener = OPENERS[lang]
    for idx, line in enumerate(lines):
        code = strip_comment(mask_strings(line, lang), lang)
        m = opener.search(code)
        if not m:
            continue
        chunk, depth, j = [], 0, idx
        while j < len(lines) and j - idx < MAX_JOIN:
            raw = lines[j]
            masked = strip_comment(mask_strings(raw, lang), lang)
            start = m.start() if j == idx else 0
            chunk.append(raw[start:] if j == idx else raw)
            depth += masked[start:].count("(") - masked[start:].count(")")
            j += 1
            if depth <= 0:
                break
        yield idx + 1, "\n".join(chunk)


def masked_statement(text, lang):
    return strip_comment_lines(mask_strings(text, lang), lang)


def strip_comment_lines(text, lang):
    return "\n".join(strip_comment(l, lang) for l in text.split("\n"))


def rule(rid, msg, langs, paths, check):
    return {"id": rid, "msg": msg, "langs": langs, "paths": paths, "check": check}


def re_any(pattern):
    rx = re.compile(pattern)
    return lambda line, stmt, mstmt: bool(rx.search(line))


def re_stmt(pattern, masked=True):
    rx = re.compile(pattern)
    return lambda line, stmt, mstmt: bool(rx.search(mstmt if masked else stmt))


def in_any(patterns):
    return lambda rel: any(fnmatch.fnmatch(rel, p) for p in patterns)


def innermost_is_plain(args, pos):
    """True when `pos` sits directly in the log call's own parens or in an
    object/array literal, or inside a call that prints its argument whole."""
    stack = []
    for i, c in enumerate(args[:pos]):
        if c in "([{":
            before = args[:i].rstrip()
            name = re.search(r"[\w.$]+$", before)
            stack.append((c, name.group(0) if name else ""))
        elif c in ")]}" and stack:
            stack.pop()
    if len(stack) <= 1:
        return True
    opener, name = stack[-1]
    return opener != "(" or name == "" or name in TRANSPARENT_CALLS


def payload_in_stmt():
    def check(line, stmt, mstmt):
        # Keep the opening paren of the log call itself as part of the text so
        # that arguments directly inside it count as "plain".
        args = mstmt[mstmt.find("("):]
        if NEVER_LOG_PROP.search(args):
            return True
        return any(innermost_is_plain(args, m.start()) for m in BARE_PAYLOAD.finditer(args))
    return check


def rust_debug_payload(line, stmt, mstmt):
    if "{:#?}" in stmt:
        return True
    # `?value_type` is a bounded tag, not a payload: names ending in _type,
    # _kind, _len, _count and _size are exempt.
    name = r"(?!\w*_(?:type|kind|len|count|size)\b)\w*(?:body|payload|value|json|webhook)\w*"
    ident = re.compile(r"(?<![\w])[%?]\s*" + name + r"|\{\s*" + name + r"\s*:#?\?\}")
    if ident.search(stmt):
        return True
    if "{:?}" in stmt:
        args = mstmt[mstmt.find("(") + 1:]
        return bool(re.search(r"\b\w*(?:body|payload|value|json|webhook|event|msg|message|req|data)\w*\b", args))
    return False


def py_row_in_log(line, stmt, mstmt):
    if re.search(r"%r|!r\b", stmt):
        return True
    return bool(re.search(r"\{\s*(?:row|rows|record|records|payload|body|event|msg|message|messages|data)\b[^}]*\}", mstmt))


RULES = [
    rule("js-inspect", "util.inspect dumps a whole object into a log line",
         {"js"}, lambda rel: True, re_any(r"\butil\.inspect\(|\binspect\(\s*(?:state|report|event|newState|body)\b")),
    rule("js-console-in-replybot", "console.* in replybot/lib: use lib/log.js (pino with redaction)",
         {"js"}, in_any(["replybot/lib/*"]), re_any(r"\bconsole\.\w+\(")),
    rule("js-log-payload", "log call whose argument is a state/report/event/body/md/qa object",
         {"js"}, lambda rel: True, payload_in_stmt()),
    rule("go-http-dump", "httputil.Dump* writes headers and bodies, including secrets",
         {"go"}, lambda rel: True, re_any(r"\bhttputil\.Dump(?:Request|RequestOut|Response)\(")),
    rule("go-kafka-value", "a Kafka message value in a log or error string",
         {"go"}, lambda rel: True, re_stmt(r"string\(\s*[\w.]*\.Value\s*\)|%[sqv]\W[^)]*,\s*[\w.]*\.Value\b", masked=False)),
    rule("go-verbose-verb", "%+v / %#v dumps every field of a struct into a log or error",
         {"go"}, lambda rel: True, re_stmt(r"%[#+]v", masked=False)),
    rule("go-fmt-print", "fmt.Print* in a service that has adopted the logging module: use slog",
         {"go"}, in_any(["dinersclub/*", "message-worker/*"]), re_any(r"\bfmt\.Print(?:f|ln)?\(")),
    rule("rs-print", "println!/eprintln! in hermes: use tracing",
         {"rs"}, in_any(["hermes/src/*"]), re_any(r"\b(?:println|eprintln|print|eprint|dbg)!\(")),
    rule("rs-debug-payload", "{:?} of a body/payload/value in a tracing macro",
         {"rs"}, in_any(["hermes/*"]), rust_debug_payload),
    rule("py-print", "print() in exporter: use the logger",
         {"py"}, in_any(["exporter/*"]), re_any(r"(?<![\w.])print\(")),
    rule("py-log-row", "a row/message/payload (or a %r repr) in a log call",
         {"py"}, in_any(["exporter/*"]), py_row_in_log),
]

# Rules that fire only inside a recognised log call apply to its statement;
# the others are single-line greps.
LINE_RULES = {"js-inspect", "js-console-in-replybot", "go-http-dump", "go-fmt-print",
              "rs-print", "py-print"}


def load_allow(path):
    entries = []
    if not os.path.exists(path):
        return entries
    with open(path) as f:
        for n, raw in enumerate(f, 1):
            line = raw.strip()
            if not line or line.startswith("#"):
                continue
            parts = line.split(None, 2)
            if len(parts) < 3 or not parts[2].strip():
                sys.exit(f"{path}:{n}: allow-list entry needs `rule path-glob reason`; the reason is required")
            entries.append({"rule": parts[0], "glob": parts[1], "reason": parts[2], "used": False, "line": n})
    return entries


def allowed(entries, rid, rel):
    for e in entries:
        if e["rule"] in (rid, "*") and fnmatch.fnmatch(rel, e["glob"]):
            e["used"] = True
            return True
    return False


def walk(root):
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = sorted(d for d in dirnames if d not in SKIP_DIRS)
        for name in sorted(filenames):
            full = os.path.join(dirpath, name)
            rel = os.path.relpath(full, root).replace(os.sep, "/")
            if lang_of(rel) and not TEST_PATH.search(rel):
                yield rel, full


def lint(root, allow):
    hits = []
    for rel, full in walk(root):
        lang = lang_of(rel)
        try:
            with open(full, encoding="utf-8", errors="replace") as f:
                lines = f.read().split("\n")
        except OSError:
            continue
        rules = [r for r in RULES if lang in r["langs"] and r["paths"](rel)]
        if not rules:
            continue
        for rid_rule in rules:
            if rid_rule["id"] in LINE_RULES:
                for i, line in enumerate(lines, 1):
                    code = strip_comment(mask_strings(line, lang), lang)
                    if rid_rule["check"](code, code, code):
                        hits.append((rel, i, rid_rule))
            else:
                for first, text in statements(lines, lang):
                    m = masked_statement(text, lang)
                    if rid_rule["check"](text, text, m):
                        hits.append((rel, first, rid_rule))
    seen, out = set(), []
    for rel, i, r in hits:
        if (rel, i, r["id"]) in seen:
            continue
        seen.add((rel, i, r["id"]))
        if not allowed(allow, r["id"], rel):
            out.append((rel, i, r))
    return out


def main(argv):
    here = os.path.dirname(os.path.abspath(__file__))
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--root", default=os.path.dirname(here))
    ap.add_argument("--allow", default=os.path.join(here, "lint-logs.allow"))
    args = ap.parse_args(argv)

    allow = load_allow(args.allow)
    hits = lint(args.root, allow)
    for rel, i, r in hits:
        print(f"{rel}:{i}: [{r['id']}] {r['msg']}")
    for e in allow:
        if not e["used"]:
            print(f"warning: allow-list entry never matched, remove it: {e['rule']} {e['glob']}", file=sys.stderr)
    if hits:
        print(f"\nlint-logs: {len(hits)} hit(s). Fix the call site to log ids, kinds and counts "
              f"(documentation/logging.md), or add an allow-list entry with a reason.", file=sys.stderr)
        return 1
    print("lint-logs: clean")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
