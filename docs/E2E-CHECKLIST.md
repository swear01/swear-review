# Real-World E2E Checklist

This checklist verifies the deployed GitHub App against a private test
repository. It complements the local unit/integration suite.

> **Public-repository hygiene:** deployment-specific App IDs, installation IDs,
> account names, repository names, webhook URLs, tunnel URLs, and credentials are
> intentionally omitted from this document. Fill them in only in a private
> operator copy.

## Environment

| Item | Value |
| --- | --- |
| GitHub account | private operator account |
| GitHub App | `Swear Review` |
| App ID / installation | private deployment values |
| Webhook URL | stable HTTPS `/webhooks` endpoint or temporary test tunnel |
| Service | production Docker or systemd deployment |
| LLM | configured OpenAI-compatible endpoint and model |
| Engine | Pi version from `package.json` |
| Test repository | private E2E repository owned by the operator |

## A. Installation and automatic review

| # | Step | Expected result |
| --- | --- | --- |
| A1 | Install the GitHub App on a test account | Installation succeeds with intended repository selection |
| A2 | Open a PR with a deliberately planted code bug | `pull_request.opened` enqueues a full review |
| A3 | Wait for completion | Check Run is created and completed |
| A4 | Inspect the reviewed range | It covers merge-base → current HEAD |
| A5 | Inspect findings | Inline comments use the correct file and line |
| A6 | Inspect the summary | One sticky summary contains counts and status |

## B. Model and runtime contract

| # | Step | Expected result |
| --- | --- | --- |
| B1 | Inspect startup logs | Engine version, model, and job limit are visible |
| B2 | Inspect the `pi agent finished` log lines | Three passes per `pi.split` group, one check per finding |
| B3 | Inspect the Check Run | Model and engine version are reported |
| B4 | Inspect provider traffic | The request reaches the configured endpoint; no key is logged |

## C. Re-push and deduplication

| # | Step | Expected result |
| --- | --- | --- |
| C1 | Push a second commit | Only the new commit is reviewed (incremental) |
| C2 | Push while a review is running | The stale run is cancelled or discarded |
| C3 | Compare summaries/comments | Duplicate findings are not reposted |
| C4 | Create enough findings to exceed one batch | Review comments are published in bounded batches |

## D. Manual commands

| Command | Expected result |
| --- | --- |
| `/swear-review full` | Full PR review is enqueued for an authorized user |
| `/swear-review incremental` | Reviews last-successful HEAD → current HEAD, or falls back to full |
| `/swear-review status` | Reports current head, review, job, gate, engine, and model state |
| `/swear-review help` | Lists available commands |
| Same commands from a read-only user | Command is denied and no model job is created |

## E. Merge gates

Run the test repository through each mode:

- `gate.mode: off`: findings publish and the Check succeeds; merging is unaffected.
- `gate.mode: check`: configured blocking categories make the Check fail.
- `gate.mode: managed`: the App creates/updates the required-status ruleset when
  the GitHub plan and App permissions allow it.
- `gate.strategy: any`: `AI Review Gate` passes when any configured provider
  reports `success` for the current HEAD; it remains pending until then and
  fails only after every provider reaches a non-success terminal result.
- Any-provider ruleset requires only `AI Review Gate`; individual provider
  checks must not also be required.
- A provider result from an older HEAD does not satisfy the gate.
- Managed-gate permission/plan failure: review publication continues and the
  gate reports unavailable instead of killing the review.

## F. Failure and cleanup

- Provider or review failure produces a failed Check Run when fail-closed is enabled.
- Failed reviews do not publish fake findings or fake success.
- A newer HEAD cannot receive comments from an older review.
- `/readyz` reports the database state correctly.
- Temporary checkout/workspace directories are removed after the job.
- The private E2E repository remains private and contains no production secret.

## G. Nothing to review

Open a PR that changes only a lockfile: zero findings, the summary includes the
skip reason, the Check Run concludes `success`, and the run is recorded as a
successful review.

## Acceptance checklist

- [ ] GitHub App installed with only the permissions required by the deployment
- [ ] Webhook delivery succeeds with HMAC validation enabled
- [ ] Private E2E repository used; no secrets committed
- [ ] Automatic full review succeeds
- [ ] Inline comments, sticky summary, and Check Run are correct
- [ ] Re-push deduplication and stale protection work
- [ ] Manual commands and permission denial work
- [ ] All gate modes behave as configured
- [ ] Any-provider gate passes with one successful provider and blocks with none
- [ ] Review failure is fail-closed
- [ ] A lockfile-only PR is an empty successful review
- [ ] `/healthz`, `/readyz`, and structured logs are healthy
- [ ] Temporary test data and tunnel processes are cleaned up
