import { GrammyError, HttpError } from 'grammy';
import { describe, expect, test, vi } from 'vitest';
import { createLogger, type Logger } from '../logger/logger.js';
import {
  checkBotWithRetries,
  createTelegramClient,
  type TelegramBotApi,
} from './telegramClient.js';

const silentLogger = (): Logger =>
  createLogger({ level: 'error', isDevelopment: false }, { write: () => {} });

const capturingLogger = (): { logger: Logger; lines: string[] } => {
  const lines: string[] = [];
  const logger = createLogger(
    { level: 'info', isDevelopment: false },
    {
      write: (line) => {
        lines.push(line);
      },
    },
  );
  return { logger, lines };
};

type LogLineShape = {
  readonly level: number;
  readonly msg: string;
  readonly recipientChatId?: number;
  readonly err?: string;
  readonly description?: string;
};

const makeStubBotApi = (overrides: Partial<TelegramBotApi> = {}): TelegramBotApi => ({
  sendMessage: overrides.sendMessage ?? vi.fn().mockResolvedValue({}),
  getMe: overrides.getMe ?? vi.fn().mockResolvedValue({ username: 'stubbot' }),
});

describe('createTelegramClient', () => {
  test('a sent message is reported sent, and a signal is passed through to the API', async () => {
    const sendMessage = vi.fn().mockResolvedValue({});
    const client = createTelegramClient({
      botApi: makeStubBotApi({ sendMessage }),
      recipientChatId: 12345,
      logger: silentLogger(),
    });
    const signal = new AbortController().signal;

    await expect(client.sendMessage('hi', signal)).resolves.toBe('sent');
    expect(sendMessage).toHaveBeenCalledWith(12345, 'hi', { parse_mode: 'HTML' }, signal);
  });

  test('a network failure, a rate limit and a timeout are failed; a bad request is refused', async () => {
    const outcomeOf = async (error: unknown, signal?: AbortSignal) =>
      createTelegramClient({
        botApi: makeStubBotApi({ sendMessage: vi.fn().mockRejectedValue(error) }),
        recipientChatId: 1,
        logger: silentLogger(),
      }).sendMessage('x', signal);
    const grammyError = (code: number) =>
      new GrammyError(
        'call failed',
        { ok: false, error_code: code, description: 'nope' },
        'sendMessage',
        {},
      );
    const aborted = new AbortController();
    aborted.abort();

    expect(await outcomeOf(new HttpError('network', new Error('down')))).toBe('failed');
    expect(await outcomeOf(grammyError(429))).toBe('failed');
    expect(await outcomeOf(grammyError(400))).toBe('refused');
    expect(await outcomeOf(new Error('aborted'), aborted.signal)).toBe('failed');
  });

  test('sendMessage calls botApi with the configured chat id and HTML parse mode', async () => {
    const sendMessage = vi.fn().mockResolvedValue({});
    const botApi = makeStubBotApi({ sendMessage });
    const client = createTelegramClient({
      botApi,
      recipientChatId: 12345,
      logger: silentLogger(),
    });

    await client.sendMessage('<b>hello</b>');

    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage).toHaveBeenCalledWith(12345, '<b>hello</b>', { parse_mode: 'HTML' });
  });

  test('logs an error and reports 403 Forbidden as refused', async () => {
    const error403 = new GrammyError(
      'Forbidden: bot was blocked by the user',
      { ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' },
      'sendMessage',
      {},
    );
    const sendMessage = vi.fn().mockRejectedValue(error403);
    const { logger, lines } = capturingLogger();

    const client = createTelegramClient({
      botApi: makeStubBotApi({ sendMessage }),
      recipientChatId: 12345,
      logger,
    });

    await expect(client.sendMessage('any')).resolves.toBe('refused');

    expect(lines).toHaveLength(1);
    const entry = JSON.parse(lines[0] ?? '{}') as LogLineShape;
    expect(entry.level).toBe(50);
    expect(entry.msg).toContain('403');
    expect(entry.recipientChatId).toBe(12345);
  });

  test('logs a warning and reports a server error as failed, so it can be tried again', async () => {
    const error500 = new GrammyError(
      'Internal Server Error',
      { ok: false, error_code: 500, description: 'Internal Server Error' },
      'sendMessage',
      {},
    );
    const sendMessage = vi.fn().mockRejectedValue(error500);
    const { logger, lines } = capturingLogger();

    const client = createTelegramClient({
      botApi: makeStubBotApi({ sendMessage }),
      recipientChatId: 12345,
      logger,
    });

    await expect(client.sendMessage('any')).resolves.toBe('failed');

    expect(lines).toHaveLength(1);
    const entry = JSON.parse(lines[0] ?? '{}') as LogLineShape;
    expect(entry.level).toBe(40);
  });

  test('logs a warning and reports an error that is neither network nor Telegram as refused', async () => {
    const sendMessage = vi.fn().mockRejectedValue(new TypeError('network down'));
    const { logger, lines } = capturingLogger();

    const client = createTelegramClient({
      botApi: makeStubBotApi({ sendMessage }),
      recipientChatId: 12345,
      logger,
    });

    await expect(client.sendMessage('any')).resolves.toBe('refused');

    expect(lines).toHaveLength(1);
    const entry = JSON.parse(lines[0] ?? '{}') as LogLineShape;
    expect(entry.level).toBe(40);
    expect(entry.err).toBe('network down');
  });

  test('getBotUsername returns the username from botApi.getMe', async () => {
    const getMe = vi.fn().mockResolvedValue({ username: 'moonscout_bot' });
    const client = createTelegramClient({
      botApi: makeStubBotApi({ getMe }),
      recipientChatId: 12345,
      logger: silentLogger(),
    });

    const username = await client.getBotUsername();

    expect(username).toBe('moonscout_bot');
    expect(getMe).toHaveBeenCalledTimes(1);
  });
});

