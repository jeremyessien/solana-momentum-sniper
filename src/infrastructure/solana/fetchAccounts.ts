import { type Address, createSolanaRpc } from '@solana/kit';
import type { FetchedAccount } from '../../curveTracker/curveTracker.js';
import { redactApiKey } from './heliusEndpoints.js';

export const RPC_TIMEOUT_MS = 10_000;
export const MAX_ACCOUNTS_PER_CALL = 100;

export type ReadAccounts = (
  addresses: readonly string[],
) => Promise<ReadonlyMap<string, FetchedAccount>>;

export const createFetchAccounts = (httpUrl: string): ReadAccounts => {
  const rpc = createSolanaRpc(httpUrl);
  return async (addresses) => {
    if (addresses.length > MAX_ACCOUNTS_PER_CALL) {
      throw new Error(
        `at most ${MAX_ACCOUNTS_PER_CALL} accounts per call, got ${addresses.length}`,
      );
    }
    const response = await rpc
      .getMultipleAccounts(addresses as Address[], { encoding: 'base64', commitment: 'confirmed' })
      .send({ abortSignal: AbortSignal.timeout(RPC_TIMEOUT_MS) })
      .catch((error: unknown) => {
        throw new Error(redactApiKey(error instanceof Error ? error.message : String(error)));
      });
    const result = new Map<string, FetchedAccount>();
    addresses.forEach((address, index) => {
      const value = response.value[index];
      result.set(address, {
        slot: response.context.slot,
        dataBase64: value === null || value === undefined ? null : value.data[0],
      });
    });
    return result;
  };
};

export type ReadSlot = () => Promise<bigint>;

export const createFetchSlot = (httpUrl: string): ReadSlot => {
  const rpc = createSolanaRpc(httpUrl);
  return async () =>
    rpc
      .getSlot({ commitment: 'confirmed' })
      .send({ abortSignal: AbortSignal.timeout(RPC_TIMEOUT_MS) })
      .catch((error: unknown) => {
        throw new Error(redactApiKey(error instanceof Error ? error.message : String(error)));
      });
};
