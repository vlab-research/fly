import threading
from unittest.mock import patch, MagicMock, call

import pytest

from exporter.main import (
    ChatLogExportOptions,
    FullMessagesExportOptions,
    Shutdown,
    check_timing,
    handle_sigterm,
    release_job,
    worker_loop,
    claim_job,
    heartbeat,
    heartbeating,
    mark_failed,
    reset_for_retry,
    process_job,
    run_job,
)
from exporter.exporter import ExportOptions, InvalidOptionsError
from vlab_prepro import PreprocessingError


class TestChatLogExportOptions:
    def test_defaults(self):
        opts = ChatLogExportOptions()
        assert opts.include_raw_payload is False
        assert opts.include_metadata is False

    def test_custom_values(self):
        opts = ChatLogExportOptions(include_raw_payload=True, include_metadata=True)
        assert opts.include_raw_payload is True
        assert opts.include_metadata is True


class TestFullMessagesExportOptions:
    def test_defaults(self):
        opts = FullMessagesExportOptions()
        assert len(opts.event_groups) == 8
        assert "conversation" in opts.event_groups
        assert opts.include_raw_json is False

    def test_custom_values(self):
        opts = FullMessagesExportOptions(
            event_groups=["conversation", "bails"],
            include_raw_json=True,
        )
        assert opts.event_groups == ["conversation", "bails"]
        assert opts.include_raw_json is True


class TestProcessJob:
    @patch("exporter.main.export_data")
    def test_routes_responses(self, mock_export_data):
        job = {
            "id": "id-1", "user_id": "user@example.com", "survey_id": "my-survey",
            "source": "responses", "options": {"pivot": False}, "retry_count": 1,
        }
        process_job("db-url", job)
        mock_export_data.assert_called_once()
        args = mock_export_data.call_args[0]
        assert args[0] == "db-url"
        assert args[1] == "id-1"
        assert args[2] == "user@example.com"
        assert args[3] == "my-survey"
        assert isinstance(args[4], ExportOptions)

    @patch("exporter.main.export_chat_log")
    def test_routes_chat_log(self, mock_export_chat_log):
        job = {
            "id": "id-2", "user_id": "user@example.com", "survey_id": "my-survey",
            "source": "chat_log",
            "options": {"include_raw_payload": True, "include_metadata": False},
            "retry_count": 1,
        }
        process_job("db-url", job)
        mock_export_chat_log.assert_called_once()
        opts = mock_export_chat_log.call_args[0][4]
        assert isinstance(opts, ChatLogExportOptions)
        assert opts.include_raw_payload is True

    @patch("exporter.main.export_full_messages")
    def test_routes_full_messages(self, mock_export_full_messages):
        job = {
            "id": "id-3", "user_id": "user@example.com", "survey_id": "my-survey",
            "source": "full_messages",
            "options": {"event_groups": ["conversation"], "include_raw_json": True},
            "retry_count": 1,
        }
        process_job("db-url", job)
        mock_export_full_messages.assert_called_once()
        opts = mock_export_full_messages.call_args[0][4]
        assert isinstance(opts, FullMessagesExportOptions)
        assert opts.event_groups == ["conversation"]
        assert opts.include_raw_json is True

    @patch("exporter.main.export_data")
    def test_null_options_uses_defaults(self, mock_export_data):
        job = {
            "id": "id-4", "user_id": "u@e.com", "survey_id": "s",
            "source": "responses", "options": None, "retry_count": 1,
        }
        process_job("db-url", job)
        opts = mock_export_data.call_args[0][4]
        assert opts == ExportOptions()


