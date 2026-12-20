---
name: agent-task-triage
description: Run provider-neutral readiness triage on a task specification before implementation using the agent-task-triage CLI.
---

# Agent Task Triage Skill

Use `agent-task-triage` to challenge a task specification before writing code,
resolve blocking gaps across structured rounds, and record an auditable
readiness verdict locally.

## Prerequisites

- Node.js 22+ with `agent-task-triage` installed in the project (`node_modules/.bin/agent-task-triage`). For local installs, invoke commands via `npx agent-task-triage ...` or with `node_modules/.bin` on `PATH`.
- A local task file (`.md` or `.json`) and a project policy file (`policy.json`) configuring either a `command` or `http` runner.
- Any required runner secret environment variable exported in the shell (never written into policy files, task files, or answers).

## Workflow

1. **Start a triage session:**

```sh
agent-task-triage start --task task.md --policy policy.json --session task-1 --json
```

2. **Check the exit code (for mutating commands `start`, `respond`, `restart`):**
   - `0` (`ready`): The task is ready to implement.
   - `2` (`in-progress`): Open blocking findings remain. Read the blockers from the JSON output or via `inspect`.
   - `3` (`needs-input`): A human decision is required or `maxRounds` was reached. Stop and ask the user for input before continuing.
   - `1` (error or refusal): Read `stderr` for the error code and fix the configuration, input, or runner issue. Do not treat exit `1` as `ready`.
   - Note: read-only `status` and `inspect` always exit `0` for any valid stored session regardless of verdict, so always read readiness from the `verdict` field.

3. **Inspect current session state (read-only):**

```sh
agent-task-triage status --session task-1 --json
agent-task-triage inspect --session task-1 --json
```

4. **Address blocking findings and respond:**
   - Update `task.md` (and/or context files) to close each accepted finding.
   - Write `answers.json` covering every open blocking finding:

```json
[
  {
    "findingId": "F1",
    "disposition": "accepted",
    "explanation": "Specified the timeout and failure behavior in task.md.",
    "citation": {
      "path": "task",
      "quote": "Requests time out after 30 seconds"
    }
  }
]
```

   - Submit the next round:

```sh
agent-task-triage respond --session task-1 --answers answers.json --policy policy.json --task task.md --json
```

5. **Restart an assessment when scope changes:**

```sh
agent-task-triage restart --session task-1 --task task.md --policy policy.json --json
```

## Safety rules

- Never edit `session.json` by hand to force a `ready` verdict.
- Never embed API keys or secrets in `task.md`, `policy.json`, or `answers.json`.
- If a command exits `3` (`needs-input`), surface the blocking question to the user rather than guessing.
