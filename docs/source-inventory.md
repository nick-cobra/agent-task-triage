# Source Inventory

`agent-task-triage` is an independent, MIT-licensed, zero-runtime-dependency Node 22 ESM library. **Zero Cobra source files have been copied** into this repository; all code is authored independently from scratch.

## Cobra Triage Concept Dispositions

| Cobra concept | Disposition | Notes |
| --- | --- | --- |
| `triage-dialogue` | **Implemented independently (provider-neutral)** | Multi-round author/challenger readiness dialogue flow, redesigned as a pure, zero-I/O state machine. |
| `triage-rounds` | **Implemented independently (provider-neutral)** | Structured answers, challenger resolutions, and deterministic `ready` / `needs-input` verdict derivation. |
| `triage-input-transport` | **Implemented independently (provider-neutral)** | Explicit request/response payload boundary with strict schema validation and no vendor coupling. |
| `triage-engines` | **Excluded (Cobra/GitHub-specific)** | Hard-coded Codex/Claude CLI wiring is replaced by generic external-command and HTTP runners. |
| `triage-selection` | **Excluded (Cobra/GitHub-specific)** | Cobra-internal reviewer engine selection policy does not apply to a user-configured standalone CLI. |
| `triage-publication` | **Excluded (Cobra/GitHub-specific)** | GitHub issue comments, labels, and readiness markers are out of scope for v0.1 local triage. |
| `triage-set` | **Excluded (Cobra/GitHub-specific)** | GitHub epic-set coordination and native sub-issue checks are Cobra-specific. |