class TestClaimJob:
    @patch("exporter.main.query")
    @patch("exporter.main.execute")
    def test_returns_none_when_no_requested_jobs(self, mock_execute, mock_query):
        mock_query.return_value = iter([])
        result = claim_job("db-url", max_retries=3, stuck_timeout_minutes=120)
        assert result is None

    @patch("exporter.main.query")
    @patch("exporter.main.execute")
    def test_returns_none_when_claim_lost_to_race(self, mock_execute, mock_query):
        # SELECT returns a candidate but UPDATE returns nothing (another worker claimed it)
        mock_query.side_effect = [iter([("job-id-1",)]), iter([])]
        result = claim_job("db-url", max_retries=3, stuck_timeout_minutes=120)
        assert result is None

    @patch("exporter.main.query")
    @patch("exporter.main.execute")
    def test_returns_claimed_job(self, mock_execute, mock_query):
        job_row = {
            "id": "job-1", "user_id": "u@e.com", "survey_id": "s",
            "source": "responses", "options": {}, "retry_count": 1,
        }
        mock_query.side_effect = [iter([("job-1",)]), iter([job_row])]
        result = claim_job("db-url", max_retries=3, stuck_timeout_minutes=120)
        assert result == job_row

    @patch("exporter.main.query")
    @patch("exporter.main.execute")
    def test_claim_clears_previous_attempts_error(self, mock_execute, mock_query):
        mock_query.side_effect = [iter([("job-1",)]), iter([])]
        claim_job("db-url", max_retries=3, stuck_timeout_minutes=120)
        claim_sql = mock_query.call_args_list[1][0][1]
        assert "SET status = 'Processing'" in claim_sql
        assert "metadata = metadata - 'error'" in claim_sql

    @patch("exporter.main.mark_failed")
    @patch("exporter.main.query")
    @patch("exporter.main.execute")
    def test_marks_failed_when_max_retries_exceeded(self, mock_execute, mock_query, mock_failed):
        job_row = {
            "id": "job-1", "user_id": "u@e.com", "survey_id": "s",
            "source": "responses", "options": {}, "retry_count": 4,  # > max_retries=3
        }
        mock_query.side_effect = [iter([("job-1",)]), iter([job_row])]
        result = claim_job("db-url", max_retries=3, stuck_timeout_minutes=120)
        assert result is None
        mock_failed.assert_called_once_with("db-url", "job-1", "export did not finish in 3 attempts")

    @patch("exporter.main.query")
    @patch("exporter.main.execute")
    def test_resets_stale_in_flight_jobs(self, mock_execute, mock_query):
        mock_query.return_value = iter([])
        claim_job("db-url", max_retries=3, stuck_timeout_minutes=60)
        # First execute call resets any stale in-flight row back to Requested
        first_call_sql = mock_execute.call_args_list[0][0][1]
        assert "SET status = 'Requested'" in first_call_sql
        assert "NOT IN ('Requested', 'Finished', 'Failed')" in first_call_sql


class TestResetForRetry:
    @patch("exporter.main.execute")
    def test_resets_to_requested(self, mock_execute):
        reset_for_retry("db-url", "job-123")
        sql = mock_execute.call_args[0][1]
        vals = mock_execute.call_args[1]["vals"]
        assert "Requested" in sql
        assert vals == ("job-123",)


class TestMarkFailed:
    @patch("exporter.main.execute")
    def test_sets_failed_and_merges_truncated_error(self, mock_execute):
        mark_failed("db-url", "job-123", RuntimeError("x" * 600))
        sql = mock_execute.call_args[0][1]
        vals = mock_execute.call_args[1]["vals"]
        assert "SET status = 'Failed', locked_at = NULL" in sql
        assert "jsonb_build_object('error'" in sql
        assert vals == ("x" * 500, "job-123")


