#!/usr/bin/env python3
"""Stop only the recorded development processes, checking PID birth times against reuse."""
from pathlib import Path
import json
import os
import signal
import subprocess
import sys
path = Path(__file__).resolve().parents[1] / 'control-plane/.local-run/processes.json'
if not path.exists():
    print('No recorded workspace servers.'); raise SystemExit(0)
records = json.loads(path.read_text())
for record in records:
    current = subprocess.run(['ps', '-p', str(record['pid']), '-o', 'lstart='], capture_output=True, text=True)
    if current.returncode == 0 and current.stdout.strip() == record['started']:
        print(('Would stop ' if '--dry-run' in sys.argv else 'Stopping ') + record['name'])
        if '--dry-run' not in sys.argv:
            try: os.kill(record['pid'], signal.SIGTERM)
            except ProcessLookupError: pass
if '--dry-run' not in sys.argv:
    path.unlink(missing_ok=True)
