import { execFile } from 'node:child_process';

export type PowerSource = 'ac' | 'battery' | 'unknown';
export type ReadPowerSource = () => Promise<PowerSource>;

const PMSET = '/usr/bin/pmset';
const READ_TIMEOUT_MS = 5_000;

export const parsePmsetBatt = (output: string): PowerSource => {
  if (output.includes("drawing from 'AC Power'")) return 'ac';
  if (output.includes("drawing from 'Battery Power'")) return 'battery';
  return 'unknown';
};

// Only macOS is asked. A server has no battery, so anywhere else this is 'unknown' and never alarms.
export const createReadPowerSource = (
  platform: NodeJS.Platform = process.platform,
): ReadPowerSource => {
  if (platform !== 'darwin') return async () => 'unknown';
  return () =>
    new Promise((resolve) => {
      execFile(PMSET, ['-g', 'batt'], { timeout: READ_TIMEOUT_MS }, (error, stdout) => {
        resolve(error === null ? parsePmsetBatt(stdout) : 'unknown');
      });
    });
};
