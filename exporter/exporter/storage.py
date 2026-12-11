import os
from datetime import timedelta
from typing import Optional

from google.cloud import storage
from minio import Minio
from minio.commonconfig import ENABLED, Filter
from minio.lifecycleconfig import (
    AbortIncompleteMultipartUpload,
    Expiration,
    LifecycleConfig,
    Rule,
)
from pydantic import BaseSettings, Field, ValidationError, validator

from .log import log

# Exports are gzip files, served as such: no Content-Encoding header, so every
# client receives the .gz bytes rather than some of them decompressing it.
EXPORT_CONTENT_TYPE = "application/gzip"


def get_storage_backend(file_path, **kwargs):
    """
    used to initialize the configured storage backend
    """
    backend_map = {"google": GoogleStorageBackend, "s3": S3StorageBackend}
    backend = backend_map.get(os.getenv("STORAGE_BACKEND"), BaseStorageBackend)
    return backend(file_path=file_path, **kwargs)


class BaseStorageBackend(BaseSettings):
    """
    Base Class for Storage Backend - used for development only
    """

    file_path: str

    class Config:
        env_prefix = ""
        case_sensitive = False

    def __init__(self, **data):
        super().__init__(**data)

    def save_file(self, path: str):
        log.info("storage save_file", extra={"path": path})

    def generate_link(self):
        return "Base backend fake link"


class GoogleStorageBackend(BaseStorageBackend):
    """
    Storage Backend for Google Cloud Storage
    """

    bucket_name: str = Field(..., env="GOOGLE_STORAGE_BUCKET")

    def save_file(self, path: str):
        client = storage.Client()
        bucket = client.get_bucket(self.bucket_name)
        bucket.blob(self.file_path).upload_from_filename(
            path, content_type=EXPORT_CONTENT_TYPE
        )


class S3StorageBackend(BaseStorageBackend):
    bucket_name: str = Field(..., env="S3_BUCKET_NAME")
    host: str = Field(..., env="S3_HOST")
    access_key: str = Field(..., env="S3_ACCESS_KEY")
    secret_key: str = Field(..., env="S3_SECRET_KEY")
    ssl_enabled: Optional[str] = Field(..., env="S3_SSL_ENABLED")

    def get_client(self):
        return Minio(
            endpoint=self.host,
            access_key=self.access_key,
            secret_key=self.secret_key,
            secure=self.ssl_enabled,
        )

    def _ensure_client(self):
        if str(self.ssl_enabled).upper() == "FALSE":
            self.ssl_enabled = False
        else:
            self.ssl_enabled = True

        client = self.get_client()

        found = client.bucket_exists(self.bucket_name)
        if not found:
            client.make_bucket(self.bucket_name)

        self._ensure_lifecycle(client)

        return client

    def _ensure_lifecycle(self, client):
        """Declaratively (re)apply the temp-storage expiry policy on exports/.

        Export objects are transient: the presigned download link expires after
        24 hours (see generate_link), but the objects themselves are never
        deleted by the app. Without expiry they accumulate forever and fill the
        MinIO volume. This lifecycle rule deletes exports/ objects 2 days after
        creation, so they outlive the 24-hour link, and aborts abandoned
        multipart uploads 1 day after initiation,
        so cleanup is enforced server-side by MinIO rather than by any manual or
        cron step. set_bucket_lifecycle is idempotent, so re-applying on every
        call is safe. Best-effort: a lifecycle API error is logged but never
        fails an export.
        """
        config = LifecycleConfig(
            [
                Rule(
                    ENABLED,
                    rule_id="expire-exports-2d",
                    rule_filter=Filter(prefix="exports/"),
                    expiration=Expiration(days=2),
                    abort_incomplete_multipart_upload=AbortIncompleteMultipartUpload(
                        days_after_initiation=1
                    ),
                )
            ]
        )
        try:
            client.set_bucket_lifecycle(self.bucket_name, config)
        except Exception as e:
            log.warning("could not apply exports lifecycle policy", extra={"err": e})

    def save_file(self, path: str):
        client = self._ensure_client()

        client.fput_object(
            bucket_name=self.bucket_name,
            object_name=self.file_path,
            file_path=path,
            content_type=EXPORT_CONTENT_TYPE,
        )

    def generate_link(self):
        client = self.get_client()

        return client.get_presigned_url(
            "GET",
            bucket_name=self.bucket_name,
            object_name=self.file_path,
            expires=timedelta(hours=24),
        )
