# agent-task-triage

An independent, provider-neutral, zero-dependency Node 22 ESM library and CLI for
multi-round readiness triage of agent tasks.

`agent-task-triage` challenges task specifications before implementation starts:
it sends a structured task snapshot and project policy to a configured AI runner
(either an external command or an OpenAI-compatible HTTP endpoint), tracks
blocking findings across rounds, verifies cited revisions, and persists
authoritative local session state plus redacted JSON and text reports.

## Requirements

- Node.js `>= 22.0.0` (ESM, zero runtime or dev dependencies).

## Install

Install from a packed preview tarball offline:

```sh
npm install --offline --ignore-scripts ./agent-task-triage-0.1.0-preview.1.tgz
```

Or install from the tagged GitHub release (note: `v0.1.0-preview.1` is tagged on `main` post-merge):

```sh
npm install github:nick-cobra/agent-task-triage#v0.1.0-preview.1
```

No global instruction files or repository hooks are required.

## Quick start

### 1. Choose a runner policy

**Option A: Direct OpenAI-compatible HTTP runner (`policy.json`)**

```json
{
  "version": 1,
  "rules": [
    "Every task must specify acceptance criteria and verification steps."
  ],
  "runner": {
    "type": "http",
    "endpoint": "https://api.example.com",
    "model": "gpt-4.1-mini",
    "apiKeyEnv": "TRIAGE_API_KEY",
    "timeoutSeconds": 120
  }
}
```

**Option B: External-command runner (`policy.json`)**

Any executable that reads a `ChallengerRequest` JSON document on `stdin` and
writes a `ChallengerResponse` JSON document on `stdout` works. You can also use
the bundled reference wrapper `node_modules/agent-task-triage/examples/http-command-wrapper.mjs`:

```json
{
  "version": 1,
  "rules": [
    "Every task must specify acceptance criteria and verification steps."
  ],
  "runner": {
    "type": "command",
    "executable": "node",
    "args": [
      "node_modules/agent-task-triage/examples/http-command-wrapper.mjs",
      "--endpoint",
      "https://api.example.com",
      "--model",
      "gpt-4.1-mini",
      "--api-key-env",
      "TRIAGE_API_KEY"
    ],
    "secretEnvNames": ["TRIAGE_API_KEY"],
    "timeoutSeconds": 120
  }
}
```

### 2. Create `task.md`, export your key, and run the triage workflow

Before running `start`, create a minimal `task.md` (with a `# Heading` and task
description), replace the placeholder `endpoint` and `model` in `policy.json`
with your provider's values, and export `TRIAGE_API_KEY` in your shell.

For local installs, run these commands via `npx agent-task-triage ...` or with
`node_modules/.bin` on `PATH`:

```sh
agent-task-triage --version
agent-task-triage --help
agent-task-triage start --task task.md --policy policy.json --session my-task
agent-task-triage status --session my-task --json
agent-task-triage inspect --session my-task
agent-task-triage respond --session my-task --answers answers.json --policy policy.json --task task.md
agent-task-triage restart --session my-task --task task.md --policy policy.json
```

When `start` returns exit code `2` (`in-progress`), update `task.md`, write your
per-finding dispositions to `answers.json`:

```json
[
  {
    "findingId": "F1",
    "disposition": "accepted",
    "explanation": "Added explicit acceptance criteria to task.md.",
    "citation": {
      "path": "task",
      "quote": "Must return exit code 0 when ready"
    }
  }
]
```

Then run `respond` until the verdict becomes `ready` (exit `0`) or `needs-input`
(exit `3`).

### Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Success (`--version`, `--help`, `status`, `inspect`, or mutating command ending in `ready`). |
| `1` | Error or refusal (invalid flags, schema/loader/store/lock/runner failure, timeout, abort, or secret-echo refusal). |
| `2` | Mutating command (`start`, `respond`, `restart`) ended in `in-progress` (open blockers remain). |
| `3` | Mutating command ended in `needs-input` (human decision required or `maxRounds` exhausted). |

### Programmatic usage (`runCli`)

```js
import { runCli } from "agent-task-triage";

const result = await runCli(
  ["start", "--task", "task.md", "--policy", "policy.json", "--json"],
  { cwd: process.cwd(), env: process.env },
);
console.log(result.exitCode, result.verdict);
```

## Optional agent skill

This package ships a portable `SKILL.md` at the package root
(`node_modules/agent-task-triage/SKILL.md`). Adopting it is completely optional;
agents that support `SKILL.md` can load it without modifying any global
instructions.

## Known v0.1 limitations

- **Local filesystem state only:** Sessions are persisted under `--state-dir` (default `.agent-task-triage`); there is no remote sync or multi-user server.
- **Single-host stale-lock recovery:** `withSessionLock` automatically recovers locks left by dead PIDs on the same host; a stale lock from another host remains `LOCK_HELD` until removed manually.
- **Non-concurrent filesystem tree assumption:** Task/context containment checks (`realpath` + `lstat` + `O_NOFOLLOW`) assume the workspace tree is not mutated concurrently during a load; directory-swap TOCTOU races and hard links are out of scope.
- **Direct HTTP runner subset:** Uses OpenAI-compatible `POST <endpoint>/v1/chat/completions` with `response_format: { type: "json_object" }`, refusing redirects and remote plain `http://` endpoints (loopback `http://` is allowed for local fixtures).
- **Zero implicit retries:** Runner timeouts, network errors, and malformed responses fail immediately with exit `1` without modifying `session.json`.

## Second-user trial checklist

- [ ] Install the packed tarball offline (`npm install --offline --ignore-scripts ./agent-task-triage-0.1.0-preview.1.tgz`) into a clean non-Git directory on Node 22.
- [ ] Run `npx agent-task-triage --version` and confirm it prints `0.1.0-preview.1`.
- [ ] Run a task through `start` -> `status` -> `inspect` -> `respond` -> `restart` using either a command policy or an OpenAI-compatible HTTP policy.
- [ ] Run a live hosted-provider smoke test against a real OpenAI-compatible HTTP endpoint with an exported API key via **both** the direct `http` runner policy and the packaged `examples/http-command-wrapper.mjs` `command` policy, confirming exit code `0`, `2`, or `3`, `report.json` written, and zero secret values leaked in state or reports.
- [ ] Confirm `report.json` and `report.txt` are created under `.agent-task-triage/sessions/<encoded>/` and contain zero raw API keys or configured secrets.
- [ ] Confirm a runner failure or timeout exits `1` and leaves `session.json` unchanged.

## Development

Run the full test suite with:

```sh
npm test
```

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## Licence

[MIT](LICENSE).
