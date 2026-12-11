import json
import logging

from exporter.log import JsonFormatter, NEVER_LOG


def make_logger(stream_lines):
    class Handler(logging.Handler):
        def emit(self, record):
            stream_lines.append(self.format(record))

    logger = logging.Logger("exporter-test")
    handler = Handler()
    handler.setFormatter(JsonFormatter())
    logger.addHandler(handler)
    logger.setLevel(logging.DEBUG)
    return logger


def test_line_shape_and_extra_fields():
    lines = []
    make_logger(lines).info("processing export", extra={"export_id": "e1", "survey": "s", "count": 3})
    assert len(lines) == 1 and "\n" not in lines[0]
    line = json.loads(lines[0])
    assert line["msg"] == "processing export"
    assert line["service"] == "exporter"
    assert line["level"] == "info"
    assert line["export_id"] == "e1" and line["survey"] == "s" and line["count"] == 3
    assert line["ts"].endswith("Z") and len(line["ts"]) == len("2026-01-01T00:00:00.000Z")


def test_levels_are_normalized():
    lines = []
    logger = make_logger(lines)
    logger.warning("w")
    logger.critical("c")
    logger.debug("d")
    assert [json.loads(l)["level"] for l in lines] == ["warn", "error", "debug"]


def test_exception_goes_to_one_line_err_and_stack():
    lines = []
    logger = make_logger(lines)
    try:
        detail = "second line " + "with detail"
        raise ValueError("first line\n" + detail)
    except ValueError:
        logger.error("export failed", extra={"export_id": "e1"}, exc_info=True)

    assert len(lines) == 1 and "\n" not in lines[0]
    line = json.loads(lines[0])
    assert line["err"] == "first line"
    assert line["stack"].startswith("ValueError: first line")
    assert "second line" not in line["stack"]
    assert "test_log.py" in line["stack"]


def test_never_log_keys_are_dropped():
    lines = []
    secret = "+2348099988877"
    # `message` is reserved by logging itself, so it can never arrive via extra=.
    extra = {k: secret for k in NEVER_LOG if k != "message"}
    extra["export_id"] = "e1"
    make_logger(lines).info("x", extra=extra)
    line = json.loads(lines[0])
    for key in NEVER_LOG:
        assert key not in line
    assert secret not in lines[0]
    assert line["export_id"] == "e1"


def test_message_formatted_args_stay_in_msg_only():
    lines = []
    make_logger(lines).info("done %s", "ok")
    assert json.loads(lines[0])["msg"] == "done ok"
