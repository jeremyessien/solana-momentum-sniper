import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { acquireProcessLock } from './processLock.js';

const dirs: string[] = [];
const lockPath = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'moonscout-lock-'));
  dirs.push(dir);
  return join(dir, 'moonscout.db.lock');
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const deadPid = (): number => {
  const child = spawnSync(process.execPath, ['-e', '0']);
  if (child.pid === undefined) throw new Error('could not spawn');
  return child.pid;
};

describe('acquireProcessLock', () => {
  test('the first taker gets the lock and its pid is written', () => {
    const path = lockPath();

    expect(acquireProcessLock(path).kind).toBe('ok');
    expect(readFileSync(path, 'utf-8')).toBe(String(process.pid));
  });

  test('a second taker is refused while the holder is running', () => {
    const path = lockPath();
    writeFileSync(path, String(process.ppid));

    expect(acquireProcessLock(path)).toEqual({
      kind: 'err',
      error: `another process (pid ${process.ppid}) holds ${path}`,
    });
  });

  test('a lock naming our own pid, left from before a reboot, is taken over', () => {
    const path = lockPath();
    writeFileSync(path, String(process.pid));

    expect(acquireProcessLock(path).kind).toBe('ok');
    expect(readFileSync(path, 'utf-8')).toBe(String(process.pid));
  });

  test("a lock held by another user's running process is refused", () => {
    const path = lockPath();
    writeFileSync(path, '1');

    expect(acquireProcessLock(path).kind).toBe('err');
  });

  test('a lock left by a process that has exited is taken over', () => {
    const path = lockPath();
    writeFileSync(path, String(deadPid()));

    expect(acquireProcessLock(path).kind).toBe('ok');
    expect(readFileSync(path, 'utf-8')).toBe(String(process.pid));
  });

  test('a lock file with garbage in it is taken over', () => {
    const path = lockPath();
    writeFileSync(path, 'not a pid');

    expect(acquireProcessLock(path).kind).toBe('ok');
  });

  test('release removes the lock so the next start can take it', () => {
    const path = lockPath();
    const lock = acquireProcessLock(path);
    if (lock.kind === 'ok') lock.value.release();

    expect(existsSync(path)).toBe(false);
    expect(acquireProcessLock(path).kind).toBe('ok');
  });

  test('release leaves a lock that another process has taken since', () => {
    const path = lockPath();
    const lock = acquireProcessLock(path);
    writeFileSync(path, '1');
    if (lock.kind === 'ok') lock.value.release();

    expect(readFileSync(path, 'utf-8')).toBe('1');
  });

  test('a folder that cannot be written is reported, not thrown', () => {
    expect(acquireProcessLock('/nonexistent-dir/x.lock')).toEqual({
      kind: 'err',
      error: expect.stringContaining('could not create /nonexistent-dir/x.lock'),
    });
  });
});
