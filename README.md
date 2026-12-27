# Swear Review

A self-hosted GitHub App that gives every pull request an independent AI review
from read-only [Pi](https://github.com/earendil-works/pi) agents and an
OpenAI-compatible LLM endpoint. It publishes native GitHub inline
comments, a sticky summary, and a Check Run.

Swear Review is deliberately a thin product layer:

```text
GitHub PR webhook
      │
      ▼
queue → checkout → find → merge duplicates → verify
                                               │
              ┌────── GitHub API ◀─────────────┘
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
- **Empty reviews pass** — a PR that changes only binaries or lockfiles is a
  successful review without findings. Documentation is reviewed.
- **Fail-closed infrastructure errors** — provider, checkout, review, and GitHub
  publication failures do not become fake successful reviews.

## Architecture

| Layer | Implementation |
| --- | --- |
| Runtime | Node.js 24 + TypeScript |
| GitHub | `@octokit/app`, `@octokit/webhooks` |
| HTTP | Fastify |
| Persistence | SQLite (`node:sqlite`) |
| Review engine | `@earendil-works/pi-coding-agent`, in the service process |
| Model endpoint | OpenCode Go by default, `deepseek-v4-flash` |
| Deployment | Docker Compose or a systemd service |

## Requirements

- Node.js 24 or newer
- Git 2.41 or newer (partial clones)
- Docker Engine + Compose (recommended), or Node.js with `rg` and `fd`
- A GitHub App with a publicly reachable HTTPS webhook endpoint
- A DeepSeek-style chat-completions LLM endpoint and server-side credential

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
  review_drafts: false
  triggers:
    opened: true
    synchronize: true
    reopened: true
    ready_for_review: true

pi:
  find_seconds: 240     # soft time limit of each finding pass
  verify_seconds: 75    # soft time limit for checking one finding
  # verify_model: claude-haiku-5-5   # optional separate model that checks findings
  split: 1              # 1-4 groups of files, three passes each

opencode:
  enabled: false        # OpenCode's free model first, for small public PRs
  max_changed_lines: 500
  max_servers: 3        # concurrent, up to about 750 MB each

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

### How a review works

Three agents read the checkout in parallel for wrong results, state over time,
and broken contracts. Reports of the same problem are then merged, and a separate
agent tries to refute each problem and rates its severity.

- A pass stops near `pi.find_seconds` and answers from its notes. PRs under 400
  changed lines get proportionally less, down to 110 seconds, unless a file is too
  large to attach. A pass without an answer is retried once; if that fails, the
  review is incomplete.
- `pi.verify_model` names a Claude model for that check, served by the Messages API
  of the `llm.url` gateway. The main model decides when it refuses or fails.
- A finding that depends on how a tool, library or system behaves, with nothing in
  the repository to show it, is published as `medium` at most.
- `pi.split: 2` to `4` divides the changed files into groups of similar size that
  each get their own three passes. Large PRs are read more closely, at the cost of
  more parallel model requests; a PR with one file stays at three passes.
- `opencode.enabled` lets OpenCode's free model review small public PRs before the
  `llm.url` keys are used. When it stops, the same review continues on those keys;
  see [deployment](docs/deployment.md#free-opencode-model).
- Binaries and lockfiles are not reviewed. The largest files beyond 800,000 diff
  characters are read by the agents instead of attached; the summary names both.

An incomplete review still publishes its findings, but does not advance the last
successful review SHA. The check fails, or stays neutral when
`fail_closed_on_review_error` is disabled. With `gate.mode: off`, a successful
check means that the review finished, not that there were no findings.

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

## Using the bot

Repositories can commit `.opencodereview/background.md` to supply requirements;
the first 8,000 bytes are used. The file must resolve to a regular file inside
the checkout. This is contributor-controlled context from the PR head, not a
trusted reviewer policy. Include changes to this file in review and validate
findings against the approved requirements. For spec-to-RTL reviews, summarize
the approved behavior and name the tracked refined spec, decision log,
architecture, RTL, and verification files for the reviewer to read.

Automatic reviews run for the configured pull-request events. Each automatic
review covers the full merge-base-to-HEAD range.

Commands are entered as PR conversation comments:

| Command | Effect |
| --- | --- |
| `/swear-review` | Full PR review |
| `/swear-review full` | Full PR review |
| `/swear-review incremental` | Review `last successful review → HEAD`; falls back to full |
| `/swear-review status` | Show head, review, job, gate, engine, and model state |
| `/swear-review help` | Show available commands |

Manual commands require OWNER, ADMIN, MAINTAIN, or WRITE permission. External
contributors cannot consume the configured model quota by default.

Re-running a Swear Review check reviews the full PR; requests for a closed PR
or an older head are ignored.

## Deployment and upgrades

See **[`docs/deployment.md`](docs/deployment.md)** for:

- Docker and Git-backed systemd deployment
- secret handling and backups
- safe release/rollback steps
- health and readiness verification
- production troubleshooting

The Oracle release path is `./scripts/deploy-oracle.sh <ref>`; it fetches a clean
Git checkout, runs the test/build gate, reloads systemd, restarts the service,
and verifies both health endpoints.

The short version for a release is:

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
deduplication, gate policy, webhook validation, the Pi engine against a fake model
server, and the full webhook → queue → checkout → review → publication pipeline.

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
