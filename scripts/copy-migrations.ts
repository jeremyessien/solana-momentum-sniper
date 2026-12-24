import { cpSync, rmSync } from 'node:fs';

const target = 'dist/infrastructure/store/migrations';
// The migrator reads every file here, so one left over from an earlier build would still run.
rmSync(target, { recursive: true, force: true });
cpSync('src/infrastructure/store/migrations', target, { recursive: true });
