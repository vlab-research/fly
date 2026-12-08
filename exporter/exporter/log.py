import json
import logging
import os
import sys
import traceback
from datetime import datetime, timezone

APP_NAME = os.getenv('APP_NAME', 'exporter')
SERVICE = 'exporter'

# Keys that hold participant data or message payloads. They are dropped from
# every line, so a call site that passes one in `extra=` by mistake cannot
# leak it. See exporter/README.md, "Logging".
NEVER_LOG = frozenset(['md', 'qa', 'state_json', 'newState', 'responses', 'text', 'body', 'message'])

LEVELS = {
    'DEBUG': 'debug',
    'INFO': 'info',
    'WARNING': 'warn',
    'ERROR': 'error',
    'CRITICAL': 'error',
}

ERR_MAX = 300

# Attributes every LogRecord carries; anything else came from `extra=`.
_STANDARD = frozenset(
    logging.LogRecord('', 0, '', 0, '', (), None).__dict__.keys()
) | {'message', 'asctime', 'taskName'}


def one_line(message):
    first = str(message if message is not None else '').split('\n')[0]
    return first if len(first) <= ERR_MAX else first[:ERR_MAX] + '…'


def _stack(exc_info):
    """The frames, headed by the exception type and the first line of its
    message, so a multi-line message never reaches the line."""
    etype, value, tb = exc_info
    frames = ''.join(traceback.format_list(traceback.extract_tb(tb))).rstrip('\n')
    head = f"{etype.__name__}: {one_line(value)}"
    return f"{head}\n{frames}" if frames else head


def _ts(created):
    return datetime.fromtimestamp(created, tz=timezone.utc).strftime('%Y-%m-%dT%H:%M:%S.%f')[:-3] + 'Z'


class JsonFormatter(logging.Formatter):
    """One JSON object per record, on one physical line."""

    def format(self, record):
        line = {
            'ts': _ts(record.created),
            'level': LEVELS.get(record.levelname, record.levelname.lower()),
            'service': SERVICE,
            'msg': record.getMessage(),
        }
        for key, value in record.__dict__.items():
            if key in _STANDARD or key in NEVER_LOG or key in line or key.startswith('_'):
                continue
            line[key] = value

        if record.exc_info and record.exc_info[0] is not None:
            line['err'] = one_line(record.exc_info[1])
            line['stack'] = _stack(record.exc_info)
        elif 'err' in line:
            line['err'] = one_line(line['err'])

        return json.dumps(line, default=str, ensure_ascii=False)


def install(level=None):
    """Replaces the root handlers with one JSON handler on stdout."""
    handler = logging.StreamHandler(sys.stdout)
    handler.setFormatter(JsonFormatter())
    logging.basicConfig(
        level=(level or os.getenv('LOG_LEVEL', 'INFO')).upper(),
        handlers=[handler],
        force=True,
    )


log = logging.getLogger(APP_NAME)
