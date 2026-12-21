# Changelog

All notable changes to this library are recorded here. Releases are tagged
`vMAJOR.MINOR.PATCH` (or `vMAJOR.MINOR.PATCH-preview.N` for preview archives),
and each tag has a matching section below.

## [Unreleased]

## [0.2.0]

### Added
- Pure zero-I/O bounded line-level LCS diff module (`src/core/diff.mjs`, re-exported from `src/index.mjs`): `MAX_LINE_PAIRS`, `diffLines`, `unifiedDiff`, and `addedText` with O(n) context marking and `DIFF_TOO_LARGE` memory bounds.
- Additive optional schema extensions (`src/core/schemas.mjs`, re-exported from `src/index.mjs`): frozen `FINDING_CONFIDENCES`, `SOURCE_LOCATION_PATTERN`, `Policy.dimensions`, `Policy.requireSourceCitation`, `Policy.requireRevisionChangeOnAccept`, `Finding.dimension`, `Finding.confidence`, and `Answer.humanDecision` (preserved across `priorRounds` and `openBlockers` in `src/core/dialogue.mjs`).
- Optional policy behavioral guards in `src/core/dialogue.mjs`: `UNCHANGED_TASK_ON_ACCEPT`, `MISSING_SOURCE_CITATION`, and blocking-finding `INVALID_FINDING_DIMENSION` with `prepareReview` `instructions` surfacing.

## [0.1.0-preview.1]

### Added
- Closed, versioned protocol schemas (`src/core/schemas.mjs`) covering task snapshots, policies, runner bindings, challenger requests/responses, findings, answers, resolutions, verdicts, and sessions.
- Pure zero-I/O readiness dialogue core (`src/core/dialogue.mjs`) with deterministic multi-round finding tracking, citation verification, changed-material gating, human-decision escalation, and `maxRounds` termination.
- Atomic local session store and exclusive PID/host lock (`src/store.mjs`) with owner-scoped permissions (`0700`/`0600`), symlink refusal, and dead-PID stale-lock recovery.
- Provider-neutral external-command runner (`src/runners/command.mjs`) with strict `envAllowlist` / `secretEnvNames` isolation, bounded output, timeout `SIGTERM` -> `SIGKILL` escalation, and secret redaction.
- Direct OpenAI-compatible HTTP runner (`src/runners/http.mjs`) and reference stdin/stdout wrapper (`examples/http-command-wrapper.mjs`) with redirect refusal, byte caps, `AbortSignal` cancellation, and zero implicit retries.
- Contained local Markdown/JSON task, context-file, policy, and answers loader (`src/loader.mjs`) with symlink/traversal/state-dir refusal and deterministic SHA-256 task revisions.
- Readiness triage CLI (`src/cli.mjs`, `bin/agent-task-triage.mjs`) and public `runCli` seam supporting `start`, `respond`, `status`, `inspect`, and `restart` with documented exit codes (`0`, `1`, `2`, `3`) and redacted `report.json` / `report.txt` outputs.
- Getting-started documentation (`README.md`), portable agent skill (`SKILL.md`), and offline-install packaging verification (`test/packaging.test.mjs`).
