# AEGIS technology decisions

Decision date: November 29, 2026.

AEGIS will use an Angular workspace, a Spring Boot modular monolith for the control plane, PostgreSQL for transactional state, and the existing Node.js/Playwright engine behind a future worker contract. This matches the initial developer's Java/Angular experience while preserving existing execution behavior and tests.

## Initial versions and boundaries

- Java 21 and Spring Boot 4.2.0; Maven builds the control plane.
- Angular 22.3 and Node.js 24 LTS; the frontend has its own lockfile and toolchain.
- PostgreSQL 17 for local containers; integration tests also run against installed PostgreSQL binaries, with PostgreSQL 15 verified initially.
- Spring Security handles sessions, CSRF and OIDC login. Provider identity is the issuer/subject pair, never an email or display name.
- Spring JDBC makes tenant context and SQL policy behavior explicit. Flyway versions the schema.
- PostgreSQL role and row policies reinforce application authorization. Migrations and runtime use distinct credentials; production migrations run separately.
- Execution remains in Node.js/Playwright. Python and a message broker are introduced when measured workloads justify them.

Keep the original Express/native-module application runnable during migration. Each migrated capability will have one authoritative writer and storage path. The initial catalog is independently provisioned demo data; it does not yet import apps.json or replace the existing Test Library.

## First delivered slice

The new workspace supports authenticated organization, project, application and environment discovery. Team and direct project grants determine visibility. Organization administration does not automatically provide project access. Database access fails closed without identity/tenant context. The runtime role cannot mutate catalog records in this slice.

The local profile provides two development-only logins and binds the server to loopback. The oidc profile configures an external provider; identities must be provisioned by an operator. Subsequent slices now provide invitations, membership administration, audited configuration and environment permissions, with a real local Keycloak verification flow. Organization-specific SSO onboarding, private-design migration and execution dispatch remain subsequent work. The initial read-only catalog milestone does not establish production readiness.

The proposed module boundaries are identity, tenancy, authorization, catalog and configuration. Introduce test-library, design, execution, evidence and learning modules as their workflows migrate. Do not create placeholder services for those domains.
