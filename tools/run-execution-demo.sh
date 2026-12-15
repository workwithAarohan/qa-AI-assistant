#!/usr/bin/env bash
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
curl -fsS http://127.0.0.1:8080/actuator/health >/dev/null
python3 - <<'PY'
import socket
for port in (4001,4002):
 with socket.socket() as connection:
  connection.setsockopt(socket.SOL_SOCKET,socket.SO_REUSEADDR,1);connection.bind(('127.0.0.1',port))
PY
set -a
source infra/keycloak/.env
set +a
node tools/setup-execution-demo.mjs
unset AEGIS_DEV_SSO_PASSWORD AEGIS_DEV_KEYCLOAK_ADMIN_PASSWORD AEGIS_OIDC_CLIENT_SECRET
mkdir -p control-plane/.local-run
AEGIS_CHECKOUT_PORT=4001 AEGIS_CHECKOUT_REGRESSION=false node scripts/enterprise-execution/checkout-demo.mjs > control-plane/.local-run/checkout-demo.log 2>&1 &
HEALTHY_PID=$!
AEGIS_CHECKOUT_PORT=4002 AEGIS_CHECKOUT_REGRESSION=true node scripts/enterprise-execution/checkout-demo.mjs > control-plane/.local-run/checkout-regression.log 2>&1 &
REGRESSION_PID=$!
AEGIS_RUNNER_API=http://127.0.0.1:8080 AEGIS_RUNNER_TOKEN_FILE=control-plane/.local-run/demo-runner.token AEGIS_WORKER_ALLOWED_ORIGINS=http://127.0.0.1:4001,http://127.0.0.1:4002 node scripts/enterprise-execution/worker.mjs > control-plane/.local-run/checkout-runner.log 2>&1 &
WORKER_PID=$!
cleanup(){ kill "$HEALTHY_PID" "$REGRESSION_PID" "$WORKER_PID" 2>/dev/null || true; }
trap cleanup EXIT
python3 - "$HEALTHY_PID" "$REGRESSION_PID" "$WORKER_PID" <<'PY'
import json,subprocess,sys
from pathlib import Path
names=['Checkout simulator','Checkout regression simulator','Checkout Playwright worker']
Path('control-plane/.local-run/demo-processes.json').write_text(json.dumps([{'name':name,'pid':int(pid),'started':subprocess.check_output(['ps','-p',pid,'-o','lstart='],text=True).strip()} for name,pid in zip(names,sys.argv[1:])]))
PY
printf 'Checkout execution demo is running.\nSelect Acme → Payments → [Demo] Checkout simulator → Preparation & plans → Run & history.\nCtrl+C stops the simulator and worker. Run records persist.\n'
while kill -0 "$HEALTHY_PID" 2>/dev/null && kill -0 "$REGRESSION_PID" 2>/dev/null && kill -0 "$WORKER_PID" 2>/dev/null;do sleep 2;done
