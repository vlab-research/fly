"""
The full messages export's query against a live CockroachDB: which messages it
reads, and that the time window narrows the index scan.

Run `make test-db` in devops/ first, then:
    DATABASE_URL=postgresql://root@localhost:5433/chatroach python -m pytest -m integration
"""
import json
import uuid
from datetime import datetime, timezone
from unittest.mock import patch

import psycopg
import pytest

from exporter.db import execute, query
from exporter.exporter import export_full_messages, messages_query
from exporter.main import FullMessagesExportOptions
from exporter.tests.conftest import DB_URL, wait_for_follower_reads
from exporter.tests.test_batched_export import FakeBackend, parse_csv

pytestmark = pytest.mark.integration


def _ts(day, month=2):
    return datetime(2021, month, day, tzinfo=timezone.utc)


@pytest.fixture(scope="module")
def survey():
    """
    Two users who answered on page-1, with messages on page-1, on another
    account, and with no account, inside and outside February 2021.
    """
    if not DB_URL:
        pytest.skip("DATABASE_URL not set — run 'make test-db' in devops/ first")
    cnf = DB_URL
    tag = uuid.uuid4().hex[:8]
    owner, name, shortcode = f"fm-{tag}@test.example", f"fm-{tag}", f"fm{tag}"
    u1, u2 = f"fm{tag}-u1", f"fm{tag}-u2"

    owner_id = list(query(cnf, "INSERT INTO users (email) VALUES (%s) RETURNING id", vals=(owner,)))[0][0]
    sid = str(list(query(cnf, """
        INSERT INTO surveys (created, formid, form, shortcode, title, userid, metadata, survey_name)
        VALUES ('2021-01-01', 'formid', '{}', %s, 'title', %s, '{}', %s)
        RETURNING id
    """, vals=(shortcode, owner_id, name)))[0][0])

    with psycopg.connect(cnf) as conn, conn.cursor() as cur:
        cur.executemany("""
            INSERT INTO responses
                (parent_surveyid, parent_shortcode, surveyid, shortcode, flowid, userid,
                 question_ref, question_idx, question_text, response, seed, pageid, timestamp, metadata)
            VALUES (%s, %s, %s, %s, 1, %s, 'q1', 1, 'question', 'yes', 0, 'page-1', %s, '{}')
        """, [(sid, shortcode, sid, shortcode, u, _ts(1)) for u in (u1, u2)])
        cur.executemany(
            "INSERT INTO messages (userid, timestamp, content, account_id) VALUES (%s, %s, %s, %s)",
            [
                (u, ts, json.dumps({"source": "messenger", "message": {"text": text}}), account)
                for u, ts, text, account in [
                    (u1, _ts(15, 1), "before the window", "page-1"),
                    (u1, _ts(1), "in the window", "page-1"),
                    (u1, _ts(2), "no account", None),
                    (u1, _ts(3), "another account", "page-2"),
                    (u2, _ts(5), "second user", "page-1"),
                    (u2, _ts(1, 3), "at the end bound", "page-1"),
                ]
            ],
        )
    wait_for_follower_reads(cnf)

    yield {"cnf": cnf, "owner": owner, "name": name, "users": (u1, u2)}

    execute(cnf, "DELETE FROM messages WHERE userid IN (%s, %s)", vals=(u1, u2))
    execute(cnf, "DELETE FROM responses WHERE surveyid = %s", vals=(sid,))
    execute(cnf, "DELETE FROM surveys WHERE id = %s", vals=(sid,))
    execute(cnf, "DELETE FROM users WHERE id = %s", vals=(owner_id,))


def _export(survey, **opts):
    backend = FakeBackend()
    with patch("exporter.exporter.storage.get_storage_backend", return_value=backend):
        export_full_messages(
            survey["cnf"], str(uuid.uuid4()), survey["owner"], survey["name"],
            FullMessagesExportOptions(**opts), batch_size=1,
        )
    _, rows = parse_csv(backend.uploaded)
    return [r["content"] for r in rows]


def test_reads_the_survey_accounts_and_unattributed_rows_in_the_window(survey):
    assert _export(survey, start_time=_ts(1), end_time=_ts(1, 3)) == ["in the window", "no account", "second user"]


def test_unbounded_reads_every_message_on_the_survey_accounts(survey):
    assert _export(survey) == ["before the window", "in the window", "no account", "second user", "at the end bound"]


def test_time_bounds_narrow_the_index_scan(survey):
    q = messages_query(2, 1, _ts(1), _ts(1, 3))
    plan = "\n".join(
        r[0] for r in query(survey["cnf"], f"EXPLAIN {q}", vals=(*survey["users"], "page-1", _ts(1), _ts(1, 3)))
    )
    assert "messages_userid_account_timestamp_idx" in plan
    assert "2021-02-01" in plan.split("spans:")[1], plan
