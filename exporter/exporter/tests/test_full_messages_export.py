import csv
import gzip
import io
import json
import os
from datetime import datetime, timezone
from unittest.mock import patch, MagicMock

import pytest

from exporter.exporter import (
    parse_event,
    expand_groups,
    get_direction,
    _iter_messages,
    export_full_messages,
    messages_query,
    write_message_rows,
    FULL_MESSAGES_COLUMNS_WITH_RAW,
    EVENT_GROUPS,
    FULL_MESSAGES_COLUMNS,
)
from exporter.main import FullMessagesExportOptions
from exporter.tests.conftest import SNAPSHOT


# --- parse_event ---


class TestParseEvent:
    def test_echo(self):
        msg = {"source": "messenger", "message": {"is_echo": True, "text": "hi"}}
        assert parse_event(msg).type == "echo"

    def test_quick_reply(self):
        msg = {"source": "messenger", "message": {"quick_reply": {"payload": "yes"}, "text": "Yes"}}
        assert parse_event(msg).type == "quick_reply"

    def test_text(self):
        msg = {"source": "messenger", "message": {"text": "hello"}}
        assert parse_event(msg).type == "text"

    def test_media(self):
        msg = {"source": "messenger", "message": {"attachments": [{"type": "image"}]}}
        assert parse_event(msg).type == "media"

    def test_postback(self):
        msg = {"source": "messenger", "postback": {"title": "Get Started"}}
        assert parse_event(msg).type == "postback"

    def test_referral(self):
        msg = {"source": "messenger", "referral": {"ref": "ad_123"}}
        assert parse_event(msg).type == "referral"

    def test_watermark_read(self):
        msg = {"source": "messenger", "read": {"watermark": 123}}
        assert parse_event(msg).type == "watermark"

    def test_watermark_delivery(self):
        msg = {"source": "messenger", "delivery": {"watermark": 123}}
        assert parse_event(msg).type == "watermark"

    def test_reaction(self):
        msg = {"source": "messenger", "reaction": {"reaction": "love"}}
        assert parse_event(msg).type == "reaction"

    def test_optin(self):
        msg = {"source": "messenger", "optin": {"ref": "abc"}}
        assert parse_event(msg).type == "optin"

    def test_handover(self):
        msg = {"source": "messenger", "pass_thread_control": {"new_owner_app_id": "123"}}
        assert parse_event(msg).type == "handover"

    def test_unknown_messenger(self):
        msg = {"source": "messenger"}
        assert parse_event(msg).type == "unknown_messenger"

    def test_bailout(self):
        msg = {"source": "synthetic", "event": {"type": "bailout"}}
        assert parse_event(msg).type == "bailout"

    def test_redo(self):
        msg = {"source": "synthetic", "event": {"type": "redo"}}
        assert parse_event(msg).type == "redo"

    def test_machine_report(self):
        msg = {"source": "synthetic", "event": {"type": "machine_report", "value": "error"}}
        assert parse_event(msg).type == "machine_report"

    def test_moviehouse(self):
        msg = {"source": "synthetic", "event": {"type": "external", "value": {"type": "moviehouse:play"}}}
        assert parse_event(msg).type == "moviehouse"

    def test_linksniffer(self):
        msg = {"source": "synthetic", "event": {"type": "external", "value": {"type": "linksniffer:click"}}}
        assert parse_event(msg).type == "linksniffer"

    def test_payment_external(self):
        msg = {"source": "synthetic", "event": {"type": "external", "value": {"type": "payment:success"}}}
        assert parse_event(msg).type == "payment"

    def test_external_other(self):
        msg = {"source": "synthetic", "event": {"type": "external", "value": {"type": "handoff_return"}}}
        assert parse_event(msg).type == "external_other"

    def test_unknown_synthetic(self):
        msg = {"source": "synthetic", "event": {"type": "some_new_thing"}}
        assert parse_event(msg).type == "unknown_synthetic"

    def test_unknown_source(self):
        msg = {"source": "something_else"}
        assert parse_event(msg).type == "unknown"

    def test_no_source(self):
        msg = {}
        assert parse_event(msg).type == "unknown"