class TestRunJob:
    JOB = {
        "id": "job-1", "user_id": "u@e.com", "survey_id": "s",
        "source": "responses", "options": {}, "retry_count": 1,
    }

    @patch("exporter.main.mark_failed")
    @patch("exporter.main.reset_for_retry")
    @patch("exporter.main.process_job")
    def test_success_is_not_reset(self, mock_process, mock_reset, mock_failed):
        run_job("db-url", self.JOB, max_retries=3)
        mock_reset.assert_not_called()
        mock_failed.assert_not_called()

    @patch("exporter.main.mark_failed")
    @patch("exporter.main.reset_for_retry")
    @patch("exporter.main.process_job")
    def test_failure_is_retried_without_failing(self, mock_process, mock_reset, mock_failed):
        mock_process.side_effect = RuntimeError("db went away")
        run_job("db-url", self.JOB, max_retries=3)
        mock_reset.assert_called_once_with("db-url", "job-1")
        mock_failed.assert_not_called()

    @patch("exporter.main.mark_failed")
    @patch("exporter.main.reset_for_retry")
    @patch("exporter.main.process_job")
    def test_last_attempt_fails_with_its_error(self, mock_process, mock_reset, mock_failed):
        error = RuntimeError("db went away")
        mock_process.side_effect = error
        run_job("db-url", {**self.JOB, "retry_count": 3}, max_retries=3)
        mock_reset.assert_not_called()
        mock_failed.assert_called_once_with("db-url", "job-1", error)

    @pytest.mark.parametrize("error", [
        PreprocessingError("Could not pivot"),
        InvalidOptionsError("To pivot to wide format we need a response_value"),
    ])
    @patch("exporter.main.mark_failed")
    @patch("exporter.main.reset_for_retry")
    @patch("exporter.main.process_job")
    def test_option_errors_fail_without_retry(self, mock_process, mock_reset, mock_failed, error):
        mock_process.side_effect = error
        run_job("db-url", self.JOB, max_retries=3)
        mock_reset.assert_not_called()
        mock_failed.assert_called_once_with("db-url", "job-1", error)


class TestHeartbeat:
    @patch("exporter.main.execute")
    def test_refreshes_the_lock_of_a_running_job_only(self, mock_execute):
        heartbeat("db-url", "job-1")
        sql, = mock_execute.call_args.args[1:]
        assert "SET locked_at = NOW()" in sql
        assert "status NOT IN ('Requested', 'Finished', 'Failed')" in sql
        assert mock_execute.call_args.kwargs["vals"] == ("job-1",)

    @patch("exporter.main.heartbeat")
    def test_beats_while_the_block_runs_and_stops_after(self, mock_heartbeat):
        beats = threading.Semaphore(0)
        mock_heartbeat.side_effect = lambda *a: beats.release()
        with heartbeating("db-url", "job-1", 0.01):
            assert beats.acquire(timeout=5) and beats.acquire(timeout=5)
        n = mock_heartbeat.call_count
        threading.Event().wait(0.05)
        assert mock_heartbeat.call_count == n
        mock_heartbeat.assert_called_with("db-url", "job-1")

    @patch("exporter.main.heartbeat")
    def test_a_failed_heartbeat_does_not_stop_the_next(self, mock_heartbeat):
        beats = threading.Semaphore(0)

        def flaky(*a):
            beats.release()
            raise RuntimeError("db went away")
        mock_heartbeat.side_effect = flaky
        with heartbeating("db-url", "job-1", 0.01):
            assert beats.acquire(timeout=5) and beats.acquire(timeout=5)

    @patch("exporter.main.heartbeat")
    def test_errors_in_the_block_propagate(self, mock_heartbeat):
        with pytest.raises(ValueError):
            with heartbeating("db-url", "job-1", 60):
                raise ValueError("export failed")

    @patch("exporter.main.mark_failed")
    @patch("exporter.main.reset_for_retry")
    @patch("exporter.main.heartbeat")
    @patch("exporter.main.process_job")
    def test_run_job_beats_while_processing(self, mock_process, mock_heartbeat, mock_reset, mock_failed):
        beat = threading.Event()
        mock_heartbeat.side_effect = lambda *a: beat.set()
        mock_process.side_effect = lambda *a: beat.wait(timeout=5)
        run_job("db-url", TestRunJob.JOB, max_retries=3, heartbeat_seconds=0.01)
        assert beat.is_set()
        mock_heartbeat.assert_called_with("db-url", "job-1")


