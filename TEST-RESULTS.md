# Verification results — 29 December 2026

## Development environment

- .NET SDK 10.0.405, Node.js 24.24.0, Angular 22.3.4.
- Original backend and upgraded backend: builds passed with zero warnings/errors.
- Original and AI-upgraded Angular production bundles: builds passed.
- Original HTTP smoke tests: all seven scenario groups passed directly and through the Angular dev proxy: validation, idempotency/conflict, real CSV content and audit, transient retry, queued cancellation, bounded terminal failure, unknown ID.
- Isolated restart test passed: completed CSV remained available; interrupted work recovered with one durable committed result.
- AI assistant smoke tests: mock Ollama selected valid draft; no creation before confirmation; unknown/invalid/unselected tools were handled; approved report produced 30 filtered rows; replay reused the job; status was read from SQLite; explicit recognized status prompt with omitted model tool returned labelled C# fallback; unavailable Ollama produced a clear error and manual service health remained available.
- The real model was not run in the development environment, and the cloud browser could not render the local application.

## Vijay's Windows laptop

Local testing on 29 December 2026, using .NET SDK 11, Node.js 24.24.0 and Ollama Qwen3 0.6B.

- Angular dashboard and API ran locally. December 2026 / South completed with 30 rows on attempt 1.
- Simulated transient failure completed on attempt 2; audit showed retry scheduling.
- Replaying the last request ID returned the same job with no duplicate.
- Real Ollama selected `draft_report` and correctly proposed December 2026 / South. The user confirmed and the job completed.
- The small model did not select the status tool for two requests. A validated, labelled C# fallback was implemented and tested locally. Latest report status correctly returned December 2026 / South / Completed / Attempt 1 of 3.
- Five completed reports remained visible after backend restart. Full terminal-failure and abrupt-interruption testing was verified in development HTTP tests, not in the Windows browser session.
- No cloud hosting, public application deployment or production load test performed.

All records are fictional. No customer data or API keys are included.