# WhatsApp rows as Hermes publishes them: one Cloud API `messages[]` or
# `statuses[]` item, with source, phone_number_id, the identity envelope and a
# millisecond timestamp added.
def _wa(**fields):
    return {
        "source": "whatsapp",
        "platform": "whatsapp",
        "account_id": "PHONE_ID_1",
        "phone_number_id": "PHONE_ID_1",
        "timestamp": 1640995200000,
        **fields,
    }


def _wa_inbound(**fields):
    return _wa(**{"from": "27123456789", "id": "wamid.abc", **fields})


def _wa_status(status, **fields):
    return _wa(**{"id": "wamid.abc", "status": status, "recipient_id": "27123456789", **fields})


def _bot_echo(source="whatsapp", **fields):
    return {
        "source": source,
        "account_id": "PHONE_ID_1",
        "platform": source,
        "phone_number_id": "PHONE_ID_1",
        "from": "27123456789",
        "type": "bot_echo",
        "metadata": {"ref": "q1", "type": "multiple_choice"},
        "timestamp": 1640995200000,
        **fields,
    }


class TestParseWhatsApp:
    @pytest.mark.parametrize("msg, expected", [
        (_wa_inbound(type="text", text={"body": "Hello bot!"}), ("text", "Hello bot!")),
        (_wa_inbound(type="interactive", interactive={
            "type": "button_reply", "button_reply": {"id": "r0", "title": "Red"}}),
         ("quick_reply", "Red")),
        (_wa_inbound(type="interactive", interactive={
            "type": "list_reply", "list_reply": {"id": "r3", "title": "Lagos", "description": "x"}}),
         ("quick_reply", "Lagos")),
        (_wa_inbound(type="button", button={"text": "Confirm", "payload": "p1"}),
         ("quick_reply", "Confirm")),
        (_wa_inbound(type="image", image={"id": "1234", "mime_type": "image/jpeg"}), ("media", "image")),
        (_wa_inbound(type="video", video={"id": "1234"}), ("media", "video")),
        (_wa_inbound(type="audio", audio={"id": "1234"}), ("media", "audio")),
        (_wa_inbound(type="voice", voice={"id": "1234"}), ("media", "audio")),
        (_wa_inbound(type="document", document={"id": "1234"}), ("media", "document")),
        (_wa_inbound(type="sticker", sticker={"id": "1234"}), ("media", "sticker")),
        (_wa_inbound(type="reaction", reaction={"message_id": "wamid.x", "emoji": "👍"}),
         ("reaction", "👍")),
        (_wa_status("sent"), ("watermark", "sent")),
        (_wa_status("delivered"), ("watermark", "delivered")),
        (_wa_status("read"), ("watermark", "read")),
        (_wa_inbound(type="location", location={"latitude": 1, "longitude": 2}),
         ("unknown_whatsapp", "")),
    ])
    def test_shapes(self, msg, expected):
        event = parse_event(msg)
        assert (event.type, event.content) == expected

    def test_referral_with_ref(self):
        msg = _wa_inbound(type="text", text={"body": "Hi"}, referral={"ref": "form.ABC", "ctwa_clid": "c1"})
        assert parse_event(msg) == ("referral", "form.ABC", "")

    def test_ctwa_referral_without_ref_reads_the_autofill_text(self):
        msg = _wa_inbound(type="text", text={"body": "form.ABC.creative.x"},
                          referral={"source_type": "ad", "ctwa_clid": "c1"})
        assert parse_event(msg) == ("referral", "form.ABC.creative.x", "")

    def test_bare_form_token_is_text(self):
        msg = _wa_inbound(type="text", text={"body": "form.ABC"})
        assert parse_event(msg) == ("text", "form.ABC", "")

    def test_null_text_body(self):
        assert parse_event(_wa_inbound(type="text", text=None)) == ("text", "", "")

    def test_failed_status_is_a_send_failure_not_a_watermark(self):
        msg = _wa_status("failed", errors=[{
            "code": 131047, "title": "Re-engagement message",
            "error_data": {"details": "more than 24 hours"}}])
        assert parse_event(msg) == ("send_failed", "131047: Re-engagement message", "")

    def test_failed_status_without_errors(self):
        assert parse_event(_wa_status("failed")) == ("send_failed", "", "")

    def test_send_failed_is_system(self):
        assert get_direction("send_failed") == "system"
        assert "send_failed" in EVENT_GROUPS["system"]


