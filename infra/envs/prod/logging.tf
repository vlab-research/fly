# Container logs are kept by Loki (devops/LOGGING.md). Cloud Logging bills
# ingestion per GiB whatever the bucket's retention, so ingesting them a second
# time into the 3-day _Default bucket costs ~$300/month and keeps nothing.
# GKE system logs and the audit logs (_Required bucket) are not affected.
resource "google_logging_project_exclusion" "k8s_container" {
  name        = "k8s-container-logs-in-loki"
  project     = var.gcp_project
  description = "Workload logs live in Loki; see devops/LOGGING.md"
  filter      = "resource.type=\"k8s_container\""
}
