import { getAddressDecoder } from '@solana/kit';
import type { ChainAccount } from '../../infrastructure/solana/swapSimulationRpc.js';
import { err, ok, type Result } from '../../shared/result.js';
import { ADDRESS_LOOKUP_TABLE_PROGRAM } from '../../shared/solanaPrograms.js';

// The token program's account layout: mint 32, owner 32, amount 8, delegate 4+32, state 1,
// native 4+8, delegated amount 8, close authority 4+32. Token-2022 accounts start the same way.
export const TOKEN_ACCOUNT_BYTES = 165;
export const TOKEN_ACCOUNT_READY = 1;

export type TokenAccountState = {
  readonly mint: string;
  readonly owner: string;
  readonly amount: bigint;
  // Who else may spend from the account, if anyone.
  readonly delegate: string | null;
  // 1 is in use, 2 is frozen, 0 is not set up.
  readonly state: number;
  // Who else may close the account, if anyone.
  readonly closeAuthority: string | null;
};

const addressDecoder = getAddressDecoder();

const addressAt = (data: Uint8Array, offset: number): string =>
  addressDecoder.decode(data.subarray(offset, offset + 32));

const view = (data: Uint8Array): DataView =>
  new DataView(data.buffer, data.byteOffset, data.byteLength);

// undefined when the data is too short to be a token account.
export const decodeTokenAccount = (data: Uint8Array): TokenAccountState | undefined => {
  if (data.length < TOKEN_ACCOUNT_BYTES) return undefined;
  const fields = view(data);
  // An optional address is a four-byte marker and then the address. Any marker but zero counts as
  // set, so a marker this code does not know never reads as "nobody".
  const optionalAddressAt = (offset: number): string | null =>
    fields.getUint32(offset, true) === 0 ? null : addressAt(data, offset + 4);
  return {
    mint: addressAt(data, 0),
    owner: addressAt(data, 32),
    amount: fields.getBigUint64(64, true),
    delegate: optionalAddressAt(72),
    state: fields.getUint8(108),
    closeAuthority: optionalAddressAt(129),
  };
};

const TABLE_HEADER_BYTES = 56;
const TABLE_KIND = 1;
const MAX_TABLE_ADDRESSES = 256;
const NEVER = 0xffff_ffff_ffff_ffffn;

// The addresses a transaction may load from a lookup table, in the table's own order, or why the
// table cannot be used. The layout is a 56-byte header (kind u32, deactivation slot u64, last
// extended slot u64, start index u8, authority, padding) and then the addresses.
export const decodeLookupTable = (
  account: ChainAccount | null,
  readAtSlot: bigint,
): Result<readonly string[], string> => {
  if (account === null || account.lamports === 0n) return err('does not exist');
  if (account.owner !== ADDRESS_LOOKUP_TABLE_PROGRAM) return err('is not a lookup table');
  const { data } = account;
  if (data.length !== account.space) return err('was not read whole');
  const count = (data.length - TABLE_HEADER_BYTES) / 32;
  if (!Number.isInteger(count) || count < 0 || count > MAX_TABLE_ADDRESSES) {
    return err('is not in the form of a lookup table');
  }
  const fields = view(data);
  if (fields.getUint32(0, true) !== TABLE_KIND) return err('is not in the form of a lookup table');
  // A table being closed stops working partway through, so it is not used at all.
  if (fields.getBigUint64(4, true) !== NEVER) return err('is being closed');
  // Addresses added in a slot cannot be loaded until a later one. Until then only those before the
  // start index can.
  const lastExtendedSlot = fields.getBigUint64(12, true);
  const usable = readAtSlot > lastExtendedSlot ? count : Math.min(fields.getUint8(20), count);
  const addresses: string[] = [];
  for (let index = 0; index < usable; index += 1) {
    addresses.push(addressAt(data, TABLE_HEADER_BYTES + index * 32));
  }
  return ok(addresses);
};