class TestParseBotEcho:
    def test_whatsapp_echo_is_bot_text(self):
        assert parse_event(_bot_echo(text="What is your favourite colour?")) == (
            "echo", "What is your favourite colour?", "")

    def test_echo_without_text_is_still_a_bot_row(self):
        # Echoes published before message-worker added `text`.
        assert parse_event(_bot_echo()) == ("echo", "", "")

    def test_matched_before_the_source_dispatch(self):
        # A messenger-sourced bot_echo would otherwise be unknown_messenger.
        assert parse_event(_bot_echo(source="messenger", text="hi")) == ("echo", "hi", "")


# --- expand_groups ---


class TestExpandGroups:
    def test_single_group(self):
        result = expand_groups(["conversation"])
        assert result == {"echo", "text", "quick_reply", "postback"}

    def test_multiple_groups(self):
        result = expand_groups(["bails", "payments"])
        assert result == {"bailout", "payment", "repeat_payment"}

    def test_all_groups(self):
        result = expand_groups(list(EVENT_GROUPS.keys()))
        # Should include all defined event types
        all_types = set()
        for types in EVENT_GROUPS.values():
            all_types.update(types)
        assert result == all_types

    def test_unknown_group_ignored(self):
        result = expand_groups(["nonexistent"])
        assert result == set()

    def test_empty_list(self):
        result = expand_groups([])
        assert result == set()


# --- get_direction ---


class TestGetDirection:
    def test_echo_is_bot(self):
        assert get_direction("echo") == "bot"

    def test_text_is_user(self):
        assert get_direction("text") == "user"

    def test_quick_reply_is_user(self):
        assert get_direction("quick_reply") == "user"

    def test_machine_report_is_system(self):
        assert get_direction("machine_report") == "system"

    def test_bailout_is_system(self):
        assert get_direction("bailout") == "system"


# --- _iter_messages ---


