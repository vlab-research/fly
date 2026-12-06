# Research Buckets

Thirteen buckets in project `toixotoixo` hold old research datasets: Twitter
collections (`agrius-*`, `bgse-datawarehousing-*`, `corona-tweets-*`,
`nandan-tweets-*`) and `indeed-scrapes`. Nothing in Fly or vlab reads or writes
them. Together they hold about 1.4 TiB in about 67,000 objects.

They are kept, not deleted, in **Archive** storage, which costs about $3/month
for all of them. The list, and their settings, are in
`infra/envs/prod/research.tf`.

## How they are kept

- The default storage class of every bucket is `ARCHIVE`, so anything new is
  written to Archive.
- A lifecycle rule moves every object in any other class to Archive. GCS runs
  lifecycle rules about once a day, so a new non-Archive object is moved within
  a day or two.
- `prevent_destroy` is set, so Terraform cannot delete them.

## Before reading from them

Archive storage is cheap to keep and expensive to touch:

| Action | Cost |
|---|---|
| Keeping data | ~$0.0012/GiB-month (europe-west1), ~$0.0024 (EU multi-region) |
| Reading data back | $0.05/GiB retrieval, plus normal egress |
| Deleting or rewriting an object less than 365 days after it entered Archive | The rest of its 365 days of storage |

Reading all 1.4 TiB once would cost about $70 in retrieval alone. Copy out only
the prefix you need. Reads are not slower than from Standard storage.

## Deleting them

Deleting a bucket means removing it from `local.research_buckets`, removing
`prevent_destroy`, emptying it, and applying. Objects that have been in Archive
less than 365 days are billed for the remainder when deleted.
