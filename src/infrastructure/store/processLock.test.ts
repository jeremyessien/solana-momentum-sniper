import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { acquireProcessLock, type ProcessLock } from './processLock.js';

const require = createRequire(import.meta.url);
const SQLITE = require.resolve('better-sqlite3');

const dirs: string[] = [];
const children: ChildProcess[] = [];
const held: ProcessLock[] = [];

const lockPath = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'moonscout-lock-'));
  dirs.push(dir);
  return join(dir, 'moonscout.db.lock');
};

const take = (path: string) => {
  const result = acquireProcessLock(path);
  if (result.kind === 'ok') held.push(result.value);
  return result;
};

afterEach(() => {
  for (const lock of held.splice(0)) lock.release();
  for (const child of children.splice(0)) child.kill('SIGKILL');
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const holdInAnotherProcess = async (path: string): Promise<ChildProcess> => {
  const script = `const D = require(${JSON.stringify(SQLITE)}); const db = new D(process.argv[1]);
    db.exec('BEGIN EXCLUSIVE'); process.stdout.write('held'); setInterval(() => {}, 1000);`;
  const child = spawn(process.execPath, ['-e', script, path], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  children.push(child);
  const [chunk] = (await once(child.stdout as NodeJS.ReadableStream, 'data')) as [Buffer];
  expect(chunk.toString()).toBe('held');
  return child;
};

const exit = async (child: ChildProcess, signal: NodeJS.Signals): Promise<void> => {
  const exited = once(child, 'exit');
  child.kill(signal);
  await exited;
};

describe('acquireProcessLock', () => {
  test('the first taker gets the lock', () => {
    expect(take(lockPath()).kind).toBe('ok');
  });

  test('a second taker in the same process is refused', () => {
    const path = lockPath();
    take(path);

    expect(take(path)).toEqual({ kind: 'err', error: `another process holds ${path}` });
  });

  test('a taker is refused while another process holds the lock', async () => {
    const path = lockPath();
    await holdInAnotherProcess(path);

    expect(take(path)).toEqual({ kind: 'err', error: `another process holds ${path}` });
  });

  test('a holder killed without any chance to clean up leaves nothing to take over', async () => {
    const path = lockPath();
    await exit(await holdInAnotherProcess(path), 'SIGKILL');

    expect(take(path).kind).toBe('ok');
  });

  test('a holder that keeps no reference to its lock still holds it after a garbage collection', async () => {
    const path = lockPath();
    const script = `import { acquireProcessLock } from ${JSON.stringify(new URL('./processLock.ts', import.meta.url).href)};
      if (acquireProcessLock(process.argv[1]).kind !== 'ok') process.exit(3);
      globalThis.gc(); globalThis.gc(); process.stdout.write('held'); setInterval(() => {}, 1000);`;
    const child = spawn(
      process.execPath,
      ['--expose-gc', '--import', 'tsx', '--input-type=module', '-e', script, path],
      { stdio: ['ignore', 'pipe', 'inherit'] },
    );
    children.push(child);
    const [chunk] = (await once(child.stdout as NodeJS.ReadableStream, 'data')) as [Buffer];
    expect(chunk.toString()).toBe('held');

    expect(take(path)).toEqual({ kind: 'err', error: `another process holds ${path}` });
  });

  test('release lets the next start take the lock', () => {
    const path = lockPath();
    const first = acquireProcessLock(path);
    if (first.kind === 'ok') first.value.release();

    expect(take(path).kind).toBe('ok');
  });

  test('a file at the path that is not a lock is reported, not thrown or deleted', () => {
    const path = lockPath();
    writeFileSync(path, '12345');

    expect(take(path)).toEqual({
      kind: 'err',
      error: expect.stringContaining(`could not lock ${path}`),
    });
  });

  test('a folder that cannot be written is reported, not thrown', () => {
    expect(take('/nonexistent-dir/x.lock')).toEqual({
      kind: 'err',
      error: expect.stringContaining('could not open /nonexistent-dir/x.lock'),
    });
  });
});
