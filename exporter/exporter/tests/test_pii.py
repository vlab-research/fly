import csv
import json
from unittest.mock import MagicMock, patch

import pandas as pd
import pytest

from exporter import pii
from exporter.exporter import (
    ExportOptions,
    export_chat_log,
    export_data,
    export_full_messages,
)
from exporter.main import ChatLogExportOptions, FullMessagesExportOptions
from exporter.tests.conftest import TEST_OWNER_ID, TEST_PSEUDONYM_KEY

KEY = TEST_PSEUDONYM_KEY.encode()
PHONE = "2348012345678"


def expected(userid):
    return pii.pseudonymize(KEY, TEST_OWNER_ID, userid)


# --- pure core ---


class TestPseudonymize:
    def test_deterministic(self):
        assert pii.pseudonymize(KEY, "o1", PHONE) == pii.pseudonymize(KEY, "o1", PHONE)

    def test_does_not_contain_input(self):
        out = pii.pseudonymize(KEY, "o1", PHONE)
        assert PHONE not in out
        assert out.startswith("p_")
        assert len(out) == 2 + pii.PSEUDONYM_HEX_CHARS

    def test_scope_separates_owners(self):
        assert pii.pseudonymize(KEY, "o1", PHONE) != pii.pseudonymize(KEY, "o2", PHONE)

    def test_key_changes_output(self):
        other = ("x" * 32).encode()
        assert pii.pseudonymize(KEY, "o1", PHONE) != pii.pseudonymize(other, "o1", PHONE)

    def test_scope_boundary_is_unambiguous(self):
        assert pii.pseudonymize(KEY, "ab", "c") != pii.pseudonymize(KEY, "a", "bc")

    def test_null_passes_through(self):
        assert pii.pseudonymize(KEY, "o1", None) is None
        assert pd.isna(pii.pseudonymize(KEY, "o1", float("nan")))


class TestLoadKey:
    def test_missing_key_fails_loud(self):
        with pytest.raises(pii.MissingPseudonymKeyError, match="EXPORT_PSEUDONYM_KEY"):
            pii.load_key({})

    def test_short_key_fails_loud(self):
        with pytest.raises(pii.MissingPseudonymKeyError, match="at least 32"):
            pii.load_key({"EXPORT_PSEUDONYM_KEY": "short"})

    def test_returns_bytes(self):
        assert pii.load_key({"EXPORT_PSEUDONYM_KEY": TEST_PSEUDONYM_KEY}) == KEY


class TestMaskFrame:
    def test_masks_userid_only(self):
        df = pd.DataFrame({"userid": [PHONE, PHONE, "u2"], "pageid": ["p", "p", "p"]})
        out = pii.mask_frame(df, pii.make_masker(KEY, "o1"))
        assert list(out.userid) == [
            pii.pseudonymize(KEY, "o1", PHONE),
            pii.pseudonymize(KEY, "o1", PHONE),
            pii.pseudonymize(KEY, "o1", "u2"),
        ]
        assert list(out.pageid) == ["p", "p", "p"]
        assert list(df.userid) == [PHONE, PHONE, "u2"]

    def test_frame_without_userid_is_unchanged(self):
        out = pii.mask_frame(pd.DataFrame(), pii.make_masker(KEY, "o1"))
        assert out.empty


def test_mask_row():
    row = {"userid": PHONE, "content": PHONE}
    out = pii.mask_row(row, pii.make_masker(KEY, "o1"))
    assert out == {"userid": pii.pseudonymize(KEY, "o1", PHONE), "content": PHONE}


# --- option defaults ---


@pytest.mark.parametrize("model", [ExportOptions, ChatLogExportOptions, FullMessagesExportOptions])
def test_mask_pii_defaults_on(model):
    assert model().mask_pii is True


# --- exports ---


def _backend():
    backend = MagicMock()
    backend.generate_link.return_value = "http://link"
    return backend


