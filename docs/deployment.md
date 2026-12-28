# Deployment and Upgrade Guide

This guide covers a repeatable deployment for Swear Review. Keep application
code, `config.yaml`, the SQLite database, and secrets separate.

## Deployment invariants

Every release must preserve these invariants:

- Node.js 24 is available at runtime.
- Git is at least 2.41 (partial clones).
- GitHub App secrets never enter the image, repository, command line, or logs.
- `/data` and the configured SQLite database survive application restarts.
- A release is not complete until `/healthz`, `/readyz`, and the logs are checked.

## Pi engine

Reviews are conversations inside the service process, so parallel PRs cost
little: on two cores, 16 PRs at once peaked at about 700 MB and averaged 0.2
cores. The limit on `workers.max_review_jobs` is the provider, which must accept
about three parallel requests per PR and `pi.split` group, plus one for each
finding being checked.

- Pi state lives in `<workers.workspace_dir>/pi-home`; the service user's own
  `~/.pi` is not read.
- Searching needs `rg` and `fd` (`fdfind`). The Docker image has both. Without
  them, Pi downloads the current releases from GitHub into `pi-home/bin`.
- Agents can only read, list and search files. Paths are resolved through
  symlinks first, and anything outside the PR checkout is refused.
- Each conversation sends its own UUID as `x-opencode-session` and
  `X-Session-ID`, and `swear-review` as its user agent. A gateway can use them to
  keep a conversation on one upstream key.
- `HTTP-Referer` and `X-OpenRouter-Title` name the app in OpenRouter's rankings. A
  gateway in between must forward both, or the usage is listed as Unknown.
  `X-OpenRouter-App-Visibility: hidden` keeps the app out of the public rankings.
- `pi.no_thinking_params` must really turn thinking off, or a pass that runs out
  of time thinks until it is cut and gives no result. Backends differ: behind a
  gateway that spreads sessions over several providers, send the same request with
  a dozen new session IDs and check that none returns `reasoning_content`. One
  provider can also reject what another needs, so list alternatives; the next one
  is used after an HTTP 400. For our CLIProxyAPI gateway:

  ```yaml
  pi:
    no_thinking_params:
      - { thinking: { type: disabled }, reasoning_effort: "off" }
      - { thinking: { type: disabled }, reasoning_effort: none }   # OpenRouter
  ```

- `pi.verify_model: claude-haiku-5-5` needs a gateway that also serves
  `/v1/messages`. In CLIProxyAPI, add an `api-keys.claude` entry per key and set
  `cloak.mode: never` on it, or the gateway rewrites the system prompt. The model
  must support adaptive thinking. In the log, `pi verification gave no verdict` with
  `useVerifyModel: true` is a check that fell back to the main model.
- Several API keys: let the gateway hold them. When a key runs out of quota in
  the middle of a review, CLIProxyAPI repeats the request with the next key and
  the conversation continues. After a dropped stream, or while every key is cooling
  down, a pass waits 5, 20, then 60 seconds and continues while its time allows.
  When every key is exhausted, the review fails with the provider's error; it
  never counts as reviewed.

## Free OpenCode model

With `opencode.enabled`, small public PRs are first reviewed by OpenCode's free
model. The prompts, time limits, merging and checks are the same as with Pi, and
`pi.verify_model` still checks findings through the gateway.

- Set `OPENCODE_FREE_KEYS` to one or more Console keys, separated by commas.
  A PR always uses the same account (PR number modulo the number of accounts).
- Free models are only offered to OpenCode itself, so each such review runs one
  `opencode serve` (version 2, tested with 2.6.7) with only `read`, `grep` and
  `glob`. It runs in `bwrap` and sees the checkout, the diff and its own home; the
  checkout's own OpenCode configuration, plugins and `AGENTS.md` are not loaded.
  A checkout with a symlink that leaves it is reviewed through the gateway, because
  OpenCode's `grep` follows such links.
