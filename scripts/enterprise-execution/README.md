# Enterprise execution boundary

An execution request must select an exact approved preparation plan, an environment configuration version, and a project-scoped runner pool. The control plane rechecks the requester's project Executor role and environment RUN_REQUEST grant before dispatch. A changed definition, prerequisite, or environment configuration requires a new request.

A runner authenticates using a revocable pool credential; browser clients cannot submit execution results. Credentials are scoped to one organization, project, and pool and stored as hashes. A run lease prevents competing runners from completing the same request. A lost lease ends the attempt without automatically replaying actions that might have side effects.

Each execution gets a new browser context. The worker accepts declarative plan schema version 1 only. Navigation and every network request must remain within the configured origin policy; service workers and downloads are blocked. Secret values are resolved only at execution time and never included in result payloads or logs. The worker must enforce a total timeout, respond to cancellation, and report infrastructure errors separately from failed assertions.

A result preserves the definition, plan, prerequisite, environment, and worker versions, along with per-step outcomes and immutable evidence. A passing run does not rewrite the definition or an approval. Organization and project access checks also apply to result and artifact retrieval.
