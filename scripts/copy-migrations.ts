import { cpSync, rmSync } from 'node:fs';

// The migrator reads every file in its folder, so one left over from an earlier build would still run.
for (const folder of ['infrastructure/store/migrations', 'execution/migrations']) {
  rmSync(`dist/${folder}`, { recursive: true, force: true });
  cpSync(`src/${folder}`, `dist/${folder}`, { recursive: true });
}
