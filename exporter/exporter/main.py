import os
import signal
import threading
import time
from contextlib import contextmanager
from datetime import datetime, timedelta

from dotenv import load_dotenv
from pydantic import BaseModel

from .exporter import (
    NON_RETRYABLE_ERRORS,
    ExportOptions,
    export_chat_log,
    export_data,
    export_full_messages,
)
from .db import query, execute
from .log import log, install as install_logging

load_dotenv()

DATABASE_URL = os.getenv("DATABASE_URL")
POLL_INTERVAL_SECONDS = int(os.getenv("POLL_INTERVAL_SECONDS", "5"))
MAX_EXPORT_RETRIES = int(os.getenv("MAX_EXPORT_RETRIES", "3"))
# A running job refreshes locked_at every HEARTBEAT_SECONDS, so one whose lock is
# older than STUCK_TIMEOUT_MINUTES has lost its worker (e.g. the pod was
# OOMKilled) and is handed to another, however long the export itself takes.
STUCK_TIMEOUT_MINUTES = int(os.getenv("STUCK_TIMEOUT_MINUTES", "10"))
HEARTBEAT_SECONDS = int(os.getenv("HEARTBEAT_SECONDS", "60"))
WORKER_THREADS = int(os.getenv("WORKER_THREADS", "4"))


class ChatLogExportOptions(BaseModel):
    include_raw_payload: bool = False
    include_metadata: bool = False


class FullMessagesExportOptions(BaseModel):
    event_groups: list[str] = [
        "conversation", "referrals", "bails", "payments",
        "external_tracking", "retries", "system", "other",
    ]
    include_raw_json: bool = False
    start_time: datetime | None = None
    end_time: datetime | None = None


def claim_job(cnf, max_retries, stuck_timeout_minutes):
    """
    Atomically claim one Requested job for processing.

    First resets any stale Processing jobs (pod crashed mid-export) back to
    Requested so they get retried. Then does a two-step guarded claim:
    SELECT a candidate, then UPDATE only if it's still Requested — safe for
    concurrent workers since only one UPDATE will succeed per job_id.

    Returns the claimed row dict, or None if no work is available. Claiming
    removes metadata.error, left by an earlier failure of a job requested
    again. If retry_count exceeds max_retries after claiming, marks the job
    Failed and returns None.
    """
    # Reset stale in-flight jobs (any worker-managed status with an old lock).
    # Idempotent — safe for all threads to run on every poll.
    execute(cnf, """
        UPDATE export_status
        SET status = 'Requested', locked_at = NULL
        WHERE status NOT IN ('Requested', 'Finished', 'Failed')
          AND locked_at IS NOT NULL
          AND locked_at < NOW() - %s
    """, vals=(timedelta(minutes=stuck_timeout_minutes),))

    # Step 1: find a candidate
    rows = list(query(cnf, """
        SELECT id FROM export_status
        WHERE status = 'Requested'
        ORDER BY updated ASC
        LIMIT 1
    """))
    if not rows:
        return None
    job_id = rows[0][0]

    # Step 2: guarded UPDATE — concurrent workers safely lose the race
    rows = list(query(cnf, """
        UPDATE export_status
        SET status = 'Processing', locked_at = NOW(), retry_count = retry_count + 1,
            metadata = metadata - 'error'
        WHERE id = %s AND status = 'Requested'
        RETURNING id, user_id, survey_id, source, options, retry_count
    """, vals=(job_id,), as_dict=True))

    if not rows:
        return None

    job = rows[0]

    if job['retry_count'] > max_retries:
        mark_failed(cnf, job['id'], f"export did not finish in {max_retries} attempts")
        log.error("export exceeded max retries, marked Failed", extra={"export_id": job['id'], "max_retries": max_retries})
        return None

    return job


def heartbeat(cnf, export_id):
    """Marks a running job's lock as fresh, so it is not reset as stuck."""
    execute(cnf, """
        UPDATE export_status SET locked_at = NOW()
        WHERE id = %s AND status NOT IN ('Requested', 'Finished', 'Failed')
    """, vals=(export_id,))


@contextmanager
def heartbeating(cnf, export_id, interval):
    """
    Calls heartbeat() every `interval` seconds, from its own thread, while the
    block runs. A failed heartbeat is logged and the next one tried: the export
    must not fail over it, and if they keep failing the job is reset as stuck.
    """
    stop = threading.Event()

    def beat():
        while not stop.wait(interval):
            try:
                heartbeat(cnf, export_id)
            except Exception as e:
                log.warning("export heartbeat failed", extra={"export_id": export_id, "err": e})

    t = threading.Thread(target=beat, daemon=True, name=f"heartbeat-{export_id}")
    t.start()
    try:
        yield
    finally:
        stop.set()
        t.join()


def release_job(cnf, export_id):
    """
    Hands a job this process can no longer finish back to the queue, without
    counting the attempt: being shut down is not the export's failure.
    """
    execute(cnf, """
        UPDATE export_status
        SET status = 'Requested', locked_at = NULL, retry_count = GREATEST(retry_count - 1, 0)
        WHERE id = %s AND status NOT IN ('Requested', 'Finished', 'Failed')
    """, vals=(export_id,))


def reset_for_retry(cnf, export_id):
    execute(cnf, """
        UPDATE export_status SET status = 'Requested', locked_at = NULL WHERE id = %s
    """, vals=(export_id,))


def mark_failed(cnf, export_id, error):
    execute(cnf, """
        UPDATE export_status
        SET status = 'Failed', locked_at = NULL,
            metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('error', %s::STRING)
        WHERE id = %s
    """, vals=(str(error)[:500], export_id))


