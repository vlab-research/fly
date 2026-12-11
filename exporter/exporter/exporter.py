import csv
import itertools
import json
import os
import tempfile
from typing import NamedTuple

import polars as pl
from isal import igzip
from pydantic import BaseModel
from vlab_prepro import PreprocessingError, Preprocessor

from . import storage
from .db import execute, query, snapshot_timestamp, stream
from .keys import chat_log_key, full_messages_key, responses_key
from .log import log


# ISA-L (Intel's gzip implementation) at its default level writes standard gzip
# several times faster than zlib at level 6, and no larger: compression was most
# of a large export's CPU time. ISA-L's levels run 0-3.
EXPORT_GZIP_LEVEL = 2

# Users per batch for responses and chat_log exports. Peak memory grows with
# this, not with the survey; see "Memory" in exporter/README.md.
EXPORT_USER_BATCH_SIZE = int(os.getenv("EXPORT_USER_BATCH_SIZE", "500"))


def batched(items, size):
    return [items[i : i + size] for i in range(0, len(items), size)]


# --- Full Messages Export: event classification and streaming ---

EVENT_GROUPS = {
    "conversation": ["echo", "text", "quick_reply", "postback"],
    "referrals": ["referral", "optin"],
    "bails": ["bailout"],
    "payments": ["payment", "repeat_payment"],
    "external_tracking": ["moviehouse", "linksniffer", "external_other"],
    "retries": ["redo", "follow_up"],
    "system": ["machine_report", "platform_response", "send_failed", "block_user", "unblock"],
    "other": ["watermark", "reaction", "media", "handover", "timeout"],
}


def expand_groups(groups):
    types = set()
    for g in groups:
        types.update(EVENT_GROUPS.get(g, []))
    return types


class Event(NamedTuple):
    type: str
    content: object = ""
    detail: str = ""


def _parse_messenger(msg):
    m = msg.get("message", {})
    if m.get("is_echo"):
        return Event("echo", m.get("text", ""))
    if m.get("quick_reply"):
        return Event("quick_reply", m.get("text", ""))
    if "text" in m:
        return Event("text", m.get("text", ""))
    attachments = m.get("attachments")
    if attachments:
        return Event("media", attachments[0].get("type", "attachment"))
    if msg.get("postback"):
        return Event("postback", msg["postback"].get("title", ""))
    if msg.get("referral"):
        return Event("referral", msg["referral"].get("ref", ""))
    if msg.get("read") or msg.get("delivery"):
        return Event("watermark")
    if msg.get("reaction"):
        return Event("reaction")
    if msg.get("optin"):
        return Event("optin")
    if msg.get("pass_thread_control"):
        return Event("handover")
    return Event("unknown_messenger")


EXTERNAL_PREFIXES = {
    "moviehouse:": "moviehouse",
    "linksniffer:": "linksniffer",
    "payment:": "payment",
}

# Synthetic event types exported under their own name, with the type as content.
SYNTHETIC_TYPES = (
    "bailout", "redo", "follow_up", "repeat_payment", "block_user",
    "unblock", "timeout",
)


def _parse_synthetic(msg):
    event = msg.get("event", {})
    etype = event.get("type", "")
    if etype == "external":
        subtype = event.get("value", {}).get("type", "")
        for prefix, name in EXTERNAL_PREFIXES.items():
            if subtype.startswith(prefix):
                return Event(name, detail=subtype)
        return Event("external_other", detail=subtype)
    if etype in SYNTHETIC_TYPES:
        return Event(etype, etype)
    if etype == "machine_report":
        return Event(etype, event.get("value", ""))
    if etype == "platform_response":
        value = event.get("value", {})
        if isinstance(value, dict):
            return Event(etype, value.get("error", value.get("message_id", "")))
        return Event(etype, str(value))
    return Event("unknown_synthetic")


WHATSAPP_MEDIA_TYPES = ("image", "video", "audio", "voice", "document", "sticker")


def _send_error(msg):
    errors = msg.get("errors") or [{}]
    error = errors[0]
    code, title = error.get("code"), error.get("title") or error.get("message") or ""
    return f"{code}: {title}" if code is not None else title


def _body(msg):
    return (msg.get("text") or {}).get("body") or ""