class TestIterMessages:
    def _make_row(self, msg_dict, userid="u1", timestamp="2025-01-01"):
        return {
            "userid": userid,
            "timestamp": timestamp,
            "content": json.dumps(msg_dict),
        }

    def test_yields_matching_rows(self):
        rows = [
            self._make_row({"source": "messenger", "message": {"text": "hello"}}),
        ]
        result = list(_iter_messages(iter(rows), {"text"}, False))
        assert len(result) == 1
        assert result[0]["event_type"] == "text"
        assert result[0]["direction"] == "user"
        assert result[0]["content"] == "hello"

    def test_filters_non_matching_types(self):
        rows = [
            self._make_row({"source": "messenger", "message": {"text": "hello"}}),
            self._make_row({"source": "synthetic", "event": {"type": "machine_report"}}),
        ]
        result = list(_iter_messages(iter(rows), {"text"}, False))
        assert len(result) == 1
        assert result[0]["event_type"] == "text"

    def test_includes_raw_json_when_requested(self):
        msg = {"source": "messenger", "message": {"text": "hi"}}
        rows = [self._make_row(msg)]
        result = list(_iter_messages(iter(rows), {"text"}, True))
        assert "raw_json" in result[0]
        assert json.loads(result[0]["raw_json"]) == msg

    def test_excludes_raw_json_by_default(self):
        rows = [self._make_row({"source": "messenger", "message": {"text": "hi"}})]
        result = list(_iter_messages(iter(rows), {"text"}, False))
        assert "raw_json" not in result[0]

    def test_skips_invalid_json(self):
        rows = [{"userid": "u1", "timestamp": "t", "content": "not json"}]
        result = list(_iter_messages(iter(rows), {"text"}, False))
        assert len(result) == 0

    def test_skips_null_content(self):
        rows = [{"userid": "u1", "timestamp": "t", "content": None}]
        result = list(_iter_messages(iter(rows), {"text"}, False))
        assert len(result) == 0

    def test_event_detail_for_external(self):
        msg = {"source": "synthetic", "event": {"type": "external", "value": {"type": "moviehouse:play"}}}
        rows = [self._make_row(msg)]
        result = list(_iter_messages(iter(rows), {"moviehouse"}, False))
        assert result[0]["event_detail"] == "moviehouse:play"

    def test_mixed_platform_conversation_exports_both_sides_of_both(self):
        rows = [
            self._make_row({"source": "messenger", "message": {"is_echo": True, "text": "Q1?"}}, "fb"),
            self._make_row({"source": "messenger", "message": {"quick_reply": {"payload": "y"}, "text": "Yes"}}, "fb"),
            self._make_row(_bot_echo(text="Q1?"), "wa"),
            self._make_row(_wa_inbound(type="interactive", interactive={
                "type": "button_reply", "button_reply": {"id": "r0", "title": "Yes"}}), "wa"),
            self._make_row(_wa_status("read"), "wa"),
        ]
        result = list(_iter_messages(iter(rows), expand_groups(["conversation"]), False))
        assert [(r["userid"], r["source"], r["direction"], r["content"]) for r in result] == [
            ("fb", "messenger", "bot", "Q1?"),
            ("fb", "messenger", "user", "Yes"),
            ("wa", "whatsapp", "bot", "Q1?"),
            ("wa", "whatsapp", "user", "Yes"),
        ]

    def test_preserves_userid_and_timestamp(self):
        rows = [self._make_row(
            {"source": "messenger", "message": {"text": "hi"}},
            userid="user-abc",
            timestamp="2025-06-15T12:00:00",
        )]
        result = list(_iter_messages(iter(rows), {"text"}, False))
        assert result[0]["userid"] == "user-abc"
        assert result[0]["timestamp"] == "2025-06-15T12:00:00"


# --- messages_query ---


class TestMessagesQuery:
    def test_scopes_to_users_and_accounts_including_null(self):
        q = messages_query(2, 1, None, None)
        assert "WHERE m.userid IN (%s,%s)" in q
        assert "(m.account_id IN (%s) OR m.account_id IS NULL)" in q
        assert "m.timestamp" not in q.split("ORDER BY")[0].split("FROM")[1]

    def test_time_bounds_follow_the_accounts(self):
        q = messages_query(1, 2, datetime(2025, 1, 1), datetime(2025, 2, 1))
        assert q.index("account_id IN (%s,%s)") < q.index("m.timestamp >= %s") < q.index("m.timestamp < %s")

    def test_start_only(self):
        q = messages_query(1, 1, datetime(2025, 1, 1), None)
        assert "m.timestamp >= %s" in q
        assert "m.timestamp < %s" not in q

    def test_ordered_by_user_then_time(self):
        assert messages_query(1, 1, None, None).endswith("ORDER BY m.userid, m.timestamp ASC")


# --- write_message_rows ---


AWKWARD = [
    'plain', 'with, comma', 'with "quotes"', 'line\nbreak', 'carriage\rreturn',
    'crlf\r\nend', '', ' leading space', 'ünïcødé 🎉', '{"a": [1, 2], "b": "x,y"}',
]


