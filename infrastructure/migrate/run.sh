#!/bin/sh
# Runs "prisma migrate <deploy|status>" for every Prisma-backed service, one database
# at a time, and exits non-zero if any of them failed or (for status) has pending work.
# Each service's URL comes from <SVC>_DATABASE_URL so one job sees exactly the
# databases it is told about and nothing else.
set -eu
cmd="${1:-deploy}"
case "$cmd" in deploy|status) ;; *) echo "usage: run.sh [deploy|status]" >&2; exit 64 ;; esac

failed=0
for svc in auth user restaurant menu order payment; do
  var="$(printf '%s' "$svc" | tr '[:lower:]' '[:upper:]')_DATABASE_URL"
  eval "url=\${$var:-}"
  if [ -z "$url" ]; then
    echo "== $svc-service: skipped ($var not set)"
    continue
  fi
  echo "== $svc-service: prisma migrate $cmd"
  cd "/migrate/services/$svc-service"
  if ! DATABASE_URL="$url" /migrate/node_modules/.bin/prisma migrate "$cmd"; then
    echo "== $svc-service: FAILED"
    failed=1
  fi
done
exit $failed
