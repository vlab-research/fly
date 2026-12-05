#!/usr/bin/env bash
# Keeps the kubelet's unauthenticated read-only port (10255) off on the toixo
# cluster: on the existing node pool, and in the cluster default that new node
# pools inherit. Metrics are scraped over the authenticated port 10250, so
# nothing depends on 10255.
#
# Idempotent. The node-pool update can recreate nodes one at a time using the
# pool's surge settings (maxSurge 1), so run it in a quiet window.
#
# Usage: devops/gke/kubelet-readonly-port.sh [--dry-run]
set -euo pipefail

PROJECT=toixotoixo
ZONE=europe-west1-b
CLUSTER=toixo
POOL=bigpool

DRY=${1:-}

show() {
  echo "cluster default:"
  gcloud container clusters describe "$CLUSTER" --zone "$ZONE" --project "$PROJECT" \
    --format='value(nodePoolDefaults.nodeConfigDefaults.nodeKubeletConfig.insecureKubeletReadonlyPortEnabled)'
  echo "node pool $POOL:"
  gcloud container node-pools describe "$POOL" --cluster "$CLUSTER" --zone "$ZONE" --project "$PROJECT" \
    --format='value(config.kubeletConfig.insecureKubeletReadonlyPortEnabled)'
}

echo "== before"; show

cmds=(
  "gcloud container clusters update $CLUSTER --zone $ZONE --project $PROJECT --no-enable-insecure-kubelet-readonly-port --quiet"
  "gcloud container node-pools update $POOL --cluster $CLUSTER --zone $ZONE --project $PROJECT --no-enable-insecure-kubelet-readonly-port --quiet"
)

for c in "${cmds[@]}"; do
  echo "+ $c"
  [[ "$DRY" == "--dry-run" ]] || eval "$c"
done

echo "== after"; show