def _parse_whatsapp(msg):
    # Same order and readings as categorizeWhatsAppEvent in
    # replybot/lib/event-normalizer.js, so the export agrees with what the
    # state machine took each row to be.
    referral = msg.get("referral")
    if referral:
        # A Click-to-WhatsApp referral need not carry `ref`; the form token
        # then arrives as the ad's autofill text.
        return Event("referral", referral.get("ref") or _body(msg))
    status = msg.get("status")
    if status == "failed":
        return Event("send_failed", _send_error(msg))
    if status:
        return Event("watermark", status)
    mtype = msg.get("type")
    if mtype == "text":
        return Event("text", _body(msg))
    if mtype == "interactive":
        interactive = msg.get("interactive") or {}
        reply = interactive.get("button_reply") or interactive.get("list_reply") or {}
        return Event("quick_reply", reply.get("title") or "")
    if mtype == "button":
        return Event("quick_reply", (msg.get("button") or {}).get("text") or "")
    if mtype in WHATSAPP_MEDIA_TYPES:
        return Event("media", "audio" if mtype == "voice" else mtype)
    if mtype == "reaction":
        return Event("reaction", (msg.get("reaction") or {}).get("emoji") or "")
    return Event("unknown_whatsapp")


PARSERS = {
    "messenger": _parse_messenger,
    "synthetic": _parse_synthetic,
    "whatsapp": _parse_whatsapp,
}


def parse_event(msg):
    """The export type, content and detail of one `messages` row, decided together."""
    # message-worker's send echo is our own envelope, not the platform's, so
    # it is matched before dispatching on `source`, which names the platform.
    if msg.get("type") == "bot_echo":
        return Event("echo", msg.get("text", ""))
    parser = PARSERS.get(msg.get("source"))
    if parser is None:
        return Event("unknown")
    return parser(msg)


def get_direction(event_type):
    if event_type == "echo":
        return "bot"
    if event_type in ("text", "quick_reply", "postback", "referral", "optin", "media"):
        return "user"
    return "system"


def _to_str(val):
    if isinstance(val, (dict, list)):
        return json.dumps(val)
    if val is None:
        return ""
    return str(val)


FULL_MESSAGES_COLUMNS = [
    "userid", "timestamp", "source", "event_type",
    "direction", "content", "event_detail",
]

FULL_MESSAGES_COLUMNS_WITH_RAW = FULL_MESSAGES_COLUMNS + ["raw_json"]


def _iter_messages(raw_rows, allowed_types, include_raw_json, stats=None):
    if stats is None:
        stats = {"total": 0, "json_errors": 0, "filtered": 0, "yielded": 0}
    for row in raw_rows:
        stats["total"] += 1
        raw = row["content"]
        try:
            msg = json.loads(raw)
        except (json.JSONDecodeError, TypeError):
            stats["json_errors"] += 1
            continue

        event = parse_event(msg)
        if event.type not in allowed_types:
            stats["filtered"] += 1
            continue

        stats["yielded"] += 1
        out = {
            "userid": row["userid"],
            "timestamp": row["timestamp"],
            "source": msg.get("source", "unknown"),
            "event_type": event.type,
            "direction": get_direction(event.type),
            "content": _to_str(event.content),
            "event_detail": event.detail,
        }
        if include_raw_json:
            out["raw_json"] = raw
        yield out


# Metadata keys promoted to CSV columns on every responses export, whether or
# not the user asked for them. `ad_id` is the opaque ad identifier replybot
# stamps onto `state.md` at conversation start; vlab owns the
# (network, ad_id) -> stratum mapping and the join happens at analysis time, so
# this column is the researcher's only handle on it from a raw CSV.
ALWAYS_EXPORTED_METADATA = ["ad_id"]


class ExportOptions(BaseModel):
    pivot: bool = False
    keep_final_answer: bool = False
    drop_duplicated_users: bool = False
    add_duration: bool = False
    metadata: list[str] | None = None
    drop_users_without: str | None = None
    response_value: str | None = None


class InvalidOptionsError(BaseException):
    pass


# Errors that come from the export's options or data, so every attempt fails the
# same way: the worker marks the job Failed instead of retrying it.
NON_RETRYABLE_ERRORS = (PreprocessingError, InvalidOptionsError)


