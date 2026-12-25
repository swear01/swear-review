# Contributing

Thanks for improving Swear Review. The project intentionally keeps the GitHub
integration small and delegates review intelligence to Pi agents.

## Local setup

```bash
npm ci
npm test
npm run typecheck
npm run build
```

Use the fake GitHub, review and model-server helpers for tests. Never use a production GitHub App key or
provider credential in a test fixture.

## Change boundaries

- Keep repository-specific configuration out of target repositories.
- Keep secrets in environment variables or a secret manager.
- Preserve HMAC verification, stale-HEAD protection, deduplication, and
  fail-closed error handling.
- A review with a missing pass is incomplete; never report it as a clean one.

## Pull requests

Before opening a PR:

- run `npm test`, `npm run typecheck`, and `npm run build`;
- run the Docker verification workflow when Docker or deployment files change;
- check `git status` and confirm no `.env`, PEM, database, or runtime data is
  included;
- explain configuration, permission, webhook, or migration changes;
- update the relevant README or `docs/` guide.

For security issues, follow [`SECURITY.md`](SECURITY.md)
instead of opening a public issue with exploit details.
