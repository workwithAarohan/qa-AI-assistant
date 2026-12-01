#!/usr/bin/env python3
"""Generate local-only Keycloak credentials without printing secrets or replacing existing configuration."""
from pathlib import Path
import os
import secrets
root = Path(__file__).resolve().parents[1]
config = root / 'infra' / 'keycloak' / '.env'
config.parent.mkdir(parents=True, exist_ok=True)
if config.exists():
    print('Existing infra/keycloak/.env preserved.')
else:
    content = '\n'.join(name + '=' + secrets.token_urlsafe(32) for name in (
        'AEGIS_DEV_KEYCLOAK_ADMIN_PASSWORD', 'AEGIS_DEV_SSO_PASSWORD', 'AEGIS_OIDC_CLIENT_SECRET')) + '\n'
    descriptor = os.open(config, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(descriptor, 'w') as stream:
        stream.write(content)
    print('Created infra/keycloak/.env with local-only credentials.')
