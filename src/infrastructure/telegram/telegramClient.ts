import { apiThrottler } from '@grammyjs/transformer-throttler';
import { Bot, GrammyError, HttpError } from 'grammy';
import { err, ok, type Result } from '../../shared/result.js';
import type { Clock } from '../clock/clock.js';
import type { Logger } from '../logger/logger.js';

export type TelegramBotApi = {
  readonly sendMessage: (
    chatId: number,
    text: string,
    options: { parse_mode: 'HTML' },
    signal?: AbortSignal,
  ) => Promise<unknown>;
  readonly getMe: (signal?: AbortSignal) => Promise<{ username: string }>;
};

export const createGrammyBotApi = (token: string): TelegramBotApi => {
  const bot = new Bot(token);
  bot.api.config.use(apiThrottler());
  return {
    sendMessage: (chatId, text, options, signal) =>
      bot.api.sendMessage(
        chatId,
        text,
        options,
        signal as Parameters<typeof bot.api.sendMessage>[3],
      ),
    getMe: async (signal) => {
      // grammy types the signal as its polyfill's AbortSignal; it accepts Node's own at runtime.
      const me = await bot.api.getMe(signal as Parameters<typeof bot.api.getMe>[0]);
      return { username: me.username };
    },
  };
};

// 'refused' is Telegram answering that this message can't go through (a blocked chat, bad HTML);
// sending it again would fail the same way. 'failed' might pass on another try.
export type SendOutcome = 'sent' | 'failed' | 'refused';

export type TelegramClient = {
  readonly sendMessage: (text: string, signal?: AbortSignal) => Promise<SendOutcome>;
  readonly getBotUsername: (signal?: AbortSignal) => Promise<string>;
};

export type TelegramClientConfig = {
  readonly botApi: TelegramBotApi;
  readonly recipientChatId: number;
  readonly logger: Logger;
};

export const createTelegramClient = (config: TelegramClientConfig): TelegramClient => {
  const sendMessage = async (text: string, signal?: AbortSignal): Promise<SendOutcome> => {
    try {
      if (signal === undefined) {
        await config.botApi.sendMessage(config.recipientChatId, text, { parse_mode: 'HTML' });
      } else {
        await config.botApi.sendMessage(
          config.recipientChatId,
          text,
          { parse_mode: 'HTML' },
          signal,
        );
      }
      return 'sent';
    } catch (err) {
      if (err instanceof GrammyError && err.error_code === 403) {
        config.logger.error(
          { recipientChatId: config.recipientChatId, description: err.description },
          'Telegram 403 Forbidden: the recipient has not started a chat with the bot or has blocked it. Open Telegram, find the bot, and send /start.',
        );
        return 'refused';
      }
      const message = err instanceof Error ? err.message : String(err);
      config.logger.warn(
        { err: message, recipientChatId: config.recipientChatId },
        'Telegram sendMessage failed',
      );
      return signal?.aborted === true || mightPass(err) ? 'failed' : 'refused';
    }
  };

  const getBotUsername = async (signal?: AbortSignal): Promise<string> => {
    const me = await config.botApi.getMe(signal);
    return me.username;
  };

  return { sendMessage, getBotUsername };
};

export type BotCheckError =
  | { readonly kind: 'rejected'; readonly message: string }
  | { readonly kind: 'unreachable'; readonly message: string; readonly attempts: number }
  | { readonly kind: 'aborted' };

export const BOT_CHECK_RETRY_DELAYS_MS: readonly number[] = [2_000, 4_000, 8_000];
// grammy waits 500 s for a reply by default, far past launchd's 60 s stop timeout.
export const BOT_CHECK_ATTEMPT_TIMEOUT_MS = 10_000;

// A network failure, a rate limit or a server error may pass. Anything else is Telegram answering
// that the token is wrong, and trying again won't change that.
const mightPass = (error: unknown): boolean =>
  error instanceof HttpError ||
  (error instanceof GrammyError && (error.error_code === 429 || error.error_code >= 500));

export const checkBotWithRetries = async (
  client: Pick<TelegramClient, 'getBotUsername'>,
  deps: {
    readonly sleep: Clock['sleep'];
    readonly signal: AbortSignal;
    readonly delaysMs?: readonly number[];
    readonly attemptTimeoutMs?: number;
    readonly onRetry?: (failure: { attempt: number; message: string; delayMs: number }) => void;
  },
): Promise<Result<string, BotCheckError>> => {
  const delaysMs = deps.delaysMs ?? BOT_CHECK_RETRY_DELAYS_MS;
  for (let attempt = 1; ; attempt++) {
    try {
      const attemptSignal = AbortSignal.any([
        deps.signal,
        AbortSignal.timeout(deps.attemptTimeoutMs ?? BOT_CHECK_ATTEMPT_TIMEOUT_MS),
      ]);
      return ok(await client.getBotUsername(attemptSignal));
    } catch (error) {
      if (deps.signal.aborted) return err({ kind: 'aborted' });
      const message = error instanceof Error ? error.message : String(error);
      if (!mightPass(error)) return err({ kind: 'rejected', message });
      const delayMs = delaysMs[attempt - 1];
      if (delayMs === undefined) return err({ kind: 'unreachable', message, attempts: attempt });
      deps.onRetry?.({ attempt, message, delayMs });
      try {
        await deps.sleep(delayMs, { signal: deps.signal });
      } catch {
        return err({ kind: 'aborted' });
      }
      if (deps.signal.aborted) return err({ kind: 'aborted' });
    }
  }
};
