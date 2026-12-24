import { isAddress } from '@solana/kit';
import { z } from 'zod';

const solanaAddress = z.string().refine((value) => isAddress(value));

const pumpNewTokenSchema = z.looseObject({
  txType: z.literal('create'),
  pool: z.literal('pump'),
  mint: solanaAddress,
  traderPublicKey: solanaAddress,
  is_mayhem_mode: z.boolean().optional().catch(undefined),
});

export type PumpPortalNewToken = {
  readonly mint: string;
  readonly creatorWallet: string;
  readonly isMayhemMode?: boolean;
};

export const parsePumpPortalNewToken = (frame: unknown): PumpPortalNewToken | null => {
  const parsed = pumpNewTokenSchema.safeParse(frame);
  if (!parsed.success) return null;
  const { mint, traderPublicKey, is_mayhem_mode } = parsed.data;
  return {
    mint,
    creatorWallet: traderPublicKey,
    ...(is_mayhem_mode !== undefined && { isMayhemMode: is_mayhem_mode }),
  };
};