class TestResponsesExport:
    def _run(self, options):
        responses = pd.DataFrame([{
            "surveyid": "a", "userid": PHONE, "flowid": 1, "question_ref": "A",
            "question_idx": 1, "response": "r", "timestamp": "2020-01-01T00:00:00+00:00",
            "metadata": "{}",
        }])
        form = pd.DataFrame([{
            "surveyid": "a", "shortcode": "foo", "version": 1,
            "survey_created": "2020-01-01T00:00:00+00:00", "metadata": "{}",
        }])
        backend = _backend()
        with patch("exporter.exporter.get_responses", return_value=responses), \
             patch("exporter.exporter.get_form_data", return_value=form), \
             patch("exporter.exporter.storage.get_storage_backend", return_value=backend), \
             patch("exporter.exporter.set_export_status"):
            export_data("db", "id", "owner@test.com", "s", options)
        return backend.save_to_csv.call_args[0][0]

    def test_masked_by_default(self):
        assert list(self._run(ExportOptions()).userid) == [expected(PHONE)]

    def test_masked_when_pivoted(self):
        out = self._run(ExportOptions(pivot=True, response_value="response"))
        assert list(out.userid) == [expected(PHONE)]

    def test_raw_when_opted_out(self):
        assert list(self._run(ExportOptions(mask_pii=False)).userid) == [PHONE]


class TestChatLogExport:
    def _run(self, options):
        backend = _backend()
        with patch("exporter.exporter.get_chat_log",
                   return_value=pd.DataFrame({"userid": [PHONE], "content": ["hi"]})), \
             patch("exporter.exporter.storage.get_storage_backend", return_value=backend), \
             patch("exporter.exporter.set_export_status") as status:
            export_chat_log("db", "id", "owner@test.com", "s", options)
        return backend.save_to_csv.call_args[0][0], status

    def test_masked_by_default(self):
        df, _ = self._run(ChatLogExportOptions())
        assert list(df.userid) == [expected(PHONE)]

    def test_raw_when_opted_out(self):
        df, _ = self._run(ChatLogExportOptions(mask_pii=False))
        assert list(df.userid) == [PHONE]

    def test_missing_key_fails_before_querying(self, monkeypatch):
        monkeypatch.delenv("EXPORT_PSEUDONYM_KEY")
        with patch("exporter.exporter.get_chat_log") as get_chat_log, \
             patch("exporter.exporter.storage.get_storage_backend"), \
             patch("exporter.exporter.set_export_status") as status:
            with pytest.raises(pii.MissingPseudonymKeyError):
                export_chat_log("db", "id", "owner@test.com", "s", ChatLogExportOptions())
        get_chat_log.assert_not_called()
        status.assert_any_call("db", "id", status="Failed")

    def test_missing_key_is_fine_when_opted_out(self, monkeypatch):
        monkeypatch.delenv("EXPORT_PSEUDONYM_KEY")
        df, _ = self._run(ChatLogExportOptions(mask_pii=False))
        assert list(df.userid) == [PHONE]


class TestFullMessagesExport:
    def _run(self, options):
        msg = {"source": "whatsapp", "type": "bot_echo", "text": "hi"}
        text = {"source": "messenger", "message": {"text": "hello"}}
        rows = [
            {"userid": PHONE, "timestamp": "t1", "content": json.dumps(msg)},
            {"userid": PHONE, "timestamp": "t2", "content": json.dumps(text)},
        ]
        written = []
        backend = _backend()
        backend.save_file.side_effect = lambda path: written.extend(csv.DictReader(open(path)))
        with patch("exporter.exporter.query", side_effect=[iter([(PHONE,)]), iter(rows)]), \
             patch("exporter.exporter.storage.get_storage_backend", return_value=backend), \
             patch("exporter.exporter.set_export_status"):
            export_full_messages("db", "id", "owner@test.com", "s", options)
        return written

    def test_masked_by_default(self):
        written = self._run(FullMessagesExportOptions())
        assert written
        assert {r["userid"] for r in written} == {expected(PHONE)}

    def test_raw_when_opted_out(self):
        written = self._run(FullMessagesExportOptions(mask_pii=False))
        assert {r["userid"] for r in written} == {PHONE}