describe('checkBotWithRetries', () => {
  const networkDown = () =>
    new HttpError("Network request for 'getMe' failed!", new Error('ECONNRESET'));
  const apiError = (code: number) =>
    new GrammyError(
      `Call to 'getMe' failed! (${code})`,
      { ok: false, error_code: code, description: 'x' },
      'getMe',
      {},
    );

  const harness = (outcomes: (Error | string)[]) => {
    const sleeps: number[] = [];
    const retries: number[] = [];
    let calls = 0;
    const client = {
      getBotUsername: async () => {
        const next = outcomes[calls++];
        if (next instanceof Error) throw next;
        return next ?? 'stubbot';
      },
    };
    const controller = new AbortController();
    const run = () =>
      checkBotWithRetries(client, {
        sleep: async (ms) => {
          sleeps.push(ms);
        },
        signal: controller.signal,
        onRetry: ({ attempt }) => retries.push(attempt),
      });
    return { run, sleeps, retries, controller, calls: () => calls };
  };

  test('retries a network failure and succeeds when Telegram answers', async () => {
    const h = harness([networkDown(), networkDown(), 'moonbot']);
    expect(await h.run()).toEqual({ kind: 'ok', value: 'moonbot' });
    expect(h.sleeps).toEqual([2_000, 4_000]);
    expect(h.retries).toEqual([1, 2]);
  });

  test('retries rate limits and server errors too', async () => {
    const h = harness([apiError(429), apiError(502), 'moonbot']);
    expect(await h.run()).toEqual({ kind: 'ok', value: 'moonbot' });
  });

  test('gives up after the last delay with the last error', async () => {
    const h = harness([networkDown(), networkDown(), networkDown(), networkDown(), 'never']);
    const result = await h.run();
    expect(result).toMatchObject({ kind: 'err', error: { kind: 'unreachable', attempts: 4 } });
    expect(h.sleeps).toEqual([2_000, 4_000, 8_000]);
    expect(h.calls()).toBe(4);
  });

  test('does not retry a token Telegram rejects', async () => {
    for (const code of [401, 404]) {
      const h = harness([apiError(code), 'never']);
      expect(await h.run()).toMatchObject({ kind: 'err', error: { kind: 'rejected' } });
      expect(h.sleeps).toEqual([]);
    }
  });

  test('ends a hung attempt at its timeout and tries again', async () => {
    let calls = 0;
    const result = await checkBotWithRetries(
      {
        getBotUsername: (signal) => {
          calls++;
          if (calls > 1) return Promise.resolve('moonbot');
          return new Promise((_resolve, reject) => {
            signal?.addEventListener('abort', () => reject(networkDown()));
          });
        },
      },
      { sleep: async () => {}, signal: new AbortController().signal, attemptTimeoutMs: 20 },
    );
    expect(result).toEqual({ kind: 'ok', value: 'moonbot' });
    expect(calls).toBe(2);
  });

  test('a shutdown during an attempt ends the check as aborted, even on the last attempt', async () => {
    const controller = new AbortController();
    const result = await checkBotWithRetries(
      {
        getBotUsername: async () => {
          controller.abort();
          throw networkDown();
        },
      },
      { sleep: async () => {}, signal: controller.signal, delaysMs: [] },
    );
    expect(result).toEqual({ kind: 'err', error: { kind: 'aborted' } });
  });

  test('stops when shutdown is asked for during a wait', async () => {
    const h = harness([networkDown(), 'never']);
    const result = await checkBotWithRetries(
      { getBotUsername: async () => Promise.reject(networkDown()) },
      {
        sleep: async (_ms, options) => {
          h.controller.abort();
          if (options?.signal?.aborted) throw new Error('aborted');
        },
        signal: h.controller.signal,
      },
    );
    expect(result).toEqual({ kind: 'err', error: { kind: 'aborted' } });
  });
});