class TestWriteMessageRows:
    def _rows(self):
        return [
            {c: f"{c}-{v}" if c != "content" else v for c in FULL_MESSAGES_COLUMNS_WITH_RAW}
            for v in AWKWARD
        ]

    def test_cells_read_back_as_the_csv_module_writes_them(self):
        rows = self._rows()
        buf = io.BytesIO()
        assert write_message_rows(buf, iter(rows), FULL_MESSAGES_COLUMNS_WITH_RAW) == len(rows)

        ours = list(csv.reader(io.StringIO(buf.getvalue().decode(), newline="")))
        ref = io.StringIO(newline="")
        csv.DictWriter(ref, fieldnames=FULL_MESSAGES_COLUMNS_WITH_RAW).writerows(rows)
        theirs = list(csv.reader(io.StringIO(ref.getvalue(), newline="")))
        assert ours == theirs

    def test_writes_in_chunks(self, monkeypatch):
        monkeypatch.setattr("exporter.exporter.FULL_MESSAGES_CHUNK_ROWS", 3)
        rows = self._rows()
        buf = io.BytesIO()
        write_message_rows(buf, iter(rows), FULL_MESSAGES_COLUMNS_WITH_RAW)
        assert len(list(csv.reader(io.StringIO(buf.getvalue().decode(), newline="")))) == len(rows)

    def test_none_and_non_string_values(self):
        rows = [{"userid": "u1", "timestamp": "t", "source": None, "event_type": "text",
                 "direction": "user", "content": "hi", "event_detail": 7}]
        buf = io.BytesIO()
        write_message_rows(buf, iter(rows), FULL_MESSAGES_COLUMNS)
        assert buf.getvalue().decode() == "u1,t,,text,user,hi,7\n"

    def test_no_rows_writes_nothing(self):
        buf = io.BytesIO()
        assert write_message_rows(buf, iter([]), FULL_MESSAGES_COLUMNS) == 0
        assert buf.getvalue() == b""


# --- export_full_messages ---


class _Export:
    """
    Runs export_full_messages with the database and storage mocked: query()
    answers the userids then the accounts, stream() one batch of message
    tuples per call. Keeps what was uploaded and every stream() call.
    """

    def __init__(self, userids, batches=(), accounts=("acct1",)):
        self.userids, self.batches, self.accounts = userids, list(batches), accounts
        self.uploaded = None

    def run(self, opts=None, batch_size=None):
        backend = MagicMock()
        backend.generate_link.return_value = "http://link"

        def save(path):
            with gzip.open(path, "rt", newline="") as f:
                self.uploaded = f.read()
        backend.save_file.side_effect = save

        answers = iter([[(u,) for u in self.userids], [(a,) for a in self.accounts]])
        batches = iter(self.batches)
        with patch("exporter.exporter.query", side_effect=lambda *a, **k: iter(next(answers))) as q, \
                patch("exporter.exporter.stream", side_effect=lambda *a, **k: iter(next(batches, []))) as s, \
                patch("exporter.exporter.storage.get_storage_backend", return_value=backend) as factory, \
                patch("exporter.exporter.set_export_status") as status, \
                patch("exporter.exporter.set_metadata") as metadata:
            export_full_messages(
                "db-url", "uuid-1", "user@test.com", "survey1",
                opts or FullMessagesExportOptions(), batch_size=batch_size,
            )
        self.query, self.stream, self.factory, self.status, self.metadata = q, s, factory, status, metadata
        return self

    @property
    def rows(self):
        return list(csv.DictReader(io.StringIO(self.uploaded, newline="")))


def _msg(text):
    return json.dumps({"source": "messenger", "message": {"text": text}})