- Private repositories, and those whose visibility is unknown, always use the
  gateway. OpenCode states that the provider of `deepseek-v4.1-flash-free` keeps
  no data and does not train on it; for some other free models it states the
  opposite, so check its [privacy section](https://opencode.ai/docs/console/models/#privacy)
  before you change `opencode.model`.
- An account allows about 200 requests a day (measured in December 2026; OpenCode
  does not publish the limit). When they are used up, it rests until 01:30 UTC. PRs
  above `opencode.max_changed_lines` go straight to the gateway.
- The free model has a context of 200,000 tokens instead of 1,000,000, and OpenCode
  summarizes longer conversations. Reviews with a prompt above 200,000 bytes use the
  gateway, because the summary would replace the diff.
- When the allowance ends or OpenCode fails during a review, the unfinished agents
  start again on the gateway keys, never on another account. The log says
  `free OpenCode model unavailable; the review continues on the gateway`, and
  the summary's `Engine:` line names both.
- A server needs 0.4 to 0.75 GB. `opencode.max_servers` limits how many run at
  once; further reviews use the gateway.
- The Docker image has neither OpenCode nor `bwrap`; this is for the systemd setup.
- To turn it off, set `opencode.enabled: false` and restart the service.

Releases before the removal of Alibaba Open Code Review (OCR) also read `ocr`,
`review.engine`, `llm.use_anthropic` and `llm.chatgpt_fallback`. These keys and
`OCR_BIN` are now ignored and can be deleted. The last commit with OCR is
`799cb33`; to roll back to it with Pi still active, keep `review.engine: pi`.

## Docker Compose (recommended)

### First deployment

```bash
cp .env.example .env
cp config.example.yaml config.yaml
# Copy the GitHub App PEM to the path referenced by docker-compose.yml.
chmod 600 .env github-app.private-key.pem

npm test
npm run typecheck
npm run build

docker compose up -d --build
curl -fsS http://127.0.0.1:3000/healthz
curl -fsS http://127.0.0.1:3000/readyz
```

The Compose file mounts:

- `./data` as persistent configuration/database storage;
- `./config.yaml` as the read-only central application config;
- the GitHub App private key as a read-only container secret.

Do not put the real `.env`, PEM, or database in a public repository. The
repository's `.gitignore` and `.dockerignore` are defense-in-depth, not a
replacement for checking `git status` before publishing.

### Upgrade

```bash
git pull --ff-only
npm ci
npm test
npm run typecheck
npm run build
docker compose up -d --build
curl -fsS http://127.0.0.1:3000/healthz
curl -fsS http://127.0.0.1:3000/readyz
docker compose logs --tail=100 swear-review
```

The image build itself verifies Git and the search tools. The CI workflow
runs the same image checks on every push and pull request.

### Rollback

Keep the previous image tag or build artifact until the new service has passed
its health and webhook smoke checks:

```bash
docker image ls swear-review
# Re-tag/run the previous known-good image, then:
docker compose up -d
curl -fsS http://127.0.0.1:3000/readyz
```

Do not delete or restore the SQLite database as part of an application rollback
unless the database schema migration itself is the problem. Back up the file
before any migration:

```bash
install -D -m 600 data/swear-review.db \
  "backups/swear-review-$(date -u +%Y%m%dT%H%M%SZ).db"
```

## Git-backed systemd deployment (Oracle)

The production checkout is `/opt/swear-review/app`. It must contain only
versioned application files from the canonical Git remote. Keep these runtime
files outside Git:

```text
/opt/swear-review/data/config.yaml
/opt/swear-review/data/.env
/opt/swear-review/data/github-app.pem
/opt/swear-review/data/swear-review.db
```

The service unit is versioned at
[`deploy/swear-review.service`](../deploy/swear-review.service). It runs as the
non-root `ubuntu` service user, points at the external data directory, and
includes the Oracle resource limits. The Oracle deploy script intentionally
uses these fixed paths and user; its only argument is the Git ref to deploy.
The service starts reclaiming memory at 7 GiB and is stopped at 8 GiB, which
leaves about 3.6 GB of the host for everything else. The other Oracle services
have no cap and can fill that, so reserve memory for SSH once per host to keep
logins working while the host is short of memory:

```bash
sudo systemctl set-property ssh.service MemoryMin=128M
sudo systemctl set-property systemd-logind.service MemoryMin=32M
sudo systemctl set-property dbus.service MemoryMin=32M
sudo systemctl set-property system.slice MemoryMin=256M
sudo systemctl set-property user.slice MemoryMin=256M
```

### Convert an existing copied deployment

Back up the data and keep the old application directory until the new checkout
passes health checks:

```bash
sudo install -d -m 700 /opt/swear-review/backups
sudo cp -a /opt/swear-review/data \
  "/opt/swear-review/backups/data-$(date -u +%Y%m%dT%H%M%SZ)"
sudo mv /opt/swear-review/app \
  "/opt/swear-review/app-pre-git-$(date -u +%Y%m%dT%H%M%SZ)"
git clone git@github.com:swear01/swear-review.git /opt/swear-review/app
sudo chown -R "$(id -un):$(id -gn)" /opt/swear-review/app
cd /opt/swear-review/app
```

Use the private repository URL that owns the application; do not use the
router repository for this checkout. Verify the remote before deploying:

```bash
git remote -v
git status --short
```

Then install the unit and run the repository's one-command deployment:

```bash
sudo install -m 0644 deploy/swear-review.service \
  /etc/systemd/system/swear-review.service
./scripts/deploy-oracle.sh main
```

`scripts/deploy-oracle.sh` refuses dirty or unexpected untracked checkouts,
fetches the requested ref, installs dependencies, runs tests/typecheck/build,
installs the unit, runs `daemon-reload`, restarts the service, and verifies
`/healthz` and `/readyz`. Do not hand-edit the production checkout or use
`rsync` for routine releases.

The environment file contains the secret values and must remain owner-only.
The deployment script enforces the modes on every release:

```bash
sudo chmod 600 /opt/swear-review/data/.env /opt/swear-review/data/github-app.pem
sudo systemctl is-enabled swear-review
sudo systemctl is-active swear-review
sudo journalctl -u swear-review --since '2 minutes ago' --no-pager
```

For rollback, keep the previous Git commit or release tag and run the same
script with that ref; the script checks out the fetched object detached, so
branches, tags, and commit-like refs use the same path. Confirm the database
schema is compatible first. Never restore the database merely because
application code was rolled back.

If several machines share a home or release directory (for example through
NFS), the binary is shared but each machine has its own process. Update the file
once, then restart the service on **every** machine. Verify the file hash and
health endpoint on every host; never assume a shared filesystem restarted a
running process.

## GitHub App verification

After deployment:

```bash
curl -fsS https://your-host.example/webhooks -X POST -d '{}' || true
```

The webhook endpoint should reject an unsigned request; that is expected. Use a
real GitHub App delivery or the repository's E2E procedure to verify the HMAC
path. Then check that a test PR produces:

- a Check Run;
- a sticky summary comment;
- inline comments when findings have valid positions;
- a successful empty review for a lockfile-only diff.

Do not use a production credential to test arbitrary untrusted repositories.
Keep `security.auto_review_external_prs: false` unless the quota and prompt
injection risks are understood.

## Troubleshooting

| Symptom | First checks |
| --- | --- |
| `/healthz` fails | service status, startup logs, port binding |
| `/readyz` fails | database path, permissions, disk space |
| `MISSING_CREDENTIAL` | `.env`/secret file exists, key name matches config |
| Review incomplete | `pi review pass gave no result` and `pi agent finished` log lines for the pass, its error, time and tokens |
| No webhook jobs | public HTTPS URL, App events, HMAC secret, delivery logs |
| Repeated/stale findings | check reviewed HEAD SHA and deduplication logs |

Never fix a credential error by placing a real key in `config.yaml` or a GitHub
comment. Rotate a credential immediately if it was ever committed or logged.
