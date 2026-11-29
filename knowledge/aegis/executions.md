# Executions

## Active Execution

Active shows browser steps, run notes, evidence, healing decisions, and completion status. Execution continues when QA visits another workspace, and the global active-run bar returns to the live run.

## Execution Evidence

History preserves scenario outcomes, failed steps, errors, healing changes, duration, and the immutable plan snapshot when available. Older records may contain limited evidence.

## Failure And Healing

AEGIS distinguishes clean passes, failures, and healed passes. Unknown failures require manual review. Auto-healing is offered only for eligible automation failures. A healed pass remains Review Required until QA accepts the repaired steps.

## Text Assertion Behavior

Both `assertText` and `expect` with a text value check rendered text on a visible element. Hidden descendant text cannot satisfy a text assertion. Expected text is treated as literal content, including quotation marks. Checks retry for up to five seconds to allow asynchronous updates; the action itself is not repeated. Failure messages include the selector, expected text, and last observed text. Text checks use substring matching, and select controls continue to check the selected value or label.
