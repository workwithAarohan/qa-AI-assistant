#!/usr/bin/env bash
set -euo pipefail
psql --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" --set ON_ERROR_STOP=1 \
  --set migration_password="$AEGIS_MIGRATION_PASSWORD" \
  --set runtime_password="$AEGIS_DATABASE_PASSWORD" <<'SQL'
CREATE ROLE aegis_migrator LOGIN PASSWORD :'migration_password';
CREATE ROLE aegis_runtime LOGIN PASSWORD :'runtime_password';
ALTER SCHEMA public OWNER TO aegis_migrator;
SQL
