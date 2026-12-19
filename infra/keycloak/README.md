# AEGIS login theme

`themes/aegis/login` extends the bundled Keycloak `keycloak` login theme, using
the workspace's light and dark palettes and system font stack. It follows the
system appearance by default, with a Light/Dark/System selector that saves the
choice on the Keycloak origin. The workspace also writes its non-sensitive
appearance mode to a host-only `aegis_appearance` cookie. At sign-in the backend
passes an allowlisted `aegis_theme` hint to Keycloak, so the workspace's choice
takes priority over a previous login-page choice. The hint is stored on the
Keycloak origin to survive validation pages, then removed from the visible URL.
Changing the login selector applies to the login pages; the workspace remains
authoritative on the next sign-in. Only styles,
appearance JavaScript, English branding messages, the favicon and the footer are customized. All login
forms, actions, validation, password visibility, recovery, MFA and identity
provider handling remain inherited from Keycloak. No application OIDC settings
or client redirect URIs are changed.

The console, application workspace and invitation sign-in links point directly to
`/oauth2/authorization/aegis`, which opens the branded Keycloak login page without
a provider chooser. `/login` remains a compatibility redirect in OIDC mode. The local form
login profile is unchanged. API requests continue to receive 401 when anonymous.
An OIDC callback failure returns 401 instead of automatically restarting sign-in.
The workspace restores its section, query and fragment from per-tab storage after
sign-in. Invitation tokens stay in per-tab storage and never enter OIDC parameters.
Any workspace API 401 shows sign-in again without automatically replaying a failed
operation. Sign-out ends the AEGIS application session; it leaves the provider SSO
session intact. A logout CSRF failure is treated as expiry only after a safe
session lookup confirms 401.

The development Compose service mounts the theme read-only. The realm import
selects `aegis` automatically for a new realm:

```sh
python3 tools/setup-dev-oidc.py
docker compose --env-file infra/keycloak/.env -p aegis-oidc-dev -f compose.oidc-dev.yml up -d
```

For an existing persisted realm, imports do not update realm settings. Select
**Realm settings → Themes → Login theme → aegis → Save** in the Keycloak Admin
Console. Do not delete the realm to apply a theme. For other deployments, copy
the `themes/aegis` directory into `/opt/keycloak/themes/aegis` in the Keycloak
image or mount it there, then select the theme on the intended realm. The admin,
account and email themes are unaffected.

Keycloak caches theme resources. Restart after editing the theme, or disable
theme caching during local development using the options in the
[Keycloak theme guide](https://www.keycloak.org/ui-customization/themes).
Keep caching enabled in production. The parent theme is tested with the Compose
image's pinned Keycloak version; re-run browser verification after upgrading.

With the OIDC workspace running, verify direct sign-in, desktop/mobile light and
dark rendering, saved/system appearance, invalid credentials and the real
authorization-code callback:

```sh
set -a
source infra/keycloak/.env
set +a
node tools/smoke-keycloak-theme.mjs
node tools/smoke-auth-continuity.mjs
```

`tools/test-oidc-workspace.sh` provides the broader disposable-database OIDC
workspace check. Branding messages currently override English only; other
Keycloak messages and enabled locales continue to use the parent bundles.

The continuity check uses the development catalog's Checkout application and Bob
account. Set `AEGIS_AUTH_TEST_WORKSPACE` to another existing application workspace
path if needed. It checks actual application-session loss by removing the browser
session cookie, plus normal and expired logout. Its invitation check uses a
placeholder token to verify return navigation and URL privacy; it creates and
accepts no invitations and changes no application records.
