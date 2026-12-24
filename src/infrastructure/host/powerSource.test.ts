import { describe, expect, test } from 'vitest';
import { createReadPowerSource, parsePmsetBatt } from './powerSource.js';

describe('power source', () => {
  test('reads mains and battery power from pmset', () => {
    expect(
      parsePmsetBatt(
        "Now drawing from 'AC Power'\n -InternalBattery-0 (id=1)\t53%; charging; present: true\n",
      ),
    ).toBe('ac');
    expect(
      parsePmsetBatt(
        "Now drawing from 'Battery Power'\n -InternalBattery-0 (id=1)\t54%; discharging; 7:34 remaining\n",
      ),
    ).toBe('battery');
    expect(
      parsePmsetBatt(
        "Now drawing from 'Battery Power'\n -InternalBattery-0\t40%; AC attached; not charging\n",
      ),
    ).toBe('battery');
    expect(parsePmsetBatt("Now drawing from 'UPS Power'\n")).toBe('battery');
    expect(parsePmsetBatt("Now drawing from 'Solar Power'\n")).toBe('unknown');
    expect(parsePmsetBatt('')).toBe('unknown');
  });

  test('is unknown anywhere but macOS, without running anything', async () => {
    expect(await createReadPowerSource('linux')()).toBe('unknown');
  });
});
