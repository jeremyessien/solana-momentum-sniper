import { isAddress, isSignature } from '@solana/kit';
import { z } from 'zod';

const pumpMigrationSchema = z.looseObject({
  txType: z.literal('migrate'),
  pool: z.literal('pump-amm'),
  mint: z.string().refine((value) => isAddress(value)),
  signature: z.string().refine((value) => isSignature(value)),
});

export type PumpPortalMigration = {
  readonly mint: string;
  readonly signature: string;
};

export const parsePumpPortalMigration = (frame: unknown): PumpPortalMigration | null => {
  const parsed = pumpMigrationSchema.safeParse(frame);
  if (!parsed.success) return null;
  return { mint: parsed.data.mint, signature: parsed.data.signature };
};
