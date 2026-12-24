import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { err, ok, type Result } from '../../shared/result.js';

export type ProcessLock = { readonly release: () => void };

const isRunning = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
};

const ownerOf = (path: string): number | undefined => {
  try {
    const pid = Number(readFileSync(path, 'utf-8').trim());
    return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
  } catch {
    return undefined;
  }
};

export const acquireProcessLock = (path: string): Result<ProcessLock, string> => {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      writeFileSync(path, String(process.pid), { flag: 'wx' });
      return ok({
        release: () => {
          if (ownerOf(path) === process.pid) rmSync(path, { force: true });
        },
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        return err(`could not create ${path}: ${(error as Error).message}`);
      }
    }
    const owner = ownerOf(path);
    // After a reboot the same pid can come back, and that lock is ours from a previous boot.
    if (owner !== undefined && owner !== process.pid && isRunning(owner)) {
      return err(`another process (pid ${owner}) holds ${path}`);
    }
    rmSync(path, { force: true });
  }
  return err(`could not take over the stale lock at ${path}`);
};
