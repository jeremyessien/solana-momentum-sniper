import { getBase58Decoder } from '@solana/kit';
import { PUMP_FUN_PROGRAM_ID } from '../shared/launchpadPrograms.js';
import { CURVE_SLICE } from './curveAccount.js';
import { BONDING_CURVE_DISCRIMINATOR } from './decodeBondingCurve.js';

// A subscription matches the top seven bytes of the creation slot, so it covers one block of 256
// slots: about 56 seconds at the 0.22 s slots measured on 24 Dec 2026.
const BLOCK_BITS = 8n;
const CREATION_SLOT_OFFSET = CURVE_SLICE.offset + CURVE_SLICE.length - 8;
const MAYHEM_OFFSET = 81;
const QUOTE_MINT_OFFSET = 83;
const DEFAULT_ADDRESS_BASE58 = '11111111111111111111111111111111';

// How old a curve found after a start or a reconnect can be: about 30 minutes at today's slot
// speed. Tracked curves keep their own blocks, so this doesn't limit how long one is tracked.
// Two blocks ahead are subscribed before their first curve can be created.
export const BLOCKS_BEHIND = 32n;
export const BLOCKS_AHEAD = 2n;

const base58 = getBase58Decoder();

export const blockOf = (slot: bigint): bigint => slot >> BLOCK_BITS;

export const oldestWatchedBlock = (currentSlot: bigint): bigint =>
  blockOf(currentSlot) - BLOCKS_BEHIND;

export const watchedBlocks = (currentSlot: bigint): readonly bigint[] => {
  const current = blockOf(currentSlot);
  const blocks: bigint[] = [];
  for (let block = oldestWatchedBlock(currentSlot); block <= current + BLOCKS_AHEAD; block += 1n) {
    if (block >= 0n) blocks.push(block);
  }
  return blocks;
};

const creationBlockBytes = (block: bigint): string => {
  const slot = new Uint8Array(8);
  new DataView(slot.buffer).setBigUint64(0, block << BLOCK_BITS, true);
  return base58.decode(slot.subarray(1));
};

export const creationBlockSubscription = (block: bigint): readonly unknown[] => [
  PUMP_FUN_PROGRAM_ID,
  {
    encoding: 'base64+zstd',
    commitment: 'confirmed',
    dataSlice: CURVE_SLICE,
    filters: [
      { memcmp: { offset: 0, bytes: base58.decode(new Uint8Array(BONDING_CURVE_DISCRIMINATOR)) } },
      { memcmp: { offset: MAYHEM_OFFSET, bytes: base58.decode(new Uint8Array([0])) } },
      { memcmp: { offset: QUOTE_MINT_OFFSET, bytes: DEFAULT_ADDRESS_BASE58 } },
      { memcmp: { offset: CREATION_SLOT_OFFSET + 1, bytes: creationBlockBytes(block) } },
    ],
  },
];