def validate_options(options: ExportOptions):
    if options.pivot and not options.response_value:
        raise InvalidOptionsError(
            f"To pivot to wide format we need a response_value. Options: {options}"
        )
    for key in metadata_keys(options):
        _json_path(key)


def metadata_keys(options: ExportOptions):
    # `ad_id` is always exported, never opt-in. It is the key a researcher joins
    # vlab's (network, ad_id) -> stratum mapping on, and this CSV is the whole
    # manual join path for people working in R or Stata. Leaving it to the
    # free-text "Metadata to add as columns" box would mean most exports simply
    # ship without the join key, which defeats the point. Requested keys follow
    # it, de-duplicated so asking for `ad_id` explicitly stays harmless.
    return list(dict.fromkeys(ALWAYS_EXPORTED_METADATA + (options.metadata or [])))


def _json_path(key):
    """A JSONPath selecting `key` of the top-level object."""
    # The path parser reads \" in a quoted name, but has no escape for a
    # backslash, so a key holding one can't be selected.
    if "\\" in key:
        raise InvalidOptionsError(f"Metadata keys cannot contain a backslash: {key!r}")
    return '$["' + key.replace('"', '\\"') + '"]'


def metadata_value(key):
    """
    The value of `key` in each row's metadata JSON, as text: a string as is,
    a number as Polars prints it (an int as written), true/false as
    True/False, an object or array as JSON, null or absent as null. Each row
    is rendered on its own, so a value comes out the same in every batch.
    """
    path = _json_path(key)
    md = pl.col("metadata").str
    value = md.json_path_match(path)
    # json_path_match unquotes strings, so a filter that only a real boolean
    # passes tells true from "true".
    return (
        pl.when((value == "true") & md.json_path_match(path + "[?(@ == true)]").is_not_null())
        .then(pl.lit("True"))
        .when((value == "false") & md.json_path_match(path + "[?(@ == false)]").is_not_null())
        .then(pl.lit("False"))
        .otherwise(value)
    )


def _add_form_data(p, form_data):
    add = p.add_form_data(form_data, prefix="form")

    def step(df):
        df = add(df)
        # A form metadata key of ints that some version lacks is written as
        # floats (1.0), as pandas typed it; Polars would keep it Int64.
        form = p.form_df
        ints_with_gaps = [
            c for c in form.columns
            if form.schema[c].is_integer() and form[c].null_count() > 0
        ]
        return df.with_columns(pl.col(ints_with_gaps).cast(pl.Float64))

    return step


def _add_metadata(p, keys, question_refs):
    """
    Adds a column per metadata key. A key is named `<key>_metadata` when a
    question shares its name; given the survey's question_refs, that is
    decided for the whole survey, so every batch names its columns alike.
    """

    def add(df):
        refs = set(df["question_ref"].unique()) if question_refs is None else question_refs
        names = [f"{k}_metadata" if k in refs else k for k in keys]
        p.keys.update(names)
        return df.with_columns(metadata_value(k).alias(n) for k, n in zip(keys, names))

    return add


def _pivot(p, answer_column, question_refs):
    def pivot(df):
        wide = p.pivot(answer_column, df)
        refs = set(df["question_ref"].unique()) if question_refs is None else question_refs
        missing = [pl.lit(None, pl.String).alias(r) for r in refs if r not in wide.columns]
        return wide.with_columns(missing).select(sorted(p.keys) + sorted(refs))

    return pivot


def format_data(
    responses: pl.DataFrame,
    form_data: pl.DataFrame,
    options: ExportOptions,
    question_refs=None,
):
    """
    Runs a responses export's preprocessing over `responses`.

    `question_refs` is every question_ref in the survey. A batch of its users
    passes it so that its columns and their order match every other batch's.
    Left out, it is taken from `responses`.

    Returns an empty frame as soon as a step leaves no rows; its columns are
    then incomplete, so callers skip it.
    """
    validate_options(options)
    p = Preprocessor()
    steps = [_add_form_data(p, form_data)]

    if options.keep_final_answer:
        steps.append(p.keep_final_answer)

    keys = metadata_keys(options)
    if keys and "metadata" in responses.columns:
        steps.append(_add_metadata(p, keys, question_refs))

    if options.drop_users_without:
        steps.append(p.drop_users_without(options.drop_users_without))

    if options.drop_duplicated_users:
        steps.append(p.drop_duplicated_users(["shortcode"]))

    if options.add_duration:
        steps.append(p.add_duration())

    if options.pivot:
        steps.append(_pivot(p, options.response_value, question_refs))

    df = responses
    for step in steps:
        if len(df) == 0:
            break
        df = step(df)
    return df


