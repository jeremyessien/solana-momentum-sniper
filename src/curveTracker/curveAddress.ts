import { address, getAddressEncoder, getProgramDerivedAddress } from '@solana/kit';
import { PUMP_FUN_PROGRAM_ID } from '../shared/launchpadPrograms.js';

const PUMP_PROGRAM = address(PUMP_FUN_PROGRAM_ID);
const BONDING_CURVE_SEED = new TextEncoder().encode('bonding-curve');
const addressEncoder = getAddressEncoder();

export const curveAddressOf = async (mint: string): Promise<string> => {
  const [pda] = await getProgramDerivedAddress({
    programAddress: PUMP_PROGRAM,
    seeds: [BONDING_CURVE_SEED, addressEncoder.encode(address(mint))],
  });
  return pda;
};
