import { execFile } from 'node:child_process';

export type PowerSource = 'ac' | 'battery' | 'unknown';
export type ReadPowerSource = () => Promise<PowerSource>;

const PMSET = '/usr/bin/pmset';
const READ_TIMEOUT_MS = 5_000;

export const parsePmsetBatt = (output: string): PowerSource => {
  if (output.includes("drawing from 'AC Power'")) return 'ac';
  // A UPS reports its own power only once the mains has failed.
  if (
    output.includes("drawing from 'Battery Power'") ||
    output.includes("drawing from 'UPS Power'")
  ) {
    return 'battery';
  }
  return 'unknown';
};

// Only macOS is asked. A server has no battery, so anywhere else this is 'unknown' and never alarms.
export const createReadPowerSource = (
  platform: NodeJS.Platform = process.platform,
): ReadPowerSource => {
  if (platform !== 'darwin') return async () => 'unknown';
  return () =>
    new Promise((resolve) => {
      execFile(
        PMSET,
        ['-g', 'batt'],
        { timeout: READ_TIMEOUT_MS, killSignal: 'SIGKILL' },
        (error, stdout) => {
          resolve(error === null ? parsePmsetBatt(stdout) : 'unknown');
        },
      );
    });
};