class TestCheckTiming:
    def test_defaults_pass(self):
        check_timing(10, 60)

    def test_timeout_within_three_heartbeats_fails(self):
        with pytest.raises(ValueError, match="STUCK_TIMEOUT_MINUTES=2"):
            check_timing(2, 60)


class TestReleaseJob:
    @patch("exporter.main.execute")
    def test_requeues_without_counting_the_attempt(self, mock_execute):
        release_job("db-url", "job-1")
        sql = mock_execute.call_args.args[1]
        assert "status = 'Requested', locked_at = NULL" in sql
        assert "retry_count = GREATEST(retry_count - 1, 0)" in sql
        assert "status NOT IN ('Requested', 'Finished', 'Failed')" in sql
        assert mock_execute.call_args.kwargs["vals"] == ("job-1",)


class TestShutdown:
    def test_records_claimed_jobs_until_done(self):
        s = Shutdown()
        assert s.claim(0, lambda: {"id": "a"}) == {"id": "a"}
        assert s.claim(1, lambda: None) is None
        s.claim(2, lambda: {"id": "b"})
        s.done(0)
        assert s.begin() == ["b"]

    def test_refuses_claims_once_begun_without_asking_the_db(self):
        s = Shutdown()
        s.begin()
        claim = MagicMock()
        assert s.claim(0, claim) is None
        claim.assert_not_called()
        assert s.requested.is_set()


class TestHandleSigterm:
    @patch("exporter.main.release_job")
    def test_releases_running_jobs_then_exits(self, mock_release):
        s = Shutdown()
        s.claim(0, lambda: {"id": "a"})
        s.claim(1, lambda: {"id": "b"})
        exit = MagicMock()
        handle_sigterm("db-url", s, exit=exit)
        assert mock_release.call_args_list == [call("db-url", "a"), call("db-url", "b")]
        exit.assert_called_once_with(0)
        assert s.requested.is_set()

    @patch("exporter.main.release_job")
    def test_a_failed_release_does_not_stop_the_others_or_the_exit(self, mock_release):
        mock_release.side_effect = [RuntimeError("db went away"), None]
        s = Shutdown()
        s.claim(0, lambda: {"id": "a"})
        s.claim(1, lambda: {"id": "b"})
        exit = MagicMock()
        handle_sigterm("db-url", s, exit=exit)
        assert mock_release.call_count == 2
        exit.assert_called_once_with(0)


class TestWorkerLoop:
    @patch("exporter.main.run_job")
    @patch("exporter.main.claim_job")
    def test_runs_claimed_jobs_and_stops_claiming_on_shutdown(self, mock_claim, mock_run):
        s = Shutdown()
        job = {"id": "a", "retry_count": 1}
        mock_claim.side_effect = [job, None]

        def run(*a, **k):
            assert s.begin() == ["a"]
        mock_run.side_effect = run

        worker_loop(0, "db-url", 3, 10, 0.01, s)

        mock_run.assert_called_once()
        assert mock_claim.call_count == 1
        assert s.begin() == []

    @patch("exporter.main.claim_job")
    def test_exits_at_once_when_shutdown_was_requested(self, mock_claim):
        s = Shutdown()
        s.begin()
        worker_loop(0, "db-url", 3, 10, 60, s)
        mock_claim.assert_not_called()

    @patch("exporter.main.claim_job")
    def test_shutdown_interrupts_the_poll_sleep(self, mock_claim):
        s = Shutdown()
        mock_claim.return_value = None
        t = threading.Thread(target=worker_loop, args=(0, "db-url", 3, 10, 3600, s))
        t.start()
        while mock_claim.call_count == 0:
            threading.Event().wait(0.01)
        s.begin()
        t.join(timeout=5)
        assert not t.is_alive()
