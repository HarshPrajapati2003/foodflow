#!/bin/bash
# Runs ONCE, on first start of an empty data volume, by the postgres image's
# docker-entrypoint-initdb.d mechanism. Re-running requires deleting the volume:
#   docker compose down -v
#
# Database-per-service, enforced with a ROLE per service:
#   - restaurant_svc can connect to restaurant_db and nothing else.
#   - A service that "just wants to peek" at order_db gets "permission denied".
#   This turns an architecture rule into something the database enforces.
#
# Per service we create TWO databases:
#   <svc>_db       development data
#   <svc>_test_db  wiped by integration tests (vitest), never touches dev data
# CREATEDB is granted to each role because "prisma migrate dev" builds a temporary
# SHADOW database to detect drift. Production uses "prisma migrate deploy", which
# does not, so production roles never get CREATEDB.
set -euo pipefail

SERVICES="auth user restaurant menu order payment delivery search"

for svc in $SERVICES; do
  role="${svc}_svc"
  echo ">>> creating role ${role}"
  psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres <<-EOSQL
    DO \$\$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${role}') THEN
        CREATE ROLE ${role} LOGIN PASSWORD '${SERVICE_DB_PASSWORD}';
      END IF;
    END
    \$\$;
    ALTER ROLE ${role} CREATEDB;
EOSQL

  for db in "${svc}_db" "${svc}_test_db"; do
    echo ">>> creating database ${db} owned by ${role}"
    psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres <<-EOSQL
      SELECT 'CREATE DATABASE ${db} OWNER ${role}'
      WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = '${db}')\gexec

      REVOKE ALL ON DATABASE ${db} FROM PUBLIC;
      GRANT ALL PRIVILEGES ON DATABASE ${db} TO ${role};
EOSQL
  done
done

echo ">>> databases ready"
