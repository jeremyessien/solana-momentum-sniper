import { address, getAddressEncoder, getProgramDerivedAddress } from '@solana/kit';

const PUMP_PROGRAM = address('6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P');
const BONDING_CURVE_SEED = new TextEncoder().encode('bonding-curve');
const addressEncoder = getAddressEncoder();

export const curveAddressOf = async (mint: string): Promise<string> => {
  const [pda] = await getProgramDerivedAddress({
    programAddress: PUMP_PROGRAM,
    seeds: [BONDING_CURVE_SEED, addressEncoder.encode(address(mint))],
  });
  return pda;
};
