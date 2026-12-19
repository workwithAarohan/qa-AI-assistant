# AEGIS login theme

`themes/aegis/login` extends the bundled Keycloak `keycloak` login theme, using
the workspace's light and dark palettes and system font stack. It follows the
system appearance by default, with a Light/Dark/System selector that saves the
choice on the Keycloak origin. Browser storage is scoped to each origin, so this
choice is independent of the workspace's appearance setting. Only styles,
appearance JavaScript, English branding messages, the favicon and the footer are customized. All login
forms, actions, validation, password visibility, recovery, MFA and identity
provider handling remain inherited from Keycloak. No application OIDC settings
or client redirect URIs are changed.

In OIDC mode, `/login` automatically starts `/oauth2/authorization/aegis`, which
opens the branded Keycloak login page without a provider chooser. The local form
login profile is unchanged. API requests continue to receive 401 when anonymous.
An OIDC callback failure returns 401 instead of automatically restarting sign-in.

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
```

`tools/test-oidc-workspace.sh` provides the broader disposable-database OIDC
workspace check. Branding messages currently override English only; other
Keycloak messages and enabled locales continue to use the parent bundles.
