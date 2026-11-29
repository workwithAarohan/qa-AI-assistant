# Test Design

## Design Workflow

Test Design follows Context, Cases, Plan, Run, and Promote. A meaningful title and testing goal are required before analysis. Requirements, test data, conversation, and uploaded documents remain private to the design.

## Proposed Cases

Generated cases are temporary proposals. QA can edit, accept, reject, or add cases before preparing browser steps. They do not enter Test Library automatically.

## Promotion

Promotion is case-by-case. Promoted cases become Draft Test Library entries under an existing or new feature. Unpromoted cases remain isolated in the design.

## Expected Outcome Checks

When an expected result names one selector and quotes its expected text, prepared steps must assert that full text against that selector. Visibility alone, a partial phrase, or text assigned to a different outcome is insufficient. Multiple explicit messages for the same selector each need a check. Existing prepared plans must be revalidated when the grounding version changes.

This check covers explicit text outcomes. It does not establish semantic correctness for unstructured requirements or infer which text belongs to which element when a result names multiple selectors. QA must review those assertions.
