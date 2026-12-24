import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/** Largest diff put into a prompt; the model reads the files behind anything left out. */
export const MAX_DIFF_CHARS = 800_000;
const MAX_GIT_OUTPUT = 64 * 1024 * 1024;
const LOCKFILES = new Set([
  'package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb', 'Cargo.lock',
  'poetry.lock', 'uv.lock', 'Pipfile.lock', 'composer.lock', 'Gemfile.lock', 'go.sum', 'flake.lock',
]);

export interface ChangedFile {
  path: string;
  /** added + deleted lines; 0 for a file without a text diff */
  changes: number;
  binary: boolean;
}

export interface PullRequestDiff {
  text: string;
  /** Changed files worth reviewing; excludes binaries and lockfiles. */
  files: ChangedFile[];
  /** Changed lockfiles, which are not reviewed. */
  lockfiles: string[];
  /** Files in `files` whose diff was too large for `text`. */
  omitted: string[];
}

/** Parses `git diff --numstat -z`, where a rename is `added\tdeleted\t\0old\0new\0`. */
export function parseNumstat(raw: string): ChangedFile[] {
  const files: ChangedFile[] = [];
  const parts = raw.split('\0');
  for (let i = 0; i < parts.length; i++) {
    const match = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(parts[i]!);
    if (!match) continue;
    let file = match[3]!;
    if (file === '') {
      file = parts[i + 2] ?? '';
      i += 2;
    }
    if (!file) continue;
    const binary = match[1] === '-';
    files.push({ path: file, binary, changes: binary ? 0 : Number(match[1]) + Number(match[2]) });
  }
  return files;
}

export async function readPullRequestDiff(input: {
  repoDir: string;
  baseSha: string;
  headSha: string;
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  maxChars?: number;
}): Promise<PullRequestDiff> {
  const maxChars = input.maxChars ?? MAX_DIFF_CHARS;
  const git = async (args: string[]): Promise<string> =>
    (await execFileAsync('git', ['-c', 'core.quotePath=false', 'diff', '--no-color', '--no-ext-diff', '--no-textconv', '-M', ...args], {
      cwd: input.repoDir, env: input.env, signal: input.signal, maxBuffer: MAX_GIT_OUTPUT, windowsHide: true,
    })).stdout;

  const changed = parseNumstat(await git(['--numstat', '-z', input.baseSha, input.headSha])).filter((f) => !f.binary);
  const isLockfile = (f: ChangedFile) => LOCKFILES.has(path.posix.basename(f.path));
  const lockfiles = changed.filter(isLockfile).map((f) => f.path);
  const files = changed.filter((f) => !isLockfile(f));
  const omitted = new Set<string>();
  const bySize = [...files].sort((a, b) => b.changes - a.changes);
  while (bySize.length > 0) {
    let text: string;
    try {
      text = await git([input.baseSha, input.headSha, '--', '.', ...[...lockfiles, ...omitted].map((file) => `:(exclude,literal,top)${file}`)]);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw err;
      omitted.add(bySize.shift()!.path);
      continue;
    }
    // Content lines start with '+', '-' or ' ', so this only matches file headers.
    const sections = text.split(/^(?=diff --git )/m);
    let length = text.length;
    for (const section of [...sections].sort((a, b) => b.length - a.length)) {
      if (length <= maxChars) break;
      const file = files.find((f) => !omitted.has(f.path) && section.split('\n', 1)[0]!.endsWith(` b/${f.path}`));
      // Git quotes unusual names; fall back to its header rather than hide the omission.
      omitted.add(file?.path ?? section.split('\n', 1)[0]!.slice('diff --git '.length));
      sections.splice(sections.indexOf(section), 1);
      length -= section.length;
    }
    return { text: sections.join(''), files, lockfiles, omitted: [...omitted] };
  }
  return { text: '', files, lockfiles, omitted: [...omitted] };
}

/** Splits the changed files into up to `count` groups with a similar number of changed lines. */
export function splitFiles(files: ChangedFile[], count: number): string[][] {
  const groups = Array.from({ length: Math.min(count, Math.max(1, files.length)) }, () => ({ size: 0, paths: [] as string[] }));
  for (const file of [...files].sort((a, b) => b.changes - a.changes)) {
    const smallest = groups.reduce((a, b) => (b.size < a.size ? b : a));
    smallest.size += file.changes + 1;
    smallest.paths.push(file.path);
  }
  return groups.map((group) => group.paths);
}