def _float_text(s):
    # Polars prints floats as Python's repr does, except below 1e-4, where
    # repr (and so pandas) switches to an exponent: 1e-05, not 0.00001.
    text = s.cast(pl.String)
    tiny = ((s.abs() < 1e-4) & (s != 0)).fill_null(False)
    if tiny.any():
        text = text.scatter(tiny.arg_true(), [repr(v) for v in s.filter(tiny)])
    return text.set(s.is_nan().fill_null(False), None)


def _datetime_text(col, time_zone):
    # As pandas writes a timezone-aware value: a fraction only when it is
    # non-zero, and then to the microsecond unless there are nanoseconds.
    offset = "%:z" if time_zone else ""
    ns = col.dt.nanosecond()
    return (
        pl.when(ns == 0).then(col.dt.strftime("%Y-%m-%d %H:%M:%S" + offset))
        .when(ns % 1000 == 0).then(col.dt.strftime("%Y-%m-%d %H:%M:%S%.6f" + offset))
        .otherwise(col.dt.strftime("%Y-%m-%d %H:%M:%S%.9f" + offset))
    )


def csv_frame(df):
    """
    df with its values as text the way pandas' to_csv writes them, so the
    files read the same as pandas-made exports of the same study: True/False,
    floats as repr, datetimes as str(Timestamp), and empty strings unquoted
    (write_csv would write "" for them).
    """
    columns = []
    for name, dtype in df.schema.items():
        col = pl.col(name)
        if dtype == pl.Boolean:
            columns.append(
                pl.when(col).then(pl.lit("True")).when(~col).then(pl.lit("False")).alias(name)
            )
        elif dtype == pl.String:
            columns.append(pl.when(col != "").then(col).alias(name))
        elif dtype.is_float():
            columns.append(_float_text(df[name]))
        elif isinstance(dtype, pl.Datetime):
            columns.append(_datetime_text(col, dtype.time_zone).alias(name))
        elif dtype.is_nested():
            json_text = pl.struct(col.alias("v")).struct.json_encode().str.slice(5).str.head(-1)
            columns.append(pl.when(col.is_not_null()).then(json_text).alias(name))
    return df.with_columns(columns)


def open_export_file(mode):
    """
    Opens a temp file that gzips whatever is written to it, so the CSV never
    exists uncompressed on disk. Close it before uploading: closing writes the
    gzip trailer. The caller removes it (its path is `.name`).
    """
    fd, path = tempfile.mkstemp(suffix=".csv.gz")
    os.close(fd)
    return igzip.open(path, mode, compresslevel=EXPORT_GZIP_LEVEL, newline="" if "t" in mode else None)


def append_csv(fh, df, header):
    """
    Appends df's rows to an open (binary) export CSV whose columns are
    `header`, or, if header is None, starts it with df's columns as the
    header line. Empty frames are skipped. Returns the header.
    """
    if len(df) == 0:
        return header
    if header is None:
        csv_frame(df).write_csv(fh)
        return list(df.columns)
    if set(df.columns) != set(header):
        raise ValueError(
            f"batch columns {sorted(df.columns)} do not match the export's "
            f"header {header}"
        )
    csv_frame(df.select(header)).write_csv(fh, include_header=False)
    return header


