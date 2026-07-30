# Test Library

## Asset Lifecycle

Draft assets may run but require QA review. A clean successful run marks the current asset version Verified. A failed run remains Draft. An auto-healed pass becomes Review Required until QA approves the repaired steps.

## Step Readiness

Ready means validated browser steps are stored for the current test-case version and definition hash. Needs Preparation means AEGIS must generate and validate exact steps before execution. QA reviews prepared steps before running them.

## Plans And Dependencies

Review and run creates an immutable plan from selected asset IDs plus declared dependencies. Dependencies run first. Independent cases can be reordered. A plan does not silently add unrelated coverage.

## Quick Run

Quick run creates a one-case immutable plan. Ready assets start immediately. Assets needing preparation stop at plan review.
