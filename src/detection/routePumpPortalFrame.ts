import type { LaunchDetected } from '../shared/launchDetected.js';
import type { MigrationReported } from '../shared/migrationReported.js';
import { parsePumpPortalMigration } from './pumpPortalMigrationParser.js';
import { parsePumpPortalNewToken } from './pumpPortalNewTokenParser.js';

export type RoutedPumpPortalFrame =
  | { readonly kind: 'launch'; readonly launch: LaunchDetected }
  | { readonly kind: 'migration'; readonly migration: MigrationReported }
  | { readonly kind: 'ignored' };

export type RoutePumpPortalFrameOptions = {
  readonly receivedAt: Date;
  readonly createInternalId: () => string;
};

const IGNORED: RoutedPumpPortalFrame = { kind: 'ignored' };

export const routePumpPortalFrame = (
  raw: string,
  options: RoutePumpPortalFrameOptions,
): RoutedPumpPortalFrame => {
  let frame: unknown;
  try {
    frame = JSON.parse(raw);
  } catch {
    return IGNORED;
  }

  const migration = parsePumpPortalMigration(frame);
  if (migration !== null) {
    return { kind: 'migration', migration: { ...migration, reportedAt: options.receivedAt } };
  }

  const newToken = parsePumpPortalNewToken(frame);
  if (newToken !== null) {
    return {
      kind: 'launch',
      launch: {
        internalId: options.createInternalId(),
        ...newToken,
        detectedAt: options.receivedAt,
      },
    };
  }

  return IGNORED;
};
