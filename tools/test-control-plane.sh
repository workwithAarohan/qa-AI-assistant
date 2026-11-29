#!/usr/bin/env bash
# Run with a disposable database. Never point this script at a customer database.
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ -z "${JAVA_HOME:-}" || ! -x "$JAVA_HOME/bin/java" ]]; then
  if [[ -x /usr/libexec/java_home ]]; then export JAVA_HOME="$(/usr/libexec/java_home -v 21)"; fi
fi
if [[ -n "${AEGIS_DATABASE_URL:-}" ]]; then
  : "${AEGIS_TEST_ADMIN_USER:?Set the disposable database administrator}"
  : "${AEGIS_TEST_ADMIN_PASSWORD:?Set its password}"
  exec mvn -B -ntp -f control-plane/pom.xml verify
fi
# A fresh local cluster allows real PostgreSQL tests without requiring Docker.
PG_BIN="${AEGIS_PG_BIN:-}"
if [[ -z "$PG_BIN" ]]; then
  PG_BIN="$(dirname "$(command -v initdb || command -v psql || true)")"
fi
if [[ ! -x "$PG_BIN/initdb" ]]; then
  echo 'Set AEGIS_PG_BIN to PostgreSQL bin, or configure a disposable database via AEGIS_DATABASE_URL.' >&2
  exit 1
fi
TEST_DIR="$(mktemp -d "${TMPDIR:-/tmp}/aegis-postgres.XXXXXX")"
TEST_PORT="$(python3 - <<'PY'
import socket
with socket.socket() as s:
    s.bind(('127.0.0.1', 0))
    print(s.getsockname()[1])
PY
)"
cleanup() { "$PG_BIN/pg_ctl" -D "$TEST_DIR/data" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$TEST_DIR"; }
trap cleanup EXIT
"$PG_BIN/initdb" -D "$TEST_DIR/data" -U aegis_test_admin --auth-local=trust --auth-host=trust > "$TEST_DIR/init.log"
"$PG_BIN/pg_ctl" -D "$TEST_DIR/data" -l "$TEST_DIR/server.log" -o "-h 127.0.0.1 -p $TEST_PORT -k $TEST_DIR" -w start >/dev/null
"$PG_BIN/psql" -h 127.0.0.1 -p "$TEST_PORT" -U aegis_test_admin -d postgres -v ON_ERROR_STOP=1 <<'SQL' >/dev/null
CREATE ROLE aegis_migrator LOGIN PASSWORD 'ephemeral-migrator';
CREATE ROLE aegis_runtime LOGIN PASSWORD 'ephemeral-runtime';
CREATE DATABASE aegis_test OWNER aegis_migrator;
SQL
export AEGIS_DATABASE_URL="jdbc:postgresql://127.0.0.1:$TEST_PORT/aegis_test"
export AEGIS_DATABASE_USER=aegis_runtime AEGIS_DATABASE_PASSWORD=ephemeral-runtime
export AEGIS_MIGRATION_USER=aegis_migrator AEGIS_MIGRATION_PASSWORD=ephemeral-migrator
export AEGIS_TEST_ADMIN_USER=aegis_test_admin AEGIS_TEST_ADMIN_PASSWORD=unused-for-local-trust
mvn -B -ntp -f control-plane/pom.xml verify
