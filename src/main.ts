import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { createSystemClock } from './infrastructure/clock/clock.js';
import { loadConfig } from './infrastructure/config/configLoader.js';
import { createReadPowerSource } from './infrastructure/host/powerSource.js';
import { createLogger, type Logger } from './infrastructure/logger/logger.js';
import { createFetchAccounts, createFetchSlot } from './infrastructure/solana/fetchAccounts.js';
import { heliusEndpoints, redactApiKey } from './infrastructure/solana/heliusEndpoints.js';
import { openDatabase } from './infrastructure/store/openDatabase.js';
import { acquireProcessLock, type ProcessLock } from './infrastructure/store/processLock.js';
import { createAlertOutbox } from './infrastructure/telegram/alertOutbox.js';
import {
  checkBotWithRetries,
  createGrammyBotApi,
  createTelegramClient,
  type TelegramClient,
} from './infrastructure/telegram/telegramClient.js';
import { runObserver } from './observer/runObserver.js';

const TELEGRAM_SEND_TIMEOUT_MS = 5_000;
const FATAL_ALERT_TIMEOUT_MS = 2_000;

const escapeHtml = (text: string): string =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

let activeLogger: Logger | null = null;
let activeTelegram: TelegramClient | null = null;

const sendWithin = async (text: string, timeoutMs: number): Promise<void> => {
  if (activeTelegram === null) return;
  await Promise.race([
    // The signal lets the request give up Telegram's per-chat slot when the time is up; without it
    // a hung send would hold the slot for grammy's 500 s and delay every alarm behind it.
    activeTelegram.sendMessage(text, AbortSignal.timeout(timeoutMs)).catch((err: unknown) => {
      activeLogger?.warn({ err: redactApiKey(String(err)) }, 'telegram send failed');
    }),
    new Promise<void>((resolve) => setTimeout(resolve, timeoutMs).unref()),
  ]);
};

const handleFatal = async (label: string, err: Error): Promise<void> => {
  const message = redactApiKey(err.message);
  if (activeLogger !== null) {
    activeLogger.fatal({ err: message, stack: redactApiKey(err.stack ?? '') }, label);
  } else {
    console.error(`FATAL [${label}]: ${message}`);
  }
  await sendWithin(`🚨 <b>moonscout fatal: ${label}</b>`, FATAL_ALERT_TIMEOUT_MS);
  process.exit(1);
};

process.on('uncaughtException', (err: Error) => {
  void handleFatal('uncaughtException', err);
});
process.on('unhandledRejection', (reason: unknown) => {
  void handleFatal(
    'unhandledRejection',
    reason instanceof Error ? reason : new Error(String(reason)),
  );
});

const main = async (): Promise<number> => {
  const loaded = loadConfig();
  if (loaded.kind === 'err') {
    console.error(`config did not load: ${loaded.error.issues.join('; ')}`);
    return 1;
  }
  const config = loaded.value;
  const logger = createLogger({
    level: config.LOG_LEVEL,
    isDevelopment: config.NODE_ENV !== 'production',
  });
  activeLogger = logger;

  const controller = new AbortController();
  const onSignal = (signal: string): void => {
    if (controller.signal.aborted) return;
    logger.info({ signal }, 'shutdown signal received');
    controller.abort();
  };
  process.on('SIGINT', () => onSignal('SIGINT'));
  process.on('SIGTERM', () => onSignal('SIGTERM'));

  const recipient = config.TELEGRAM_USER_ID_WHITELIST[0];
  if (recipient === undefined) {
    logger.error('TELEGRAM_USER_ID_WHITELIST has no entries');
    return 1;
  }
  const telegram = createTelegramClient({
    botApi: createGrammyBotApi(config.TELEGRAM_BOT_TOKEN),
    recipientChatId: recipient,
    logger,
  });
  const checked = await checkBotWithRetries(telegram, {
    sleep: createSystemClock().sleep,
    signal: controller.signal,
    onRetry: ({ attempt, message, delayMs }) =>
      logger.warn(
        { attempt, err: redactApiKey(message), retryInMs: delayMs },
        'telegram bot check failed; retrying',
      ),
  });
  if (checked.kind === 'err') {
    if (checked.error.kind === 'aborted') return 0;
    logger.error(
      { reason: checked.error.kind, err: redactApiKey(checked.error.message) },
      'telegram bot token check failed',
    );
    return 1;
  }
  logger.info({ bot: checked.value }, 'telegram bot verified');
  activeTelegram = telegram;
  const alerts = createAlertOutbox({
    send: (text, signal) => telegram.sendMessage(text, signal),
    clock: createSystemClock(),
    logger,
  });
  const alertsDone = alerts.start(controller.signal);

  if (config.NODE_ENV === 'test' && config.DATABASE_PATH !== ':memory:') {
    logger.error('refusing to open a file database under NODE_ENV=test');
    return 1;
  }
  let lock: ProcessLock | undefined;
  if (config.DATABASE_PATH !== ':memory:') {
    mkdirSync(dirname(config.DATABASE_PATH), { recursive: true });
    const acquired = acquireProcessLock(`${config.DATABASE_PATH}.instance-lock`);
    if (acquired.kind === 'err') {
      logger.error({ reason: acquired.error }, 'another observer is already running');
      await sendWithin(
        `🚨 <b>moonscout did not start</b>\n${escapeHtml(acquired.error)}`,
        TELEGRAM_SEND_TIMEOUT_MS,
      );
      return 1;
    }
    lock = acquired.value;
  }

  try {
    const db = openDatabase({ path: config.DATABASE_PATH, logger });
    try {
      const endpoints = heliusEndpoints(config.HELIUS_API_KEY);
      await sendWithin('🟢 <b>moonscout starting</b>', TELEGRAM_SEND_TIMEOUT_MS);
      const outcome = await runObserver({
        clock: createSystemClock(),
        logger,
        db,
        rpcWsUrl: endpoints.ws,
        fetchAccounts: createFetchAccounts(endpoints.http),
        fetchSlot: createFetchSlot(endpoints.http),
        createInternalId: () => randomUUID(),
        notify: (text) => alerts.notify(escapeHtml(text)),
        readPowerSource: createReadPowerSource(),
        signal: controller.signal,
      });
      if (outcome.kind === 'refused_to_start') {
        const reason = redactApiKey(outcome.reason);
        logger.error({ reason }, 'observer refused to start');
        await sendWithin(
          `🚨 <b>moonscout refused to start</b>\n${escapeHtml(reason)}`,
          TELEGRAM_SEND_TIMEOUT_MS,
        );
        return 1;
      }
      await sendWithin(`🔴 <b>moonscout stopped</b> (${outcome.reason})`, TELEGRAM_SEND_TIMEOUT_MS);
      return outcome.reason === 'signal' ? 0 : 1;
    } finally {
      db.close();
    }
  } finally {
    lock?.release();
    controller.abort();
    await alertsDone;
    logger.info('shutdown complete');
  }
};

main().then(
  (code) => process.exit(code),
  (err: unknown) => handleFatal('main', err instanceof Error ? err : new Error(String(err))),
);
