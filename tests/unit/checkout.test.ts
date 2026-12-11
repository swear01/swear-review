import { describe, it, expect, afterAll } from 'vitest';
import path from 'node:path';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import pino from 'pino';
import { checkoutRepository } from '../../src/review/checkout.js';
import { createLocalRepo, cleanupLocalRepo } from '../helpers/local-repo.js';

describe('checkoutRepository', () => {
  const repo = createLocalRepo();
  const root = mkdtempSync(path.join(tmpdir(), 'swear-ws-'));
  afterAll(() => {
    cleanupLocalRepo(repo);
    rmSync(root, { recursive: true, force: true });
  });

  it('replaces a workspace left behind by an interrupted run of the same job', async () => {
    const stale = path.join(root, 'job-7', 'repo');
    mkdirSync(stale, { recursive: true });
    writeFileSync(path.join(stale, 'leftover'), 'x');

    const result = await checkoutRepository({
      installationToken: 't',
      owner: 'o',
      repo: 'r',
      baseSha: repo.baseSha,
      headSha: repo.headSha,
      workspaceRoot: root,
      jobId: 7,
      cloneUrlTemplate: `file://${repo.bareDir}`,
      log: pino({ level: 'silent' }),
    });

    expect(existsSync(path.join(result.repoDir, 'leftover'))).toBe(false);
    expect(result.mergeBase).toBe(repo.baseSha);
  });
});