def export_data(cnf, export_id, user, survey, options: ExportOptions,
                batch_size=None):
    """
    Export a survey's responses as CSV, processed batch_size users at a time,
    so memory depends on the batch size and not on the survey. Every
    preprocessing step needs only one user's rows, which is what makes the
    batches independent. Every read is of the survey at one snapshot, taken
    at the start. Errors are raised for the worker (main.run_job) to record.
    """
    log.info("starting csv export", extra={"survey": survey})
    set_export_status(cnf, export_id, status="Querying")
    storage_backend = storage.get_storage_backend(file_path=responses_key(user, survey))

    validate_options(options)
    as_of = snapshot_timestamp(cnf)
    log.info("export reads as of", extra={"export_id": export_id, "as_of": as_of})
    userids = get_survey_userids(cnf, user, survey, as_of=as_of)
    batches = batched(userids, batch_size or EXPORT_USER_BATCH_SIZE)
    set_metadata(
        cnf, export_id, users=len(userids), responses=0, rows=0,
        batches_done=0, batches=len(batches),
    )

    form_data = get_form_data(cnf, user, survey, as_of=as_of)
    question_refs = set(get_question_refs(cnf, user, survey, as_of=as_of))

    set_export_status(cnf, export_id, status="Writing")
    tmp = open_export_file("wb")
    try:
        header = None
        n_responses = n_rows = 0
        for i, batch in enumerate(batches, 1):
            responses = get_responses(cnf, user, survey, batch, as_of=as_of)
            dd = format_data(responses, form_data, options, question_refs)
            header = append_csv(tmp, dd, header)
            n_responses += len(responses)
            n_rows += len(dd)
            # Free this batch before the next is fetched, or two are held at once.
            del responses, dd
            set_metadata(
                cnf, export_id, responses=n_responses, rows=n_rows, batches_done=i
            )
        tmp.close()

        set_export_status(cnf, export_id, status="Uploading")
        storage_backend.save_file(tmp.name)
    finally:
        tmp.close()
        os.unlink(tmp.name)

    url = storage_backend.generate_link()
    set_export_status(cnf, export_id, url, status="Finished")
    log.info("finished csv export", extra={"survey": survey})


def set_export_status(cnf, export_id, url="Not Found", status="Failed"):
    """
    Update the export_status row identified by export_id.
    The row was already INSERTed by the dashboard-server with status='Started'.
    """
    q = """
        UPDATE export_status
        SET status = %s, export_link = %s
        WHERE id = %s
    """
    execute(cnf, q, vals=(status, url, export_id))


def set_metadata(cnf, export_id, **fields):
    """
    Merge fields into the export_status.metadata JSONB column. Keys persist
    after Finished/Failed so users see context on past exports.
    """
    execute(cnf, """
        UPDATE export_status
        SET metadata = COALESCE(metadata, '{}'::jsonb) || %s::jsonb
        WHERE id = %s
    """, vals=(json.dumps(fields), export_id))
    log.info("export metadata set", extra={"export_id": export_id, **{f"meta_{k}": v for k, v in fields.items()}})


# The survey's responses joined to its owner. Through surveyid, not shortcode:
# shortcodes are reused across owners' surveys, so a shortcode filter pulls in
# other researchers' users.
_SURVEY_RESPONSES = """
    FROM responses r
    JOIN surveys s ON r.surveyid = s.id
    JOIN users u ON s.userid = u.id
    WHERE u.email = %s AND s.survey_name = %s
"""


def get_survey_userids(cnf, user, survey, *, as_of):
    """The userids that responded to the survey, sorted."""
    q = f"SELECT DISTINCT r.userid {_SURVEY_RESPONSES} ORDER BY r.userid"
    return [row[0] for row in query(cnf, q, vals=(user, survey), as_of=as_of)]


def get_question_refs(cnf, user, survey, *, as_of):
    """Every question_ref answered in the survey, sorted."""
    q = f"SELECT DISTINCT r.question_ref {_SURVEY_RESPONSES} ORDER BY r.question_ref"
    return [row[0] for row in query(cnf, q, vals=(user, survey), as_of=as_of)]


RESPONSE_SCHEMA = {
    "parent_surveyid": pl.String,
    "parent_shortcode": pl.String,
    "surveyid": pl.String,
    "flowid": pl.Int64,
    "userid": pl.String,
    "question_ref": pl.String,
    "question_idx": pl.Int64,
    "question_text": pl.String,
    "response": pl.String,
    "timestamp": pl.String,
    "metadata": pl.String,
    "pageid": pl.String,
    "translated_response": pl.String,
}

RESPONSE_COLUMNS = list(RESPONSE_SCHEMA)

# Rows turned into a frame at a time while a batch's responses stream in. Each
# row is a tuple of Python objects until then, many times its size in the frame.
RESPONSE_CHUNK_ROWS = 5000


