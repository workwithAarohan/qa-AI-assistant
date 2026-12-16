#!/usr/bin/env bash
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
node -e 'const [major,minor,patch]=process.versions.node.split(".").map(Number);if(!(major===24&&minor>=15 || major===22&&(minor>22||minor===22&&patch>=3) || major===26)){console.error("Unsupported Node version. Run nvm use (Node 24 recommended).");process.exit(1)}'
python3 tools/setup-workspace-dev.py
set -a
source infra/keycloak/.env
source control-plane/.env
set +a
if [[ "$AEGIS_DATABASE_URL" != 'jdbc:postgresql://127.0.0.1:5433/aegis' || "$SPRING_PROFILES_ACTIVE" != 'dev-oidc' || "$AEGIS_OIDC_ISSUER" != 'http://127.0.0.1:8180/realms/aegis-dev' ]]; then
  echo 'This launcher supports only the generated local development configuration.' >&2; exit 1
fi
python3 - <<'PY'
import socket
for port in (8080, 4200):
    with socket.socket() as connection:
        connection.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        connection.bind(('127.0.0.1', port))
PY
if [[ -x /usr/libexec/java_home ]]; then export JAVA_HOME="$(/usr/libexec/java_home -v 21)"; fi
docker compose --env-file control-plane/.env -p aegis-workspace-dev -f compose.enterprise.yml up -d
docker compose --env-file infra/keycloak/.env -p aegis-oidc-dev -f compose.oidc-dev.yml up -d
wait_url(){
  local endpoint="$1"
  for attempt in {1..180};do
    if curl -fsS "$endpoint" >/dev/null 2>&1;then return;fi
    sleep 1
  done
  echo "Service did not become ready: $endpoint" >&2;return 1
}
wait_url http://127.0.0.1:8180/realms/aegis-dev/.well-known/openid-configuration
if [[ ! -d workspace-ui/node_modules ]]; then npm --prefix workspace-ui ci --no-audit --no-fund; fi
node tools/sync-ai-brand.mjs
mkdir -p control-plane/.local-run
if [[ ! -f control-plane/.local-run/control-plane.jar ]] || [[ -n "$(find control-plane/src control-plane/pom.xml -type f -newer control-plane/.local-run/control-plane.jar -print -quit)" ]]; then
  mvn -B -ntp -f control-plane/pom.xml clean package -DskipTests > control-plane/.local-run/build.log 2>&1
  cp control-plane/target/control-plane-0.1.0-SNAPSHOT.jar control-plane/.local-run/control-plane.jar
fi
cleanup(){
 [[ -z "${BACKEND_PID:-}" ]] || kill "$BACKEND_PID" 2>/dev/null || true
 [[ -z "${UI_PID:-}" ]] || kill "$UI_PID" 2>/dev/null || true
}
trap cleanup EXIT
"$JAVA_HOME/bin/java" -jar control-plane/.local-run/control-plane.jar > control-plane/.local-run/backend.log 2>&1 &
BACKEND_PID=$!
wait_url http://127.0.0.1:8080/actuator/health
docker compose --env-file control-plane/.env -p aegis-workspace-dev -f compose.enterprise.yml exec -T postgres \
  psql -U postgres -d aegis -v ON_ERROR_STOP=1 < infra/postgres/development-catalog.sql
(cd workspace-ui && exec node node_modules/@angular/cli/bin/ng.js serve --host 127.0.0.1 --port 4200 --proxy-config proxy.conf.json) > control-plane/.local-run/frontend.log 2>&1 &
UI_PID=$!
python3 - "$BACKEND_PID" "$UI_PID" <<'PY_RECORD'
import json,subprocess,sys
from pathlib import Path
records=[{'name':name,'pid':int(pid),'started':subprocess.check_output(['ps','-p',pid,'-o','lstart='],text=True).strip()} for name,pid in zip(['Spring backend','Angular frontend'],sys.argv[1:])]
Path('control-plane/.local-run/processes.json').write_text(json.dumps(records))
PY_RECORD
wait_url http://127.0.0.1:4200
printf '\nAEGIS workspace: http://127.0.0.1:4200\nSign in as bob (owner/reviewer) or alice (author).\nPassword: AEGIS_DEV_SSO_PASSWORD in infra/keycloak/.env\nLocal database data persists across restarts. Ctrl+C stops the app servers.\n'
while kill -0 "$BACKEND_PID" 2>/dev/null && kill -0 "$UI_PID" 2>/dev/null; do sleep 2; done
