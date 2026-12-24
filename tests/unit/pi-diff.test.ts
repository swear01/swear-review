import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseNumstat, readPullRequestDiff, splitFiles } from '../../src/review/pi-diff.js';

let dir: string;
const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
const write = (file: string, content: string | Buffer) => {
  mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  writeFileSync(path.join(dir, file), content);
};
const commit = () => { git('add', '-A'); git('commit', '-qm', 'x'); return git('rev-parse', 'HEAD'); };

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'swear-diff-'));
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  write('old.ts', 'one\ntwo\nthree\nfour\nfive\n');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('readPullRequestDiff', () => {
  it('handles non-ASCII names, renames, binaries and lockfiles', async () => {
    const base = commit();
    git('mv', 'old.ts', 'new name.ts');
    write('遊戲/劇情.md', '你好\n');
    write('image.bin', Buffer.from([0, 1, 2, 0]));
    write('web/package-lock.json', '{"locked":true}\n');
    const diff = await readPullRequestDiff({ repoDir: dir, baseSha: base, headSha: commit(), env: process.env });
    expect(diff.files.map((f) => f.path).sort()).toEqual(['new name.ts', '遊戲/劇情.md'].sort());
    expect(diff.text).toContain('b/遊戲/劇情.md');
    expect(diff).toMatchObject({ lockfiles: ['web/package-lock.json'], omitted: [] });
    expect(diff.text).not.toContain('locked');
  });

  it('leaves out the largest files, and only those, when the diff is too long', async () => {
    const base = commit();
    write('big.txt', 'x\n'.repeat(5000));
    write('大檔.txt', 'y\n'.repeat(4000));
    write('[a]*.txt', 'small\n');
    const diff = await readPullRequestDiff({ repoDir: dir, baseSha: base, headSha: commit(), env: process.env, maxChars: 2000 });
    expect(diff.omitted.sort()).toEqual(['big.txt', '大檔.txt'].sort());
    expect(diff.files).toHaveLength(3);
    expect(diff.text).toContain('small');
  });

  it('leaves out only an enormous one-line file', async () => {
    const base = commit();
    write('bundle.js', 'x'.repeat(3 * 1024 * 1024));
    write('a.ts', 'kept\n'.repeat(50));
    const diff = await readPullRequestDiff({ repoDir: dir, baseSha: base, headSha: commit(), env: process.env });
    expect(diff.omitted).toEqual(['bundle.js']);
    expect(diff.text).toContain('kept');
  });

  it('has nothing to review when only a lockfile changed', async () => {
    const base = commit();
    write('yarn.lock', 'x\n');
    const diff = await readPullRequestDiff({ repoDir: dir, baseSha: base, headSha: commit(), env: process.env });
    expect(diff).toEqual({ text: '', files: [], lockfiles: ['yarn.lock'], omitted: [] });
  });
});

describe('splitFiles', () => {
  it('balances changed lines and never makes an empty group', () => {
    const files = parseNumstat('10\t0\ta\0' + '6\t0\tb\0' + '5\t0\tc\0');
    expect(splitFiles(files, 2)).toEqual([['a'], ['b', 'c']]);
    expect(splitFiles(files.slice(0, 1), 3)).toEqual([['a']]);
  });
});