def get_responses(cnf, user, survey, userids, *, as_of):
    """
    Returns the responses of `userids` to the survey as a DataFrame with
    RESPONSE_SCHEMA. timestamp stays CockroachDB's text, which is what a
    long export writes unless add_duration parses it.
    """
    placeholders = ",".join(["%s"] * len(userids))
    q = f"""
        SELECT parent_surveyid::string,
               parent_shortcode,
               surveyid::string,
               flowid,
               responses.userid,
               question_ref,
               question_idx,
               question_text,
               response,
               timestamp::string,
               responses.metadata::string,
               pageid,
               translated_response
        FROM responses
        LEFT JOIN surveys ON responses.surveyid = surveys.id
        LEFT JOIN users ON surveys.userid = users.id
        WHERE users.email = %s
        AND surveys.survey_name = %s
        AND responses.userid IN ({placeholders})
        ORDER BY (responses.userid, timestamp, question_ref)
    """
    rows = stream(cnf, q, vals=(user, survey, *userids), as_of=as_of)
    chunks = [pl.DataFrame(schema=RESPONSE_SCHEMA)]
    while chunk := list(itertools.islice(rows, RESPONSE_CHUNK_ROWS)):
        chunks.append(pl.DataFrame(chunk, schema=RESPONSE_SCHEMA, orient="row"))
    return pl.concat(chunks, rechunk=True)


FORM_SCHEMA = {
    "surveyid": pl.String,
    "shortcode": pl.String,
    "survey_name": pl.String,
    "version": pl.Int64,
    "survey_created": pl.String,
    "metadata": pl.String,
}


def get_form_data(cnf, user, survey, *, as_of):
    """
    Returns every version of the survey's forms as a DataFrame with
    FORM_SCHEMA: version numbers each shortcode's forms by creation.
    """
    q = """
        WITH t AS (
          SELECT surveys.*, row_number() OVER (partition BY shortcode ORDER BY created) AS version
          FROM surveys
          LEFT JOIN users ON surveys.userid = users.id
          WHERE users.email = %s
          AND survey_name = %s
        )
        SELECT id::string as surveyid,
               shortcode,
               survey_name,
               version,
               created::string as survey_created,
               metadata::string
        FROM t
        ORDER BY shortcode, created
    """
    rows = query(cnf, q, vals=(user, survey), as_of=as_of)
    return pl.DataFrame(rows, schema=FORM_SCHEMA, orient="row")


# Message rows handed to Polars at a time to be written. Rows are Python dicts
# until then, carrying the raw JSON when it is exported.
FULL_MESSAGES_CHUNK_ROWS = 5000


def get_survey_accounts(cnf, user, survey, *, as_of):
    """The accounts (responses.pageid) the survey's users answered on, sorted."""
    q = f"SELECT DISTINCT r.pageid {_SURVEY_RESPONSES} ORDER BY r.pageid"
    return [row[0] for row in query(cnf, q, vals=(user, survey), as_of=as_of)]


def messages_query(n_users, n_accounts, start_time, end_time):
    """
    The query for a batch of users' messages, and the order its values follow:
    the userids, the accounts, then whichever time bounds are set.

    messages' only index is (userid, account_id, timestamp), so the time bounds
    narrow the scan only when account_id is constrained too; on userid alone
    every message the users ever had is read and filtered afterwards. NULL is
    one more account value to the index, so rows with no account_id are still
    read at the same cost.
    """
    users = ",".join(["%s"] * n_users)
    accounts = ",".join(["%s"] * n_accounts)
    q = (
        "SELECT m.userid, m.timestamp::string AS timestamp, m.content "
        "FROM messages m "
        f"WHERE m.userid IN ({users}) "
        f"AND (m.account_id IN ({accounts}) OR m.account_id IS NULL)"
    )
    if start_time is not None:
        q += " AND m.timestamp >= %s"
    if end_time is not None:
        q += " AND m.timestamp < %s"
    return q + " ORDER BY m.userid, m.timestamp ASC"


