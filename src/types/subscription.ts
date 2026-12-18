import type { PiSubscriptionFirstAttempt } from "../PiSubscriptionError.js";

// The contract's ProcessResult for one batch.
export interface ProcessResult {
  charged: number; // subscriptions charged in this batch
  failed: number; // subscriptions whose charge failed; the contract turned their auto-renew off
  skipped: number; // subscriptions not due yet, not auto-renewing, or missing
  total: number; // all subscriptions of the service; page through them with offset
}

// A u32 or u64 argument: a number, a bigint or a string of digits.
export type IntegerInput = string | number | bigint;

export type ProcessMode = "simulate" | "submit";

export interface ProcessOptions {
  // "simulate" (default "submit") runs the call on the RPC server without signing or sending it.
  mode?: ProcessMode;
  // Overrides for the Pi Testnet defaults.
  rpcUrl?: string;
  networkPassphrase?: string;
  contractAddress?: string;
  // How long the signed transaction stays valid for inclusion, in seconds. Defaults to 180.
  timeoutSecs?: number;
  // Retry once after a confirmed footprint trap that a fresh simulation fixes (see the README). Off by default. A
  // retried call pays two transaction fees.
  retry?: boolean;
  // Interim mitigation for the RPC's reserve mismatch (see the README): before signing, makes writable what an
  // affected transfer writes. Off by default. The result's guardFallback says why it didn't widen, or widened only
  // partly, when it was tried.
  footprintGuard?: boolean;
}

export interface ProcessSubmitResult {
  txid: string;
  ledger: number;
  result: ProcessResult;
  // Set when the call was retried: the first transaction, which was included and failed (its fee was paid).
  firstAttempt?: PiSubscriptionFirstAttempt;
  // Set when the footprint guard was on and tried, but didn't widen the transaction sent last ("fallback: ...") or
  // widened it without some entries it couldn't read ("partial: ...").
  guardFallback?: string;
}
