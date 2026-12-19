# AEGIS Knowledge Foundation

## Scope

Knowledge is owned by an application. A document is never retrievable outside
its organization, project, and application scope. The assistant may use only
approved, non-archived versions for application guidance, test planning, and
test design.

## Lifecycle

`DRAFT -> IN_REVIEW -> APPROVED -> ARCHIVED`

Every change creates an immutable version. Approval records the reviewer,
timestamp, content hash, and source metadata. A draft is not visible to the
assistant and an archived version is not retrievable.

## First data contract

- `knowledge_documents`: stable identity, application scope, title, type,
  owner, lifecycle state, current version.
- `knowledge_versions`: immutable content, content hash, source URI or
  reference, author, reviewer, created/approved timestamps.
- `knowledge_chunks`: derived retrieval units keyed by document version;
  embeddings are optional and must never cross application scope.

The first implementation supports Markdown/plain text. File connectors and
embedding providers come later.

## Retrieval contract

`GET /api/.../knowledge` returns document metadata visible to the user.
`POST /api/.../knowledge/retrieve` accepts a query and optional selected
document IDs, and returns bounded excerpts with document/version citations.
The service applies scope and approval filters before ranking. It must return
an explicit `insufficient_context` result when no approved source supports an
answer.

## UI slice

Add an application workspace **Knowledge** section with:

1. approved and draft document counts;
2. searchable document list with state, owner, and last approved version;
3. document detail with version history and citations;
4. create/edit/submit actions for authorized authors;
5. approve/archive actions for reviewers.

Seed the Checkout Simulator with reviewed requirements and operational notes,
clearly marked as sample content.

## Assistant boundary

The assistant receives retrieved excerpts and selected workspace artifacts, not
the entire database. Responses display citations. Conversation memory remains
private and separate from approved knowledge. No model training is performed
until retrieval quality, feedback, and provenance telemetry are reliable.