class TestExportFullMessages:
    def test_success_flow(self):
        e = _Export(["u1"], [[("u1", "2025-01-01", _msg("hello"))]]).run()

        e.factory.assert_called_once_with(
            file_path="exports/f02f61d33aac1c8d/survey1_full_messages.csv.gz"
        )
        for s in ("Querying", "Writing", "Uploading"):
            e.status.assert_any_call("db-url", "uuid-1", status=s)
        e.status.assert_any_call("db-url", "uuid-1", "http://link", status="Finished")
        assert [r["content"] for r in e.rows] == ["hello"]
        assert {c.kwargs["as_of"] for c in e.query.call_args_list + e.stream.call_args_list} == {SNAPSHOT}

    def test_header_and_lf_line_ends(self):
        e = _Export(["u1"], [[("u1", "t1", _msg("a")), ("u1", "t2", _msg("b"))]]).run()
        lines = e.uploaded.split("\n")
        assert lines[0] == ",".join(FULL_MESSAGES_COLUMNS)
        assert "\r" not in e.uploaded
        assert len(e.rows) == 2

    def test_raw_json_column(self):
        raw = _msg("hi, \"there\"")
        e = _Export(["u1"], [[("u1", "t", raw)]]).run(FullMessagesExportOptions(include_raw_json=True))
        assert e.rows[0]["raw_json"] == raw

    def test_failure_is_raised_for_the_worker(self):
        with patch("exporter.exporter.query", side_effect=RuntimeError("db error")), \
                patch("exporter.exporter.storage.get_storage_backend"), \
                patch("exporter.exporter.set_export_status") as status:
            with pytest.raises(RuntimeError, match="db error"):
                export_full_messages("db-url", "uuid-2", "user@test.com", "survey1", FullMessagesExportOptions())
        # main.run_job decides between a retry and Failed.
        assert [c.kwargs["status"] for c in status.call_args_list] == ["Querying"]

    def test_empty_survey_is_a_header_only_file(self):
        e = _Export([], accounts=()).run()
        assert e.uploaded == ",".join(FULL_MESSAGES_COLUMNS) + "\n"
        e.stream.assert_not_called()
        e.status.assert_any_call("db-url", "uuid-1", "http://link", status="Finished")

    def test_temp_file_cleaned_up(self):
        e = _Export(["u1"], [[]]).run()
        path = e.factory.return_value.save_file.call_args[0][0]
        assert not os.path.exists(path)

    def test_filters_by_event_groups(self):
        report = json.dumps({"source": "synthetic", "event": {"type": "machine_report"}})
        e = _Export(["u1"], [[("u1", "t1", _msg("hello")), ("u1", "t2", report)]]).run(
            FullMessagesExportOptions(event_groups=["conversation"])
        )
        assert [r["event_type"] for r in e.rows] == ["text"]

    def test_users_and_accounts_come_from_the_survey_responses(self):
        e = _Export(["u1"], [[]]).run()
        users_sql, accounts_sql = (c.args[1] for c in e.query.call_args_list)
        # Through surveyid, not shortcode, so foreign owners' surveys sharing a
        # shortcode aren't pulled in.
        for sql in (users_sql, accounts_sql):
            assert "JOIN surveys s ON r.surveyid = s.id" in sql
            assert "survey_name = %s" in sql and "email = %s" in sql
        assert "SELECT DISTINCT r.userid" in users_sql
        assert "SELECT DISTINCT r.pageid" in accounts_sql

    def test_batches_users_and_reports_progress(self):
        userids = [f"u{i}" for i in range(5)]
        e = _Export(userids, [[("u0", "t", _msg("a"))], [], [("u4", "t", _msg("b"))]]).run(batch_size=2)

        assert [len(c.kwargs["vals"]) - 1 for c in e.stream.call_args_list] == [2, 2, 1]
        e.metadata.assert_any_call("db-url", "uuid-1", users=5, rows=0, batches_done=0, batches=3)
        assert [c.kwargs for c in e.metadata.call_args_list[1:]] == [
            {"rows": 1, "batches_done": 1},
            {"rows": 1, "batches_done": 2},
            {"rows": 2, "batches_done": 3},
        ]

    def test_values_are_users_accounts_then_bounds(self):
        start = datetime(2025, 10, 1, tzinfo=timezone.utc)
        end = datetime(2025, 11, 1, tzinfo=timezone.utc)
        e = _Export(["u1", "u2"], [[]], accounts=("a1", "a2")).run(
            FullMessagesExportOptions(start_time=start, end_time=end)
        )
        e.factory.assert_called_once_with(
            file_path="exports/f02f61d33aac1c8d/survey1_full_messages_20251001T000000Z_to_20251101T000000Z.csv.gz"
        )
        sql, = e.stream.call_args.args[1:]
        assert sql == messages_query(2, 2, start, end)
        assert e.stream.call_args.kwargs["vals"] == ("u1", "u2", "a1", "a2", start, end)

    def test_start_only_bound(self):
        start = datetime(2025, 10, 1, tzinfo=timezone.utc)
        e = _Export(["u1"], [[]]).run(FullMessagesExportOptions(start_time=start))
        e.factory.assert_called_once_with(
            file_path="exports/f02f61d33aac1c8d/survey1_full_messages_20251001T000000Z_to_open.csv.gz"
        )
        assert e.stream.call_args.kwargs["vals"] == ("u1", "acct1", start)