def get_messages(cnf, userids, accounts, start_time, end_time, *, as_of):
    """Yields the messages of `userids` on `accounts` as dicts, as the server sends them."""
    q = messages_query(len(userids), len(accounts), start_time, end_time)
    bounds = tuple(t for t in (start_time, end_time) if t is not None)
    columns = ("userid", "timestamp", "content")
    for row in stream(cnf, q, vals=(*userids, *accounts, *bounds), as_of=as_of):
        yield dict(zip(columns, row))


def write_message_rows(fh, rows, columns):
    """
    Appends `rows` (dicts with `columns` as keys) to an open binary CSV, without
    a header, FULL_MESSAGES_CHUNK_ROWS at a time. Returns how many were written.
    """
    schema = {c: pl.String for c in columns}
    n = 0
    while chunk := list(itertools.islice(rows, FULL_MESSAGES_CHUNK_ROWS)):
        pl.DataFrame(chunk, schema=schema, strict=False).write_csv(fh, include_header=False)
        n += len(chunk)
    return n


def export_full_messages(cnf, export_id, user, survey, full_messages_options,
                         batch_size=None):
    """
    Export a survey's messages as CSV, batch_size users at a time. Each batch's
    rows are streamed from the database and written in chunks, so memory does
    not grow with the survey or with a user's history. Event type filtering
    happens before rows are written. Every read is at one snapshot, as in
    export_data.
    """
    log.info("starting full messages export", extra={"survey": survey})
    set_export_status(cnf, export_id, status="Querying")

    start_time = full_messages_options.start_time
    end_time = full_messages_options.end_time

    storage_backend = storage.get_storage_backend(
        file_path=full_messages_key(user, survey, start_time, end_time)
    )

    allowed_types = expand_groups(full_messages_options.event_groups)
    include_raw = full_messages_options.include_raw_json
    columns = FULL_MESSAGES_COLUMNS_WITH_RAW if include_raw else FULL_MESSAGES_COLUMNS

    log.info(
        "full messages export options",
        extra={
            "export_id": export_id,
            "groups": full_messages_options.event_groups,
            "allowed_types": sorted(allowed_types),
            "include_raw_json": include_raw,
            "start_time": start_time,
            "end_time": end_time,
        },
    )

    if not allowed_types:
        log.warning("full messages export: allowed_types is empty, no rows will match", extra={"export_id": export_id})

    as_of = snapshot_timestamp(cnf)
    log.info("export reads as of", extra={"export_id": export_id, "as_of": as_of})
    userids = get_survey_userids(cnf, user, survey, as_of=as_of)
    accounts = get_survey_accounts(cnf, user, survey, as_of=as_of)
    batches = batched(userids, batch_size or EXPORT_USER_BATCH_SIZE)
    log.info(
        "full messages export found users",
        extra={"export_id": export_id, "users": len(userids), "accounts": len(accounts)},
    )
    set_metadata(
        cnf, export_id, users=len(userids), rows=0,
        batches_done=0, batches=len(batches),
    )

    stats = {"total": 0, "json_errors": 0, "filtered": 0, "yielded": 0}

    set_export_status(cnf, export_id, status="Writing")
    tmp = open_export_file("wb")
    try:
        tmp.write((",".join(columns) + "\n").encode())
        for i, batch in enumerate(batches, 1):
            messages = get_messages(cnf, batch, accounts, start_time, end_time, as_of=as_of)
            write_message_rows(tmp, _iter_messages(messages, allowed_types, include_raw, stats), columns)
            set_metadata(cnf, export_id, rows=stats["yielded"], batches_done=i)
        tmp.close()

        set_export_status(cnf, export_id, status="Uploading")
        storage_backend.save_file(tmp.name)
    finally:
        tmp.close()
        os.unlink(tmp.name)

    log.info(
        "full messages export stats",
        extra={
            "export_id": export_id,
            "total_rows": stats["total"],
            "json_errors": stats["json_errors"],
            "filtered_out": stats["filtered"],
            "written": stats["yielded"],
        },
    )

    if stats["total"] == 0:
        log.warning(
            "full messages export: query returned 0 rows",
            extra={"export_id": export_id, "survey": survey},
        )

    url = storage_backend.generate_link()
    set_export_status(cnf, export_id, url, status="Finished")
    log.info("finished full messages export", extra={"survey": survey})


