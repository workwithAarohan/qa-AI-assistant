# AEGIS tenant model and authorization

Status: Proposed implementation contract. Deployment direction agreed on November 29, 2026; the detailed defaults below are proposed for implementation. None of these controls should be assumed to exist in the current runtime.

AEGIS uses a shared SaaS control plane with an organization as the customer isolation boundary. Teams receive access to projects and environments. Customers can use hosted workers or private runners without changing the authorization model. Customer-derived learning stays inside its organization and preserves narrower source permissions.

## Domain boundaries

```text
Organization
  Memberships and teams
  Projects
    Applications
      Environments and configuration versions
      Test cases and immutable versions
    Test Designs and conversations
    Plans and immutable versions
    Runs, attempts, evidence and repair proposals
  Runner pools and scoped assignments
  Learning policies, datasets and model versions
  Audit events
```

A team is an access group, not a parent of a project or environment. Multiple teams can work on a project. Applications belong to exactly one project initially. An application can have multiple environments; shared physical infrastructure can be referenced by separate environment configurations without combining credentials or permissions.

Users can belong to multiple organizations. An active organization is an explicit request scope, never a source of authority by itself. A user must have an active membership in that organization.

Tests describe application behavior independently of deployment URLs and secrets. Environment configuration supplies approved destinations, secret references, test-data profiles and permitted runner pools. Environment-specific expected behavior must be explicitly versioned as part of the test contract, rather than silently rewritten at execution time.

## Core records

Every tenant-owned record carries organization_id. Project records and their descendants also carry project_id. Composite foreign keys preserve organization and project consistency; opaque globally unique IDs alone do not enforce isolation. Version records are immutable; mutable roots have revision fields for optimistic concurrency.

| Record | Important relationships and fields |
| --- | --- |
| User | Global identity; no organization authority without membership |
| Organization | Name, lifecycle state, region and deployment placement, policy version |
| Identity binding | Trusted issuer and subject mapped to a user; verified organization identity configuration |
| Organization membership | Organization, user, administrative role, active or suspended status |
| Team and team membership | Organization-local team, active organization members |
| Project | Organization, name, lifecycle, policy references |
| Project role binding | User or team, project, role; unique organization-consistent subject |
| Environment grant | User or team, environment, execution permissions |
| Application | Project, name, documentation references; no fallback to another application |
| Environment | Application, name, classification, current configuration version |
| Environment configuration version | Allowed origins, secret references, dataset version, runner assignments, execution policy |
| Test case and version | Application, definition, requirements references, content hash, author, verification evidence |
| Test Design | Project, creator, visibility, explicit collaborators, application scope, lifecycle |
| Plan and version | Project, exact test versions, ordered steps, scope hash, provenance |
| Run and attempt | Plan version, environment configuration version, requester, policy version, job claim, status |
| Artifact | Owning design/run, storage reference, digest, sensitivity, retention and access scope |
| Repair proposal | Base version/hash, exact diff, evidence, verification result, proposer, status |
| Approval | Decision type, subject version/hash, environment scope if applicable, actor, policy version, expiry |
| Runner pool and assignment | Organization, runner identity, project/environment allowlist, capacity policy |
| Service account | Organization-local identity, scoped grants, credential lifecycle; no interactive reviewer role |
| Audit event | Actor, scope, action, subject/version, outcome, request correlation, timestamp |
| Dataset and model version | Organization, source access scope, lineage manifest, evaluation, deployment status |

Test-case review state and execution outcome are separate fields. A failed run records an outcome without erasing a previously reviewed definition's approval. A new definition version requires its own verification and approvals.

Secret values remain in the secret store. Database records contain references. Model prompts, audit events and standard logs must not receive resolved secrets.

## Authorization defaults

Authorization is deny by default and evaluated at the service boundary for HTTP, WebSocket, workers and scheduled jobs. Authentication middleware alone is insufficient.

Organization roles manage the account:

| Role | Authority |
| --- | --- |
| Owner | Transfer ownership, manage administrators, organization policies and deletion; cannot remove the last active owner |
| Administrator | Manage membership, teams, project provisioning, identity settings and allowed integrations within owner policy |
| Member | Use explicitly assigned project and environment permissions |
| Billing administrator | Billing and usage access; no test content or execution rights |

Organization administration does not automatically grant project-content access. Administrators who can change access bindings can grant access, so membership and binding changes must be audited and visible. Private drafts require an explicit, time-bounded support or emergency access process; administrative status alone must not expose them.

