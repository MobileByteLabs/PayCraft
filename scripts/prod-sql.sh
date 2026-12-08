#!/usr/bin/env bash
# scripts/prod-sql.sh <file.sql> | -c "<sql>" — run SQL on PRODUCTION via the Supabase Management API.
#
# Credential: vault alias framework-supabase-access-token (the same one scripts/deploy-cloud.sh resolves), written to a
# 0600 temp file and exported for the CLI only — never echoed (RULE-SECRETS-NO-VALUE-EGRESS-001). Production proofs
# keep keys and tokens inside SQL (read into PL/pgSQL variables), so nothing secret reaches this script's output.
#
# Exit: 2 usage · 1 credential unavailable · otherwise the CLI's exit code (a RAISE in the SQL is non-zero).
set -euo pipefail
{ [ "${1:-}" = -c ] && [ -n "${2:-}" ]; } || [ -f "${1:-}" ] || { echo "usage: $0 <file.sql> | -c \"<sql>\"" >&2; exit 2; }
cd "$(dirname "${BASH_SOURCE[0]}")/.."
[ "${1}" = -c ] || set -- "$(cd "$(dirname "$1")" && pwd)/$(basename "$1")"
FW_ROOT="${FW_ROOT:-$(cd ../../../../.. && pwd)}"
REF="$(tr -d '[:space:]' < supabase/.temp/project-ref)"
TF="$(mktemp)"; chmod 600 "$TF"; trap 'rm -f "$TF"' EXIT
bash "$FW_ROOT/core/scripts/secrets-get.sh" framework-supabase-access-token --to-file "$TF" >/dev/null 2>&1 \
  || { echo "vault: framework-supabase-access-token not resolvable" >&2; exit 1; }
SUPABASE_ACCESS_TOKEN="$(cat "$TF")"; export SUPABASE_ACCESS_TOKEN
supabase link --project-ref "$REF" >/dev/null 2>&1
# -o json: the CLI's global --output flag rejects csv (CLI 2.101); json rows are wrapped in an untrusted-data boundary.
if [ "$1" = -c ]; then supabase db query --linked -o json "$2"; else supabase db query --linked -o json -f "$1"; fi
