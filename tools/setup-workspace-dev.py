#!/usr/bin/env python3
"""Create private local-development configuration once, preserving existing files."""
from pathlib import Path
import os
import secrets
import subprocess
root = Path(__file__).resolve().parents[1]
subprocess.run(['python3', str(root / 'tools/setup-dev-oidc.py')], check=True)
values = dict(line.split('=', 1) for line in (root / 'infra/keycloak/.env').read_text().splitlines() if '=' in line and not line.startswith('#'))
path = root / 'control-plane/.env'
if path.exists():
    print('Existing control-plane/.env preserved.')
else:
    entries = {
        'AEGIS_POSTGRES_PASSWORD': secrets.token_urlsafe(32),
        'AEGIS_MIGRATION_PASSWORD': secrets.token_urlsafe(32),
        'AEGIS_DATABASE_PASSWORD': secrets.token_urlsafe(32),
        'AEGIS_DATABASE_URL': 'jdbc:postgresql://127.0.0.1:5433/aegis',
        'SPRING_PROFILES_ACTIVE': 'dev-oidc',
        'AEGIS_OIDC_ISSUER': 'http://127.0.0.1:8180/realms/aegis-dev',
        'AEGIS_OIDC_CLIENT_ID': 'aegis-workspace',
        'AEGIS_OIDC_CLIENT_SECRET': values['AEGIS_OIDC_CLIENT_SECRET'],
    }
    descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(descriptor, 'w') as stream:
        stream.write('\n'.join(key + '=' + value for key, value in entries.items()) + '\n')
    print('Created private control-plane/.env for persistent local development.')