Project roles are reusable permission bundles. A person can hold multiple bundles through direct and team assignments.

| Action | Viewer | Author | Executor | Reviewer | Project administrator |
| --- | --- | --- | --- | --- | --- |
| Read project-visible library, plans and ordinary evidence | Yes | Yes | Yes | Yes | Yes |
| Create private Test Designs | No | Yes | No | Yes | No |
| Edit drafts or propose a new test version | No | Yes | No | Yes | No |
| Request an execution | No | No | Environment grant required | No | No |
| Promote a reviewed test or approve a repair | No | No | No | Yes, subject to policy | No |
| Manage project grants and configuration | No | No | No | No | Yes |
| Read restricted evidence or secret values | No | No | No | No | No |

Private designs additionally require creator or collaborator access. Project reviewers see only content explicitly submitted for review. Publishing creates a bounded snapshot of selected cases and required provenance, not a copy of the entire private conversation. Permission bundles do not override resource visibility.

Restricted evidence requires a separate sensitive-evidence grant. Raw secret retrieval is excluded from normal project roles. Execution permission allows a worker to use an approved secret reference without disclosing the value to the requester.

Environment permissions include run.request, run.cancel_own, run.cancel_any and environment.configure. Production-class environments require explicit grants; changing classification cannot bypass a production policy. The backend evaluates the configured target's restrictions, not only a client-supplied label.

Default execution policy: review the exact executable plan before its first execution, require renewed review after executable changes, and permit repeat runs under valid scope and environment policies. Production runs require a separate execution approval by default. A project can require a reviewer other than the author; sensitive environments require that separation by default. An LLM and an execution service account cannot supply human approval.

## Decision procedure

For each action:

1. Authenticate the principal and resolve its server-controlled identity and credential scope.
2. Validate active organization membership or service-account membership and organization state.
3. Load the resource inside that organization scope; reject unknown or foreign resources without revealing their existence.
4. Check project membership, resource visibility, environment grants and sensitivity restrictions.
5. Apply organization and project policy; organization restrictions cannot be weakened by descendants.
6. Validate lifecycle, expected revision, exact approval scope and any separation-of-duties requirements.
7. Commit the mutation and its audit event transactionally; emit external work through a transactional outbox.

Project grants are additive, but policy restrictions, suspension and private-resource visibility take precedence. Authorization results must not be cached beyond membership/policy invalidation guarantees.

Request context example:

```json
{
  "principalId": "usr_...",
  "principalType": "user",
  "organizationId": "org_...",
  "requestId": "req_...",
  "authenticationSessionId": "ses_..."
}
```

This context comes from authenticated server state. Client-selected organization/project IDs are selectors validated against it. Services take an explicit authorized context; repositories require tenant scope and use database row policies as a second boundary.

## Database and transport enforcement

PostgreSQL is the proposed system of record. Enable and force row-level security on tenant tables; the application role must not own tables or bypass row policies. Set tenant context transaction-locally, fail closed without it, and verify connection-pool reuse cannot preserve a previous tenant context. Migration and administrative roles are separate from runtime credentials. Row security supplements service-level private-resource and action checks.

Use composite references such as (organization_id, project_id, application_id). Scope uniqueness constraints to the relevant tenant/project. Enforce project consistency on plan items, evidence and repairs, including records embedded in JSON payloads through validated service contracts.

HTTP and WebSocket use the same authorization service. Authenticate the WebSocket handshake, validate origins, authorize subscriptions and each command, and scope broadcasts to recipients allowed to read the event. Revalidate active access for sensitive commands and stop delivery after revocation. Reconnect tokens are bound to user and organization; a browser-generated session ID is not an authentication credential.

Artifacts use tenant-scoped object paths plus storage authorization. Short-lived download links are issued only after checking access to the owning resource. Their expiry bounds revocation latency. Cache keys, retrieval queries and job envelopes include tenant scope, but prefixes and IDs do not replace authorization.

## Approval and execution contract

An approval binds to an exact subject hash: test/plan version, ordered executable steps, allowed diff if a repair, applicable environment configuration, and governing policy version. Executable changes invalidate approval. Changes to referenced secret/configuration versions or policy require reevaluation. Approval never permits changing expected outcomes during a selector repair.

Job submission checks requester access. Dispatch rechecks current membership, grants, approval and policy; revoked access prevents queued work from starting. Active work follows an explicit cancellation policy on revocation, with immediate cancellation requested for revoked execution credentials or environment access.

