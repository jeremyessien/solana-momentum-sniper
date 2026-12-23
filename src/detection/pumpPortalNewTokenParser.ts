import { isAddress } from '@solana/kit';
import { z } from 'zod';

const solanaAddress = z.string().refine((value) => isAddress(value));

const pumpNewTokenSchema = z.looseObject({
  txType: z.literal('create'),
  pool: z.literal('pump'),
  mint: solanaAddress,
  traderPublicKey: solanaAddress,
});

export type PumpPortalNewToken = {
  readonly mint: string;
  readonly creatorWallet: string;
};

export const parsePumpPortalNewToken = (frame: unknown): PumpPortalNewToken | null => {
  const parsed = pumpNewTokenSchema.safeParse(frame);
  if (!parsed.success) return null;
  return { mint: parsed.data.mint, creatorWallet: parsed.data.traderPublicKey };
};
