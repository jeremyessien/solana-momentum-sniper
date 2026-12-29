// Amounts are in the token's smallest unit (lamports for SOL, 1e-6 for USDC).
// minimumOutputAmount and maximumOutputAmount are the range the sender expects the swap to pay,
// worked out from its own price source. A quote outside it means the two price sources disagree.
export type SwapOrder = {
  readonly id: string;
  readonly inputMint: string;
  readonly outputMint: string;
  readonly inputAmount: bigint;
  readonly minimumOutputAmount: bigint;
  readonly maximumOutputAmount: bigint;
  readonly maxSlippageBps: number;
};

export type SwapInstructionAccount = {
  readonly pubkey: string;
  readonly isSigner: boolean;
  readonly isWritable: boolean;
};

export type SwapInstruction = {
  readonly programId: string;
  readonly accounts: readonly SwapInstructionAccount[];
  readonly data: Uint8Array;
};

// What the aggregator answers for one order: the price it quotes and the instructions that would
// carry the swap out.
export type SwapBuild = {
  readonly inputMint: string;
  readonly outputMint: string;
  readonly inputAmount: bigint;
  readonly quotedOutputAmount: bigint;
  // The least the aggregator says the swap would pay before it fails instead.
  readonly worstCaseOutputAmount: bigint;
  readonly slippageBps: number;
  // A fraction of the trade: 0.001 is 0.1%.
  readonly priceImpactFraction: number;
  readonly routeLabels: readonly string[];
  readonly computeBudgetInstructions: readonly SwapInstruction[];
  readonly setupInstructions: readonly SwapInstruction[];
  readonly swapInstruction: SwapInstruction;
  readonly cleanupInstruction: SwapInstruction | null;
  readonly otherInstructions: readonly SwapInstruction[];
  readonly tipInstruction: SwapInstruction | null;
  readonly lookupTableAddresses: readonly string[];
};
