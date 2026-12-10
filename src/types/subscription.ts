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
  // Overrides for the Pi Testnet defaults. Credentials in rpcUrl (https://user:password@host/) are sent as an
  // HTTP Basic Authorization header.
  rpcUrl?: string;
  networkPassphrase?: string;
  contractAddress?: string;
  // How long the signed transaction stays valid for inclusion, in seconds. Defaults to 180.
  timeoutSecs?: number;
  // Whether to retry once when the contract call fails on chain in a way a fresh simulation can fix. Default true.
  retry?: boolean;
  // Whether to prepare the transaction for charges the simulation counted as failed but the network may allow
  // (it reads extra ledger entries and widens the footprint, resources and fee). Default true.
  footprintGuard?: boolean;
  // The most one attempt may cost, in stroops (inclusion fee plus declared resource fee): an attempt whose fee is
  // higher is not signed or sent and the call fails with fee_too_high. Per attempt: with a retry the merchant can pay
  // up to twice this. Unset by default (no cap beyond what a transaction can carry).
  maxFee?: IntegerInput;
}

export interface ProcessSubmitResult {
  txid: string;
  ledger: number;
  result: ProcessResult;
  // Set when the call was retried: the first transaction, which was included and failed (its fee was paid).
  firstAttempt?: PiSubscriptionFirstAttempt;
  // Set when the footprint guard didn't prepare the transaction sent last (the retry once it was sent, otherwise the
  // first), which was then sent as simulated: the error code and detail when its getLedgerEntries requests failed or
  // their reply couldn't be used, e.g. "rpc_error: getLedgerEntries: ..." (first attempt only: on the retry such an
  // error ends the call), or "fallback: <reason>" when it fell back without an error (a per-transaction limit, a fee
  // that doesn't fit, missing network settings), e.g. "fallback: widened transaction exceeds txMaxWriteBytes".
  // firstAttempt.footprintGuardError is the first transaction's. Errors carry the same properties.
  footprintGuardError?: string;
}