Workers claim jobs with durable leases and fencing tokens. Claims, evidence and terminal updates are idempotent and tied to the current attempt. A stale worker cannot finalize a newer attempt. Delivery may occur more than once; tests with side effects need explicit reset/idempotency strategies, and ambiguous attempts must not be blindly retried.

Each run records application build identity where available, test/plan/configuration versions, policy, requester, runner image and browser version. Clean runs and healed runs remain distinguishable. A healed pass creates a proposal and evidence; it does not silently replace the canonical approved version.

Private runner credentials belong to a specific organization and allowed pool. Workers can receive only assigned project/environment jobs. Secrets are resolved as late as possible; private runners may resolve customer-local secrets without uploading them. Artifact egress is governed independently from runner placement.

## Learning and traceability

No cross-organization training on customer-derived data by default. Shared base models, generic rules and synthetic benchmarks are independent from customer-specific learning. Provider processing, retention and training settings are separate policy concerns from AEGIS model training.

Start historical learning at project scope. Organization-wide learning requires an explicit policy and a disclosure assessment; its model cannot be made available to people who lack the source access unless the derived output has passed an approved declassification process. Organization membership alone is insufficient for access to all learned data.

Dataset manifests reference immutable source versions, confirmed labels, access scope, sampling rules and retention constraints. Model versions record their dataset manifest, code/configuration, evaluation and deployment history. Predictions record model/policy versions and accessible evidence references. Reviewer approval is evidence, not unquestionable ground truth.

Deleting sources blocks their future retrieval and training. A lineage index identifies affected datasets/models; where required, derived artifacts are retired and rebuilt from permitted data. AEGIS must not promise instantaneous removal of learned influence from an already trained model. Retention and legal-hold rules determine physical deletion, including backups.

## Migration from the current implementation

| Current boundary | Required change |
| --- | --- |
| apps.json and getApp fallback | Import each app into an explicit organization/project/application/environment mapping; return an error for unknown IDs |
| JSON repository and memory files | PostgreSQL adapter with transactions, scoped queries and versioned plans; consolidate reusable steps under canonical versions |
| Client-supplied session IDs and process memory | Authenticated sessions; user/organization-bound reconnect state and authorized app discovery |
| HTTP routes and WebSocket commands | Shared authorization context and policy service before reads or mutations |
| App-wide broadcasts | Resource-authorized subscriptions and recipient filtering |
| In-memory execution lease | Durable job/attempt records, claims and worker authorization |
| Existing approval hashes | Extend scope to tenant, environment, executable version and policy; preserve historical hashes as legacy evidence |
| Local artifacts and recovery ledger | Authorized object access and tenant-scoped lineage/audit records |

Legacy records have unknown historical actors. Import them with provenance and a migration actor; do not invent user approvals. Unattributed sessions enter an administrator-restricted migration quarantine until ownership is explicitly assigned. Existing successful runs remain historical evidence, not enterprise authorization. Never mass-publish legacy private content.

## Delivery sequence and acceptance gates

1. Define scope types, permission bundles and a transport-independent authorization service. Verify cross-organization denial, direct/team grants, private visibility and production restrictions.
2. Add identity, organizations, memberships, projects and environments with database constraints and row policies. Test using the actual runtime database role and reused pooled connections.
3. Adapt the repository and import a snapshot of existing data. Verify counts, hashes, relationships and provenance; retain a restorable backup and rehearse rollback before cutover. Avoid dual writes as the default migration strategy.
4. Enforce authorization on all HTTP and WebSocket paths, subscriptions, artifact access and app discovery. Verify revocation, foreign IDs and session-reconnect ownership. SaaS deployment remains blocked until all transports enforce the boundary.
5. Move execution to durable jobs and hosted/private workers. Test restart recovery, stale claims, cancellation, duplicate delivery and environment-secret isolation.
6. Bind repair approvals, publication and learning to immutable versions and lineage. Verify assertion weakening is rejected, private context is not published, and restricted data cannot enter broadly accessible retrieval or models.

All gates require meaningful integration tests against two organizations, multiple teams/projects and restricted environments. Existing characterization tests protect behavior but do not establish tenant isolation.

## Decisions before infrastructure provisioning

Proposed starting defaults: one deployment region, shared PostgreSQL and object storage with enforced tenant boundaries, project-scoped learning, hosted execution plus a private-runner protocol. Dedicated tenant storage and regional placement remain placement options behind the same contracts.

Choose the initial identity provider, launch region, retention periods, supported private-runner platform and initial capacity targets before provisioning production infrastructure. These choices do not require changing the domain hierarchy or authorization contracts above.
