#!/usr/bin/env bash
# Disposable local browser verification; requires the development Keycloak realm on port 8180.
set -euo pipefail
cd "$(dirname "$0")/.."
: "${AEGIS_DEV_SSO_PASSWORD:?Export infra/keycloak/.env}"
: "${AEGIS_OIDC_CLIENT_SECRET:?Export infra/keycloak/.env}"
if [[ -z "${JAVA_HOME:-}" || ! -x "$JAVA_HOME/bin/java" ]]; then export JAVA_HOME="$(/usr/libexec/java_home -v 21)"; fi
PG_BIN="${AEGIS_PG_BIN:-/Applications/Postgres.app/Contents/Versions/15/bin}"
UI_DIR="${AEGIS_UI_DIR:-$PWD/workspace-ui}"
python3 - <<'PY'
import socket
for port in [8080,4200]:
    with socket.socket() as s:
        s.setsockopt(socket.SOL_SOCKET,socket.SO_REUSEADDR,1)
        s.bind(('127.0.0.1',port))
PY
curl -fsS http://127.0.0.1:8180/realms/aegis-dev/.well-known/openid-configuration >/dev/null
TEST_DIR="$(mktemp -d "${TMPDIR:-/tmp}/aegis-oidc.XXXXXX")"
TEST_PORT="$(python3 - <<'PY'
import socket
with socket.socket() as s:
 s.bind(('127.0.0.1',0));print(s.getsockname()[1])
PY
)"
cleanup(){
 [[ -z "${BACKEND_PID:-}" ]] || kill "$BACKEND_PID" 2>/dev/null || true
 [[ -z "${UI_PID:-}" ]] || kill "$UI_PID" 2>/dev/null || true
 "$PG_BIN/pg_ctl" -D "$TEST_DIR/data" -m immediate stop >/dev/null 2>&1 || true
 rm -rf "$TEST_DIR"
}
trap cleanup EXIT
"$PG_BIN/initdb" -D "$TEST_DIR/data" -U aegis_oidc_admin --auth-local=trust --auth-host=trust >"$TEST_DIR/init.log"
"$PG_BIN/pg_ctl" -D "$TEST_DIR/data" -l "$TEST_DIR/postgres.log" -o "-h 127.0.0.1 -p $TEST_PORT -k $TEST_DIR" -w start >/dev/null
"$PG_BIN/psql" -h 127.0.0.1 -p "$TEST_PORT" -U aegis_oidc_admin -d postgres -v ON_ERROR_STOP=1 <<'SQL' >/dev/null
CREATE ROLE aegis_migrator LOGIN PASSWORD 'ephemeral-migrator';
CREATE ROLE aegis_runtime LOGIN PASSWORD 'ephemeral-runtime';
CREATE DATABASE aegis_oidc OWNER aegis_migrator;
SQL
export AEGIS_DATABASE_URL="jdbc:postgresql://127.0.0.1:$TEST_PORT/aegis_oidc"
export AEGIS_DATABASE_PASSWORD=ephemeral-runtime AEGIS_MIGRATION_PASSWORD=ephemeral-migrator
export AEGIS_OIDC_ISSUER=http://127.0.0.1:8180/realms/aegis-dev AEGIS_OIDC_CLIENT_ID=aegis-workspace SPRING_PROFILES_ACTIVE=dev-oidc
cp control-plane/target/control-plane-0.1.0-SNAPSHOT.jar "$TEST_DIR/control-plane.jar"
"$JAVA_HOME/bin/java" -jar "$TEST_DIR/control-plane.jar" > /tmp/aegis-oidc-backend.log 2>&1 &
BACKEND_PID=$!
for attempt in {1..45};do
 if curl -fsS http://127.0.0.1:8080/actuator/health >/dev/null 2>&1;then break;fi
 if ! kill -0 "$BACKEND_PID" 2>/dev/null;then tail -40 /tmp/aegis-oidc-backend.log;exit 1;fi
 sleep 1
done
"$PG_BIN/psql" -h 127.0.0.1 -p "$TEST_PORT" -U aegis_oidc_admin -d aegis_oidc -v ON_ERROR_STOP=1 -f control-plane/src/test/resources/catalog-fixture.sql >/dev/null
"$PG_BIN/psql" -h 127.0.0.1 -p "$TEST_PORT" -U aegis_oidc_admin -d aegis_oidc -v ON_ERROR_STOP=1 <<'SQL' >/dev/null
UPDATE app_users SET issuer='http://127.0.0.1:8180/realms/aegis-dev',subject=id::text WHERE subject IN ('alice','bob');
-- Explicit test-only author/reviewer grants for the independent library-review browser flow.
INSERT INTO organization_memberships(organization_id,user_id,role) VALUES('00000000-0000-0000-0000-000000000011','00000000-0000-0000-0000-000000000002','MEMBER');
INSERT INTO project_role_bindings(organization_id,project_id,id,user_id,role) VALUES
('00000000-0000-0000-0000-000000000011','00000000-0000-0000-0000-000000000021','00000000-0000-0000-0000-000000000081','00000000-0000-0000-0000-000000000001','AUTHOR'),
('00000000-0000-0000-0000-000000000011','00000000-0000-0000-0000-000000000021','00000000-0000-0000-0000-000000000082','00000000-0000-0000-0000-000000000002','REVIEWER');

SQL
# Launch the CLI process directly so cleanup can terminate its actual server process.
(cd "$UI_DIR" && exec node node_modules/@angular/cli/bin/ng.js serve --host 127.0.0.1 --port 4200 --proxy-config proxy.conf.json) > /tmp/aegis-oidc-ui.log 2>&1 &
UI_PID=$!
for attempt in {1..45};do
 if curl -fsS http://127.0.0.1:4200 >/dev/null 2>&1;then break;fi
 if ! kill -0 "$UI_PID" 2>/dev/null;then tail -30 /tmp/aegis-oidc-ui.log;exit 1;fi
 sleep 1
done
node tools/smoke-oidc-workspace.mjs
