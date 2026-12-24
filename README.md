# Swear Review

A self-hosted GitHub App that gives every pull request an independent AI review
through [Alibaba Open Code Review (OCR)](https://github.com/alibaba/open-code-review)
and an OpenAI-compatible LLM endpoint. It publishes native GitHub inline
comments, a sticky summary, and a Check Run.

Swear Review is deliberately a thin product layer:

```text
GitHub PR webhook
      │
      ▼
checkout → queue → OCR 1.9.x → findings
      │                         │
      └────── GitHub API ◀──────┘
              │
              ├─ inline review comments
              ├─ sticky summary comment
              ├─ Swear Review Check Run
              └─ optional AI Review Gate (any configured provider may pass)
```

## Features

- **Zero target-repository setup** — install the GitHub App; target repositories
  do not need Actions, a config file, or a dependency.
- **Incremental push reviews** — opening, reopening, or marking a PR ready reviews
  the complete merge-base-to-HEAD range; a push reviews only the commits since
  the last successful review. A force-push, or a repository with a gate, gets a
  full review.
- **Native GitHub output** — inline comments, one deduplicated sticky summary,
  and a Check Run.
- **Duplicate suppression** — repeated full reviews do not spam the same finding.
- **Optional merge gates** — `off`, `check`, or `managed` per repository.
- **Abuse protection** — automatic reviews of external contributors are disabled
  by default, and manual commands require repository write-level permission.
- **Docs-only PR support** — OCR's `status: skipped` result is treated as a
  successful empty review when no selectable files exist.
- **Fail-closed infrastructure errors** — provider, checkout, OCR, and GitHub
  publication failures do not become fake successful reviews.

## Architecture

| Layer | Implementation |
| --- | --- |
| Runtime | Node.js 24 + TypeScript |
| GitHub | `@octokit/app`, `@octokit/webhooks` |
| HTTP | Fastify |
| Persistence | SQLite (`node:sqlite`) |
| Review engine | `@alibaba-group/open-code-review@1.14.11` |
| Model endpoint | OpenCode Go by default, `deepseek-v4-flash` |
| Deployment | Docker Compose or a systemd service |

The OCR release is pinned because its JSON output is a compatibility boundary.
The adapter has a real-output contract fixture and must be updated deliberately
when OCR changes.

## Requirements

- Node.js 24 or newer
- Git 2.41 or newer (required by OCR's partial-clone workflow)
- Docker Engine + Compose (recommended), or Node.js and the OCR CLI
- A GitHub App with a publicly reachable HTTPS webhook endpoint
- An OpenAI-compatible LLM endpoint and server-side credential

## Quick start with Docker

### 1. Create the GitHub App

Create an app at <https://github.com/settings/apps/new> with:

**Repository permissions**

| Permission | Access | Purpose |
| --- | --- | --- |
| Metadata | Read | Repository metadata |
| Contents | Read | Checkout and inspect source |
| Pull requests | Read & write | Reviews and inline comments |
| Issues | Read & write | Conversation commands and summary |
| Checks | Read & write | Check Runs |
| Commit statuses | Read & write | Required-status compatibility |
| Administration | Read & write | Optional `managed` gate rulesets only |

**Webhook events**

- `pull_request`
- `issue_comment`
- `check_run`
- `status`
- `installation`
- `installation_repositories`
- `repository`

Use a long random webhook secret. Download the App's private key once and
store it outside Git.

### 2. Prepare local configuration

```bash
cp .env.example .env
cp config.example.yaml config.yaml
# Put the downloaded key at the path configured by GITHUB_APP_PRIVATE_KEY_PATH.
```

Set the values in `.env`:

```dotenv
GITHUB_APP_ID=123456
GITHUB_APP_PRIVATE_KEY_PATH=./github-app.private-key.pem
GITHUB_WEBHOOK_SECRET=replace-with-a-long-random-secret
OPENCODE_GO_KEY=sk-example-do-not-use
```

The example values are placeholders. Never commit `.env`, the PEM file, a real
webhook secret, or an LLM credential.

### 3. Start the service

```bash
docker compose up -d --build
curl -fsS http://127.0.0.1:3000/healthz
curl -fsS http://127.0.0.1:3000/readyz
```

The Compose setup persists `config.yaml` and the SQLite database under `data/`.
Review workspaces under `/tmp/swear-review` are temporary and cleaned after each
job.

The webhook URL configured in GitHub must route to the service's `/webhooks`
endpoint. A stable HTTPS endpoint is recommended for production; temporary
Quick Tunnels are suitable only for local testing.

## Configuration

`config.yaml` is the central configuration source. Target repositories do not
need a configuration file.

Important defaults:

```yaml
review:
  auto: true
  default_mode: full
  engine: ocr           # ocr | pi, see "Review engines"
  review_drafts: false
  triggers:
    opened: true
    synchronize: true
    reopened: true
    ready_for_review: true

ocr:
  version: "1.14.11"
  concurrency: 16       # fixed per deployment; no adaptive fallback
  timeout_minutes: 15   # per-task deadline is this x review rounds
  # effort: medium      # low | medium | high = 1 | 2 | 3 review rounds
  hard_timeout_minutes: 45

pi:                     # used when the engine is pi
  find_seconds: 240
  verify_seconds: 75
  split: 1

publication:
  deduplicate: true
  sticky_summary: true
  comment_batch_size: 50

security:
  auto_review_external_prs: false

gate:
  mode: off             # off | check | managed
  strategy: single      # single | any
  check_name: "AI Review Gate"
  # integration_id: 4555972  # optional App ID pin for managed rulesets
  providers: []         # required when strategy is any
  block_categories: [bug, security]
  fail_closed_on_review_error: true
```

`ocr.concurrency` is fixed for each process configuration; the service does not
silently fall back from 16 to 8 or 4. Smaller deployments may choose a lower
explicit value after measuring their memory and provider limits.
OCR 1.13.8 removed `ocr review --tools`, so the former no-search tool set
(`ocr.tools_file`) is gone, and a config that still sets it fails at startup.
Protection on very large PRs now relies on OCR's own `file_read` result bounds
and the token budget, not on removing `code_search`.

OCR reviews CUDA (`.cu`, `.cuh`) and HIP (`.hip`) files natively with its
built-in GPU rules. These are static checks; they do not replace GPU tests.

DeepSeek remains the primary model. Optional `llm.chatgpt_fallback` retries the
same commit range once after OCR reports exhausted HTTP 429 retries and only
provider failures. Both attempts share the original hard timeout and fixed
concurrency. Other errors do not trigger fallback. ChatGPT credentials stay in a
private persistent auth store; see [setup and limits](docs/deployment.md#chatgpt-quota-fallback).

Repository overrides use the precedence:

```text
safe defaults < global config < repository glob < exact repository
```

Example:

```yaml
repositories:
  "example-org/critical-*":
    gate:
      mode: managed
  "example-org/experimental-project":
    review:
      auto: false
```

### Review engines

`review.engine` selects the engine, globally or per repository
(`repositories."owner/repo".review.engine`), so one repository can try `pi`
while the others stay on `ocr`.

- **`ocr`** (default) — Alibaba Open Code Review, run as one process per PR.
- **`pi`** — read-only [Pi](https://github.com/earendil-works/pi) agents inside
  the service process. Three agents read the checkout in parallel for wrong
  results, state over time, and broken contracts. A separate agent then tries to
  refute each finding, and a last step merges duplicates.

The Pi engine:

- reviews documentation too, so a docs-only PR is not `skipped`;
- stops each pass near `pi.find_seconds` and has it answer from its notes. A pass
  without an answer is retried once; if that fails, the review is incomplete and
  the check fails like a partial OCR run;
- does not review binaries and lockfiles. The largest files beyond 800,000 diff
  characters are read by the agents instead of attached; the summary names both;
- needs a DeepSeek-style chat-completions endpoint (`llm.use_anthropic: false`)
  and does not use `llm.chatgpt_fallback`, `.opencodereview/rule.json` or any
  `ocr.*` setting;
- reads the same `.opencodereview/background.md` (first 8,000 bytes).

`pi.split: 2` to `4` divides the changed files among more agents. With a lower
`find_seconds` this is faster, but in our comparison it found less and reported
more noise.

### Merge gates

- **`off`** — findings are published, the Check Run succeeds, and merging is
  unaffected. Infrastructure failures still fail the Check Run.
- **`single` strategy** — the configured blocking categories make the Swear
  Review Check Run fail. GitHub can enforce it if `Swear Review` is marked as a
  required check.
- **`any` strategy** — the service publishes one `AI Review Gate` Check Run and
  evaluates every configured provider against the exact PR HEAD SHA. One
  provider with an explicit `success` is enough for the gate to pass; the gate
  fails only when every configured provider has reached a non-success terminal
  result. While no provider has passed and at least one is still pending, the
  gate remains in progress.
- **`managed`** — the service creates or updates a repository ruleset requiring
  the configured gate check. For `strategy: any`, require only `AI Review Gate`
  and remove individual provider checks (including `Swear Review`) from branch
  protection; GitHub otherwise applies its normal AND semantics. This needs
  `Administration: write` and may be unavailable on some GitHub plans.

Provider checks and commit statuses must be emitted for the current HEAD SHA.
Pin check providers with `app_id` or `app_slug`, and status providers with
`creator_login`; an unpinned provider is rejected by configuration. Only an
explicit successful check/status counts; `neutral`, `skipped`, comments,
reactions, and a `COMMENTED` pull-request review do not count as a pass. Cursor
Bugbot publishes a `Cursor Bugbot` Check Run. Native Codex Cloud and Gemini Code
Assist reviews currently publish GitHub comments/reviews rather than a stable
successful check, so configure a Codex/Gemini Action or status bridge before
including them in a hard gate.

### OCR status `skipped`

OCR can return `status: skipped` with `Review skipped: no items were selected.`
when a diff contains no selectable review files, such as a documentation-only
PR. Swear Review treats that as a successful empty review, publishes the reason
in the summary and Check Run, and does not block the PR.

## Using the bot

Repositories can commit `.opencodereview/background.md` to supply requirements
via OCR's `--background-file`. The file must resolve to a regular file inside
the checkout. This is contributor-controlled context from the PR head, like
OCR's repository rules; it is not a trusted reviewer policy. Include changes to
this file in review and validate findings against the approved requirements.
Keep the background concise: OCR recommends at most 2,000
characters and rejects content over 8,000 characters. For spec-to-RTL reviews,
summarize the approved behavior and name the tracked refined spec, decision
log, architecture, RTL, and verification files for the reviewer to read.

OCR reads `.opencodereview/rule.json` automatically. Its `include` patterns can
enable Markdown and testbenches, but cannot restore files filtered earlier by
`.gitignore`; review deliverables must be tracked and not ignored. Keep the
built-in Verilog rules unless a project deliberately replaces them.

Partial/cancelled results, failed coverage items, and nonzero OCR exits are
review failures. Available findings are still published, but these runs do not
advance the last successful review SHA. The check fails by default, or stays
neutral when `fail_closed_on_review_error` is disabled. A skipped review still
means no files were selected, and a successful check with `gate.mode: off`
means execution succeeded, not that there were no findings.

Automatic reviews run for the configured pull-request events. Each automatic
review covers the full merge-base-to-HEAD range.

Commands are entered as PR conversation comments:

| Command | Effect |
| --- | --- |
| `/swear-review` | Full PR review |
| `/swear-review full` | Full PR review |
| `/swear-review incremental` | Review `last successful review → HEAD`; falls back to full |
| `/swear-review status` | Show head, review, job, gate, OCR, and model state |
| `/swear-review help` | Show available commands |

Manual commands require OWNER, ADMIN, MAINTAIN, or WRITE permission. External
contributors cannot consume the configured model quota by default.

Re-running a Swear Review check reviews the full PR; requests for a closed PR
or an older head are ignored.

## Deployment and upgrades

See **[`docs/deployment.md`](docs/deployment.md)** for:

- Docker and Git-backed systemd deployment
- secret handling and backups
- OCR upgrades and contract tests
- safe release/rollback steps
- health and readiness verification
- production troubleshooting

The Oracle release path is `./scripts/deploy-oracle.sh <ref>`; it fetches a clean
Git checkout, runs the test/build gate, reloads systemd, restarts the service,
and verifies both health endpoints.

The short version for an OCR or application release is:

```bash
npm ci
npm test
npm run typecheck
npm run build
docker compose up -d --build
curl -fsS http://127.0.0.1:3000/healthz
curl -fsS http://127.0.0.1:3000/readyz
```

## Development

```bash
npm ci
npm test
npm run typecheck
npm run build
npm run dev
```

The test suite covers command parsing, config precedence, queue superseding,
deduplication, gate policy, webhook validation, OCR contract parsing, and the
full webhook → queue → checkout → OCR → publication pipeline.

When upgrading OCR:

1. Install the candidate OCR version in an isolated environment.
2. Capture representative JSON for complete, failed, partial, cancelled, and
   skipped runs.
3. Update the adapter contract and fixtures.
4. Run the full test suite and Docker verification workflow.
5. Only then change the pinned version in `Dockerfile`, `package.json`, and
   `config.example.yaml`.

The `ocr-v1.14.11-*.json` contract fixtures are captures from isolated runs of
the real binary against a local stub LLM: complete, provider-failed, token-budget
partial, cancelled, skipped, and HTTP 429 (quota). OCR exits non-zero for failed,
cancelled and quota runs and 0 for complete, skipped and budget-only partial runs;
the worker parses stdout regardless of the exit code.

## Operational endpoints

| Endpoint | Purpose |
| --- | --- |
| `GET /healthz` | Process liveness |
| `GET /readyz` | Readiness, including SQLite availability |
| `GET /metrics` | Prometheus-style basic counters |

Logs are structured JSON. Secrets are redacted by key name and are never
included in GitHub comments.

## Security

Read [`SECURITY.md`](SECURITY.md) before deploying. In particular:

- keep GitHub App private keys, webhook secrets, and LLM credentials in the
  server environment or a secret manager;
- do not expose `/webhooks` without HTTPS and the configured HMAC secret;
- keep `auto_review_external_prs: false` unless you intentionally accept the
  model-quota and prompt-injection risk;
- keep the SQLite database and runtime data directory private.

## E2E verification

The reusable acceptance checklist is in
[`docs/E2E-CHECKLIST.md`](docs/E2E-CHECKLIST.md). It intentionally uses
placeholders for App IDs, installation IDs, accounts, repositories, and webhook
URLs so the document can be published safely.

## License

MIT. See [`LICENSE`](LICENSE).
