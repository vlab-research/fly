# Long-term copy of the project's audit logs. The _Required log bucket keeps
# them for 400 days, free and queryable; this archive keeps them for 3 years
# for certification evidence. See documentation/audit-logs.md.

variable "audit_retention_days" {
  type    = number
  default = 1095
}

resource "google_storage_bucket" "audit_logs" {
  name                        = "vlab-research-audit-logs"
  project                     = var.gcp_project
  location                    = var.gcp_region
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"

  # Deletion before the retention age is refused. Unlocked, so it can still be
  # shortened or removed; locking it is permanent and is a separate decision.
  retention_policy {
    retention_period = var.audit_retention_days * 86400
  }

  # Anything recent is read from _Required, so the archive goes cold early.
  lifecycle_rule {
    action {
      type          = "SetStorageClass"
      storage_class = "ARCHIVE"
    }
    condition {
      age = 30
    }
  }

  lifecycle_rule {
    action {
      type = "Delete"
    }
    condition {
      age = var.audit_retention_days
    }
  }

  lifecycle {
    prevent_destroy = true
  }
}

# Lease renewals are most of the Kubernetes audit volume and record nothing
# anyone did: every controller rewrites its leader-election lease every few
# seconds.
resource "google_logging_project_sink" "audit_archive" {
  name                   = "audit-logs-archive"
  project                = var.gcp_project
  destination            = "storage.googleapis.com/${google_storage_bucket.audit_logs.name}"
  unique_writer_identity = true

  filter = <<-EOT
    (LOG_ID("cloudaudit.googleapis.com/activity") OR
     LOG_ID("cloudaudit.googleapis.com/system_event") OR
     LOG_ID("cloudaudit.googleapis.com/policy") OR
     LOG_ID("cloudaudit.googleapis.com/data_access") OR
     LOG_ID("cloudaudit.googleapis.com/access_transparency"))
    AND NOT protoPayload.methodName="io.k8s.coordination.v1.leases.update"
  EOT
}

resource "google_storage_bucket_iam_member" "audit_archive_writer" {
  bucket = google_storage_bucket.audit_logs.name
  role   = "roles/storage.objectCreator"
  member = google_logging_project_sink.audit_archive.writer_identity
}

output "audit_logs_bucket" {
  value = "gs://${google_storage_bucket.audit_logs.name}"
}
