import { lstatSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';

/** Optional context the reviewed repository supplies; throws when it is not a regular file inside the checkout. */
export function repositoryBackgroundFile(repoDir: string): string | undefined {
  const file = path.join(repoDir, '.opencodereview', 'background.md');
  try {
    lstatSync(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
  let resolved: string;
  try {
    resolved = realpathSync(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error('Repository background must be a regular file inside the reviewed repository');
    }
    throw err;
  }
  const relative = path.relative(realpathSync(repoDir), resolved);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) || !statSync(resolved).isFile()) {
    throw new Error('Repository background must be a regular file inside the reviewed repository');
  }
  return resolved;
}
