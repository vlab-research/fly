import os
import unittest
from unittest import mock
from unittest.mock import Mock

import pandas as pd
import pytest
from google.cloud import storage

from exporter.storage import *


class TestStorageBackends(unittest.TestCase):
    def test_google_storage_fails_when_env_not_set(self):
        with pytest.raises(ValueError):
            GoogleStorageBackend(file_path="test")


#    @mock.patch.object(storage, 'Client', Mock())
#    def test_google_storage_save_csv(self):
#        os.environ["GOOGLE_STORAGE_BUCKET"] = "test"
#        df = pd.DataFrame({'foo': ['1', '2'], 'bar': [1, 2]})
#        storage.Client.get_bucket.return_value = Mock()
#        storage.Client.get_bucket.blob = Mock()
#        storage.Client.get_bucket.blob.upload_from_string = Mock()
#        backend = GoogleStorageBackend(file_path="test")
#        backend.save(df)


class TestExportCompression:
    def test_open_export_file_writes_gzip_that_round_trips_text(self):
        import gzip
        from exporter.exporter import open_export_file

        fh = open_export_file("wt")
        path = fh.name
        try:
            fh.write("a,b\n1,é\n")
            fh.close()
            assert path.endswith(".csv.gz")
            with open(path, "rb") as raw:
                assert raw.read(2) == b"\x1f\x8b"
            with gzip.open(path, "rt", encoding="utf-8") as f:
                assert f.read() == "a,b\n1,é\n"
        finally:
            os.unlink(path)

    def test_open_export_file_binary_mode(self):
        import gzip
        from exporter.exporter import open_export_file

        fh = open_export_file("wb")
        path = fh.name
        try:
            fh.write(b"x,y\n1,2\n")
            fh.close()
            with gzip.open(path, "rb") as f:
                assert f.read() == b"x,y\n1,2\n"
        finally:
            os.unlink(path)

    def test_s3_upload_is_gzip_content_type(self):
        backend = S3StorageBackend(
            file_path="exports/x/a.csv.gz", bucket_name="b", host="h",
            access_key="k", secret_key="s", ssl_enabled="false",
        )
        client = Mock()
        with mock.patch.object(S3StorageBackend, "_ensure_client", return_value=client):
            backend.save_file("/tmp/whatever")
        kwargs = client.fput_object.call_args.kwargs
        assert kwargs["content_type"] == "application/gzip"
        assert kwargs["object_name"].endswith(".csv.gz")

    def test_lifecycle_expires_exports_after_two_days(self):
        backend = S3StorageBackend(
            file_path="exports/x/a.csv.gz", bucket_name="b", host="h",
            access_key="k", secret_key="s", ssl_enabled="false",
        )
        client = Mock()
        backend._ensure_lifecycle(client)
        bucket, config = client.set_bucket_lifecycle.call_args.args
        (rule,) = config.rules
        assert rule.rule_id == "expire-exports-2d"
        assert rule.expiration.days == 2
        assert rule.abort_incomplete_multipart_upload.days_after_initiation == 1
        assert rule.rule_filter.prefix == "exports/"