def process_job(cnf, job):
    export_id = str(job['id'])
    user = job['user_id']
    survey = job['survey_id']
    source = job['source']
    options_dict = job['options'] or {}

    log.info("processing export", extra={"export_id": export_id, "source": source, "survey": survey})

    if source == 'chat_log':
        opts = ChatLogExportOptions(**options_dict)
        export_chat_log(cnf, export_id, user, survey, opts)
    elif source == 'full_messages':
        opts = FullMessagesExportOptions(**options_dict)
        export_full_messages(cnf, export_id, user, survey, opts)
    else:
        opts = ExportOptions(**options_dict)
        export_data(cnf, export_id, user, survey, opts)


def run_job(cnf, job, max_retries, worker="", heartbeat_seconds=HEARTBEAT_SECONDS):
    """
    Process a claimed job. If it fails, put it back for another attempt unless
    that was its last or the error would recur on every attempt; only then is
    it Failed, with the error in metadata.
    """
    try:
        with heartbeating(cnf, job['id'], heartbeat_seconds):
            process_job(cnf, job)
    except NON_RETRYABLE_ERRORS as e:
        log.error("export failed, not retrying", extra={"export_id": job['id'], "worker": worker.strip()}, exc_info=True)
        mark_failed(cnf, job['id'], e)
    except BaseException as e:
        log.error("export failed", extra={"export_id": job['id'], "worker": worker.strip(), "attempt": job['retry_count']}, exc_info=True)
        if job['retry_count'] < max_retries:
            reset_for_retry(cnf, job['id'])
        else:
            mark_failed(cnf, job['id'], e)


class Shutdown:
    """
    Whether this process is shutting down, and which job each worker is
    running. Claiming a job and recording it happen under one lock with the
    shutdown check, so every job is either refused or seen by begin().
    """

    def __init__(self):
        self.requested = threading.Event()
        self._lock = threading.Lock()
        self._running = {}

    def claim(self, worker_id, claim):
        with self._lock:
            if self.requested.is_set():
                return None
            job = claim()
            if job is not None:
                self._running[worker_id] = job['id']
            return job

    def done(self, worker_id):
        with self._lock:
            self._running.pop(worker_id, None)

    def begin(self):
        """Refuses every later claim. Returns the ids of the jobs in flight."""
        with self._lock:
            self.requested.set()
            return list(self._running.values())


def handle_sigterm(cnf, shutdown, exit=os._exit):
    """
    Releases the jobs in flight and exits at once. Kubernetes kills the pod
    30 s after SIGTERM, mid-export, so finishing is not an option; released,
    a job goes to another pod on its next poll instead of waiting out
    STUCK_TIMEOUT_MINUTES.
    """
    jobs = shutdown.begin()
    log.info("SIGTERM: releasing running exports and exiting", extra={"running": len(jobs)})
    for export_id in jobs:
        try:
            release_job(cnf, export_id)
        except Exception as e:
            log.error("could not release export, it will be reset as stuck", extra={"export_id": export_id}, exc_info=True)
    exit(0)


def worker_loop(thread_id, database_url, max_retries, stuck_timeout_minutes, poll_interval,
                shutdown):
    log.info("worker started", extra={"worker": thread_id})
    while not shutdown.requested.is_set():
        try:
            job = shutdown.claim(
                thread_id, lambda: claim_job(database_url, max_retries, stuck_timeout_minutes)
            )
            if job is None:
                shutdown.requested.wait(poll_interval)
                continue
            try:
                run_job(database_url, job, max_retries, worker=f"worker {thread_id} ")
            finally:
                shutdown.done(thread_id)
        except BaseException as e:
            log.error("worker unexpected error", extra={"worker": thread_id}, exc_info=True)
            shutdown.requested.wait(poll_interval)


def check_timing(stuck_timeout_minutes, heartbeat_seconds):
    """
    Fails fast on a stuck timeout that a live job's heartbeats can't stay
    ahead of: every long export would be reset and run twice.
    """
    if stuck_timeout_minutes * 60 < 3 * heartbeat_seconds:
        raise ValueError(
            f"STUCK_TIMEOUT_MINUTES={stuck_timeout_minutes} must be at least three "
            f"heartbeats (HEARTBEAT_SECONDS={heartbeat_seconds})"
        )


def app():
    install_logging()
    check_timing(STUCK_TIMEOUT_MINUTES, HEARTBEAT_SECONDS)
    log.info("starting export worker threads", extra={"threads": WORKER_THREADS, "poll_seconds": POLL_INTERVAL_SECONDS, "max_retries": MAX_EXPORT_RETRIES})
    shutdown = Shutdown()
    # The handler runs on this, the main thread, between its sleeps.
    signal.signal(signal.SIGTERM, lambda *_: handle_sigterm(DATABASE_URL, shutdown))

    def start_worker(i):
        t = threading.Thread(
            target=worker_loop,
            args=(i, DATABASE_URL, MAX_EXPORT_RETRIES, STUCK_TIMEOUT_MINUTES, POLL_INTERVAL_SECONDS,
                  shutdown),
            daemon=True,
            name=f"export-worker-{i}",
        )
        t.start()
        return t

    threads = [start_worker(i) for i in range(WORKER_THREADS)]

    while True:
        for i, t in enumerate(threads):
            if not t.is_alive():
                log.warning("worker died unexpectedly, restarting", extra={"worker": i})
                threads[i] = start_worker(i)
        time.sleep(30)


if __name__ == "__main__":
    app()
