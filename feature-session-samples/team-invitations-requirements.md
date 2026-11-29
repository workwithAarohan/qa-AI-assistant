# Team Invitations - Feature Requirements

## Document Status

- Product: TestApp
- Feature: Team invitations
- Audience: Product, engineering, and QA
- Status: Ready for feature testing
- Test environment page: `http://localhost:4000/team`

## Purpose

Workspace administrators need to invite teammates and assign the access role the teammate will receive after accepting the invitation.

The first release is a browser-only demonstration. Sending email, accepting invitations, authentication, authorization enforcement, and server persistence are outside this release.

## User Story

As a workspace administrator, I want to invite a teammate using their work email and choose a role so that their intended access is recorded before they join the workspace.

## Initial State

Every fresh page load starts with these active members:

| Email | Role | Status |
| --- | --- | --- |
| `admin@testapp.com` | Admin | Active |
| `viewer@testapp.com` | Viewer | Active |

The page initially displays `2 active members` and `No pending invitations.`

The invitation form initially has:

- An empty Work email field.
- Viewer selected as the default role.
- No visible success or validation message.

## Functional Requirements

### R1 - Open Team Access

Starting from the Dashboard, selecting Team opens the Team access page.

- The Team navigation item opens the Team access page.
- The page heading is `Team access`.
- The invitation form and the members table are visible.
- The browser URL is `/team`.

### R2 - Work Email Is Required

- Selecting Send invitation with an empty Work email must not add a table row.
- The page must display `Email address is required`.
- The error must remain visible until the next submission attempt.

### R3 - Work Email Format

- A submitted email must contain non-space text before `@`, non-space text after `@`, and a dot in the domain portion.
- An invalid value such as `new.member@` must not add a table row.
- The page must display `Enter a valid email address`.

### R4 - Existing Member Protection

- Email comparison is case-insensitive.
- Submitting `ADMIN@TestApp.com` or another existing member email must not add a table row.
- The page must display `This person already has access`.

### R5 - Send A Valid Invitation

- Viewer, Editor, and Admin are available role choices.
- Submitting a valid email that is not already listed must create one new table row.
- The row must show the normalized lowercase email, selected role label, and Pending status.
- The page must display `Invitation sent to <email> as <Role>`.
- The pending-invitation note must change to `1 pending invitation.`
- After success, Work email must be cleared and Role must reset to Viewer.

### R6 - Prevent Duplicate Pending Invitations

- After a valid invitation is added, submitting the same email again during that page session must not add another row.
- The page must display `This person already has access`.

### R7 - Message Replacement

- Only one feedback message is visible at a time.
- A later successful submission replaces an earlier error.
- A later invalid submission replaces an earlier success.

### R8 - Pending Invitation Count

- The pending-invitation note must show the total number of pending invitations created during the current page session.
- After two valid invitations for different email addresses, the page must display `2 pending invitations.`
- The count must increase once for each successful invitation and must not change for rejected submissions.

## Role Definitions

- Viewer: Read-only project access.
- Editor: Can create and update project content.
- Admin: Full workspace administration.

Role permissions themselves are not enforced or tested in this feature. Only the role selected and displayed in the pending invitation are in scope.

## QA Environment Context

Use the TestApp page `/team`. Each independently executed scenario receives a fresh browser context and therefore starts from the Initial State above. Execution must remain inside the active TestApp environment.

Stable UI identifiers are provided as implementation context:

| Element | Selector |
| --- | --- |
| Page heading | `#team-heading` |
| Member count | `#member-count` |
| Work email | `#invite-email` |
| Role selection | `#invite-role` |
| Submit invitation | `#send-invite-btn` |
| Validation message | `#invite-error` |
| Success message | `#invite-success` |
| Members table | `#member-table` |
| Members list | `#member-list` |
| Pending note | `#invitation-note` |
| Team navigation | `#nav-team` |

## Test Design Constraints

- Verify only behavior described in this document.
- Do not invent email delivery, permission enforcement, authentication, API, or persistence requirements.
- Prefer one behavior objective per generated test case.
- Observable text and table results are the source of truth.
- Generated browser steps must use the application's supported actions and the stable selectors above.
- Use the `/team` page for these selectors. Inspect the current page DOM before relying on selectors; do not substitute guessed selectors or selectors from another route.

## Out Of Scope

- Sending a real invitation email.
- Accepting, expiring, cancelling, or resending invitations.
- Removing members.
- Enforcing role permissions.
- Persisting invitations after a page reload.
- API, performance, accessibility, and security testing for this experiment.

## Known Functional Defect To Detect

The pending-invitation count is currently defective in the TestApp implementation. After two different valid invitations are added, both rows appear with `Pending` status, but the note still says `1 pending invitation.` R8 describes expected behavior; it is not a statement that the application currently passes it.

Reproduction steps: open `/team` in a fresh browser context; submit `qa.one@testapp.com` with any available role; submit `qa.two@testapp.com` with any available role; then confirm two new rows show `Pending` while the note incorrectly reports one pending invitation.

Expected: `2 pending invitations.` Actual: `1 pending invitation.` Report this as a functional defect and include the reproduction steps in the developer report.
