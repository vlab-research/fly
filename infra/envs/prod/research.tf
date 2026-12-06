# Old research datasets that nothing reads any more. They are kept, in Archive
# storage, because deleting them is irreversible and Archive costs ~$3/month
# for all of them. See documentation/research-buckets.md before reading from
# them: retrieval is billed per GiB.
#
# Location and uniform access are the buckets' existing settings; changing
# either would replace the bucket.

locals {
  research_buckets = {
    "agrius-outputs"                     = { location = "EUROPE-WEST1", uniform = false }
    "agrius-trolls"                      = { location = "EUROPE-WEST1", uniform = false }
    "agrius-tweethouse"                  = { location = "EU", uniform = true }
    "agrius-tweethouse-test"             = { location = "EU", uniform = true }
    "bgse-datawarehousing-random-tweets" = { location = "EUROPE-WEST1", uniform = true }
    "bgse-datawarehousing-trump-tweets"  = { location = "EUROPE-WEST1", uniform = true }
    "bgse-datawarehousing-tweet-sample"  = { location = "EUROPE-WEST1", uniform = true }
    "corona-tweets-beaststore"           = { location = "EUROPE-WEST1", uniform = true }
    "corona-tweets-datalake"             = { location = "EUROPE-WEST1", uniform = true }
    "corona-tweets-warehouse"            = { location = "EUROPE-WEST1", uniform = true }
    "indeed-scrapes"                     = { location = "EUROPE-WEST1", uniform = false }
    "nandan-tweets-datalake"             = { location = "EUROPE-WEST1", uniform = true }
    "nandan-tweets-warehouse"            = { location = "EUROPE-WEST1", uniform = true }
  }
}

import {
  for_each = local.research_buckets
  to       = google_storage_bucket.research[each.key]
  id       = "${var.gcp_project}/${each.key}"
}

resource "google_storage_bucket" "research" {
  for_each = local.research_buckets

  name                        = each.key
  project                     = var.gcp_project
  location                    = each.value.location
  uniform_bucket_level_access = each.value.uniform
  storage_class               = "ARCHIVE"

  # The bucket's default class applies only to new objects; this moves the
  # existing ones.
  lifecycle_rule {
    action {
      type          = "SetStorageClass"
      storage_class = "ARCHIVE"
    }
    condition {
      # GCS rejects REGIONAL in a multi-region bucket's rule and MULTI_REGIONAL
      # in a regional one's.
      matches_storage_class = concat(
        [each.value.location == "EU" ? "MULTI_REGIONAL" : "REGIONAL"],
        ["STANDARD", "NEARLINE", "COLDLINE", "DURABLE_REDUCED_AVAILABILITY"],
      )
    }
  }

  lifecycle {
    prevent_destroy = true
  }
}