def export_chat_log(cnf, export_id, user, survey, chat_log_options, batch_size=None):
    """
    Export raw chat log data as CSV for a survey.
    No preprocessing -- just a direct dump of the chat_log table, queried in
    batches of users and streamed to a file.
    Optional columns (raw_payload, metadata) are controlled by chat_log_options.
    Every read is at one snapshot, as in export_data.
    """
    log.info("starting chat log export", extra={"survey": survey})
    set_export_status(cnf, export_id, status="Querying")
    storage_backend = storage.get_storage_backend(
        file_path=chat_log_key(user, survey)
    )

    as_of = snapshot_timestamp(cnf)
    log.info("export reads as of", extra={"export_id": export_id, "as_of": as_of})
    userids = get_chat_log_userids(cnf, user, survey, as_of=as_of)
    batches = batched(userids, batch_size or EXPORT_USER_BATCH_SIZE)
    set_metadata(
        cnf, export_id, users=len(userids), rows=0,
        batches_done=0, batches=len(batches),
    )

    if not userids:
        log.warning("no chat log data found", extra={"survey": survey})

    set_export_status(cnf, export_id, status="Writing")
    tmp = open_export_file("wt")
    try:
        # "\n" line endings, as pandas' to_csv writes them.
        writer = csv.writer(tmp, lineterminator="\n")
        writer.writerow(chat_log_columns(chat_log_options))
        n_rows = 0
        for i, batch in enumerate(batches, 1):
            for row in get_chat_log(cnf, user, survey, chat_log_options, batch, as_of=as_of):
                writer.writerow(row)
                n_rows += 1
            set_metadata(cnf, export_id, rows=n_rows, batches_done=i)
        tmp.close()

        set_export_status(cnf, export_id, status="Uploading")
        storage_backend.save_file(tmp.name)
    finally:
        tmp.close()
        os.unlink(tmp.name)

    url = storage_backend.generate_link()
    set_export_status(cnf, export_id, url, status="Finished")
    log.info("finished chat log export", extra={"survey": survey})


CHAT_LOG_COLUMNS = [
    "userid",
    "pageid",
    "timestamp",
    "direction",
    "content",
    "question_ref",
    "shortcode",
    "surveyid",
    "message_type",
]


def chat_log_columns(chat_log_options):
    columns = list(CHAT_LOG_COLUMNS)
    if chat_log_options.include_metadata:
        columns.append("metadata")
    if chat_log_options.include_raw_payload:
        columns.append("raw_payload")
    return columns


# chat_log rows belong to a survey through their shortcode.
_SURVEY_CHAT_LOG = """
    FROM chat_log cl
    INNER JOIN surveys s ON cl.shortcode = s.shortcode
    INNER JOIN users u ON s.userid = u.id
    WHERE u.email = %s AND s.survey_name = %s
"""


def get_chat_log_userids(cnf, user, survey, *, as_of):
    """The userids with chat log rows in the survey, sorted."""
    q = f"SELECT DISTINCT cl.userid {_SURVEY_CHAT_LOG} ORDER BY cl.userid"
    return [row[0] for row in query(cnf, q, vals=(user, survey), as_of=as_of)]


def get_chat_log(cnf, user, survey, chat_log_options, userids, *, as_of):
    """
    Yields the chat log rows of `userids` in the survey, as tuples in
    chat_log_columns() order. metadata and raw_payload are included
    according to chat_log_options.
    """
    base_columns = (
        "cl.userid, cl.pageid, cl.timestamp::string AS timestamp, cl.direction, "
        "cl.content, cl.question_ref, cl.shortcode, cl.surveyid::string AS surveyid, "
        "cl.message_type"
    )

    optional_columns = ""
    if chat_log_options.include_metadata:
        optional_columns += ", cl.metadata::string AS metadata"
    if chat_log_options.include_raw_payload:
        optional_columns += ", cl.raw_payload::string AS raw_payload"

    # DISTINCT because a survey has a surveys row per version, so the join
    # repeats each chat_log row once per version of its form.
    placeholders = ",".join(["%s"] * len(userids))
    q = f"""
        SELECT DISTINCT {base_columns}{optional_columns}
        {_SURVEY_CHAT_LOG}
        AND cl.userid IN ({placeholders})
        ORDER BY cl.userid, timestamp
    """
    return query(cnf, q, vals=(user, survey, *userids), as_of=as_of)
