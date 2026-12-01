#!/usr/bin/env bash

set -euo pipefail

# Colors for output
RED='\033[0;31m'
YELLOW='\033[1;33m'
GREEN='\033[0;32m'
CYAN='\033[0;36m'
NC='\033[0m' # No Color

# Production database details
NAMESPACE="vprod"
DB_HOST="gbv-cockroachdb-public"
DB_NAME="chatroach"

# Function to print colored output
error() {
    echo -e "${RED}ERROR: $1${NC}" >&2
}

warning() {
    echo -e "${YELLOW}WARNING: $1${NC}" >&2
}

info() {
    echo -e "${CYAN}INFO: $1${NC}"
}

success() {
    echo -e "${GREEN}SUCCESS: $1${NC}"
}

# Function to display usage
usage() {
    cat << EOF
Usage: $(basename "$0") <migration-file.sql>

Run a SQL migration against the production CockroachDB database.

Arguments:
    migration-file.sql    Path to the SQL migration file to execute

Options:
    -h, --help           Show this help message

Example:
    $(basename "$0") migrations/07-timeout-date-validation.sql

IMPORTANT: This script will execute SQL against the PRODUCTION database.
           Always review your migration carefully before running it.

EOF
    exit 0
}

# Check for help flag
if [[ "${1:-}" == "-h" ]] || [[ "${1:-}" == "--help" ]]; then
    usage
fi

# Validate arguments
if [[ $# -eq 0 ]]; then
    error "No migration file specified"
    echo ""
    usage
fi

MIGRATION_FILE="$1"

# Validate file exists
if [[ ! -f "$MIGRATION_FILE" ]]; then
    error "Migration file does not exist: $MIGRATION_FILE"
    exit 1
fi

# Validate file is readable
if [[ ! -r "$MIGRATION_FILE" ]]; then
    error "Migration file is not readable: $MIGRATION_FILE"
    exit 1
fi

# Validate file is not empty
if [[ ! -s "$MIGRATION_FILE" ]]; then
    error "Migration file is empty: $MIGRATION_FILE"
    exit 1
fi

# Check kubectl is available
if ! command -v kubectl &> /dev/null; then
    error "kubectl is not installed or not in PATH"
    exit 1
fi

# Check kubectl can connect to cluster
if ! kubectl cluster-info &> /dev/null; then
    error "Cannot connect to Kubernetes cluster. Check your kubectl configuration."
    exit 1
fi

# Check namespace exists
if ! kubectl get namespace "$NAMESPACE" &> /dev/null; then
    error "Namespace '$NAMESPACE' does not exist in the current cluster"
    exit 1
fi

# Display migration details
echo ""
echo "=========================================="
echo "  PRODUCTION MIGRATION CONFIRMATION"
echo "=========================================="
echo ""
info "Migration File: $(basename "$MIGRATION_FILE")"
info "Full Path:      $MIGRATION_FILE"
info "Target Cluster: $(kubectl config current-context)"
info "Namespace:      $NAMESPACE"
info "Database Host:  $DB_HOST"
info "Database Name:  $DB_NAME"
echo ""
echo "------------------------------------------"
echo "SQL Preview (first 20 lines):"
echo "------------------------------------------"
head -n 20 "$MIGRATION_FILE"
echo ""
if [[ $(wc -l < "$MIGRATION_FILE") -gt 20 ]]; then
    echo "... (file has $(wc -l < "$MIGRATION_FILE") lines total)"
    echo ""
fi
echo "=========================================="
echo ""

# Confirmation prompt
warning "You are about to run this migration against the PRODUCTION database!"
echo ""
read -r -p "Are you sure you want to proceed? (yes/no): " confirmation

case "$confirmation" in
    yes|YES|y|Y)
        info "Confirmed. Proceeding with migration..."
        ;;
    *)
        info "Migration cancelled by user."
        exit 0
        ;;
esac

echo ""
info "Executing migration..."
echo ""

# Execute the migration
if cat "$MIGRATION_FILE" | kubectl run -n "$NAMESPACE" -i --rm cockroach-client \
    --image=cockroachdb/cockroach:v24.1.28 \
    --restart=Never \
    --pod-running-timeout=5m \
    --command -- ./cockroach sql --insecure \
    --host "$DB_HOST" \
    --database "$DB_NAME"; then
    echo ""
    success "Migration completed successfully!"
    exit 0
else
    exit_code=$?
    echo ""
    error "Migration failed with exit code $exit_code"
    error "Please check the output above for details."
    exit "$exit_code"
fi
