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
  ) => Promise<unknown>;
  readonly getMe: () => Promise<{ username: string }>;
};

export const createGrammyBotApi = (token: string): TelegramBotApi => {
  const bot = new Bot(token);
  bot.api.config.use(apiThrottler());
  return {
    sendMessage: (chatId, text, options) => bot.api.sendMessage(chatId, text, options),
    getMe: async () => {
      const me = await bot.api.getMe();
      return { username: me.username };
    },
  };
};

export type TelegramClient = {
  readonly sendMessage: (text: string) => Promise<void>;
  readonly getBotUsername: () => Promise<string>;
};

export type TelegramClientConfig = {
  readonly botApi: TelegramBotApi;
  readonly recipientChatId: number;
  readonly logger: Logger;
};

export const createTelegramClient = (config: TelegramClientConfig): TelegramClient => {
  const sendMessage = async (text: string): Promise<void> => {
    try {
      await config.botApi.sendMessage(config.recipientChatId, text, { parse_mode: 'HTML' });
    } catch (err) {
      if (err instanceof GrammyError && err.error_code === 403) {
        config.logger.error(
          { recipientChatId: config.recipientChatId, description: err.description },
          'Telegram 403 Forbidden: the recipient has not started a chat with the bot or has blocked it. Open Telegram, find the bot, and send /start.',
        );
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      config.logger.warn(
        { err: message, recipientChatId: config.recipientChatId },
        'Telegram sendMessage failed',
      );
    }
  };

  const getBotUsername = async (): Promise<string> => {
    const me = await config.botApi.getMe();
    return me.username;
  };

  return { sendMessage, getBotUsername };
};

export type BotCheckError =
  | { readonly kind: 'rejected'; readonly message: string }
  | { readonly kind: 'unreachable'; readonly message: string; readonly attempts: number }
  | { readonly kind: 'aborted' };

export const BOT_CHECK_RETRY_DELAYS_MS: readonly number[] = [2_000, 4_000, 8_000];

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
    readonly onRetry?: (failure: { attempt: number; message: string; delayMs: number }) => void;
  },
): Promise<Result<string, BotCheckError>> => {
  const delaysMs = deps.delaysMs ?? BOT_CHECK_RETRY_DELAYS_MS;
  for (let attempt = 1; ; attempt++) {
    try {
      return ok(await client.getBotUsername());
    } catch (error) {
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
