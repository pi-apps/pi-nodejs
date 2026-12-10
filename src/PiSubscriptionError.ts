// Error codes of the subscription contract as deployed on Pi Testnet (v1, CCUF75B6...); any other code is
// reported as UnknownError. Verified against the deployed wasm; after a contract upgrade, compare with
// `stellar contract info interface --id <contract> --network pi-testnet` (enum ContractError).
const contractErrorNames: Record<number, string> = {
  1: "InvalidPrice",
  2: "InvalidPeriod",
  3: "AlreadySubscribed",
  4: "SubscriptionNotFound",
  5: "ServiceNotFound",
  6: "Unauthorized",
  7: "AlreadyCancelled",
  8: "TimestampOverflow",
  9: "NotServiceOwner",
  10: "InvalidServiceName",
  11: "SubscriptionExpired",
  12: "ServiceNotActive",
  13: "NoAdminProposed",
  14: "NotProposedAdmin",
  15: "NoUpgradeProposed",
  16: "UpgradeTimelockNotElapsed",
  17: "UpgradeAlreadyPending",
};

export type PiSubscriptionErrorCode =
  | "account_not_found"
  | "fee_too_high"
  | "invalid_contract_address"
  | "invalid_limit"
  | "invalid_merchant_secret"
  | "invalid_mode"
  | "invalid_network_passphrase"
  | "invalid_offset"
  | "invalid_options"
  | "invalid_rpc_url"
  | "invalid_service_id"
  | "invalid_timeout"
  | "rpc_error"
  | "simulation_failed"
  | "state_archived"
  | "transaction_failed"
  | "transaction_not_confirmed"
  | "transaction_rejected"
  | "unexpected_response";

const errorMessages: Record<PiSubscriptionErrorCode, string> = {
  account_not_found: "The merchant account does not exist on this network.",
  fee_too_high:
    "The fee exceeds a limit: what a transaction can carry, maxFee, or the footprint guard's bound (see detail).",
  invalid_contract_address: "Contract address must be a contract address (C...).",
  invalid_limit: "Limit must be an integer in 0..4294967295.",
  invalid_merchant_secret: "Merchant secret must be a valid secret seed (S...).",
  invalid_mode: 'Mode must be "simulate" or "submit".',
  invalid_network_passphrase: "networkPassphrase must be a non-empty string.",
  invalid_offset: "Offset must be an integer in 0..4294967295.",
  invalid_options: 'Options must be an object, e.g. { mode: "simulate" }.',
  invalid_rpc_url: "rpcUrl must be an http(s) URL.",
  invalid_service_id: "Service ID must be a non-negative integer that fits in a u64.",
  invalid_timeout: "timeoutSecs must be an integer in 1..4294967295.",
  rpc_error: "The RPC server request failed.",
  simulation_failed: "The process call failed in simulation.",
  state_archived: "Contract state needed by this call is archived and must be restored first.",
  transaction_failed: "The transaction failed on chain.",
  transaction_not_confirmed: "The transaction was sent but its outcome is not known yet.",
  transaction_rejected: "The RPC server did not accept the transaction.",
  unexpected_response: "The RPC server returned something the SDK could not read.",
};

export interface PiSubscriptionErrorAdditionalData {
  data?: {
    // The attempted transaction's hash, when available. With transaction_not_confirmed, look it up to check
    // whether the transaction landed.
    txid?: string;
    // The contract error behind simulation_failed, when the contract raised one.
    contractErrorCode?: number;
    contractErrorName?: string;
    // Error text from the RPC server, with URL user information removed.
    detail?: string;
    // Set when process() retried: the first transaction, which was included and failed.
    firstAttempt?: PiSubscriptionFirstAttempt;
  };
}

// The first transaction of a process() call that was retried. It was included in a ledger and failed. The merchant
// paid its fee and the account's sequence number advanced.
export interface PiSubscriptionFirstAttempt {
  txid: string;
  detail: string;
  // Set when the footprint guard didn't prepare the first transaction (see footprintGuardError below).
  footprintGuardError?: string;
}

export interface IPiSubscriptionError {
  code: string;
  txid?: string;
  contractErrorCode?: number;
  contractErrorName?: string;
  detail?: string;
  firstAttempt?: PiSubscriptionFirstAttempt;
  footprintGuardError?: string;
}

// The user information of a URL in error text (scheme://user:password@host), to be removed. Find the URL delimiter
// before checking the scheme to avoid rescanning long diagnostic tokens.
// - Credentials as a URL carries them (percent-encoded: no `"'<>,;`, no whitespace) are removed up to their `@`.
// - Credentials holding one of `"'<>,;` raw are removed only when the `@` after them is followed by a host, an optional
//   port and the end of an authority (`/`, `?`, `#`, `\`, whitespace or the end of the text). Otherwise the match
//   would run past the end of a URL without credentials ("https://host","by":"ops@example.com") and remove text up
//   to an unrelated `@`.
const URL_CREDENTIALS =
  /:\/\/(?<=[a-z][a-z\d+.-]*:\/\/)(?:[^\s/?#\\"'<>,;]*|[^\s/?#\\]*(?=@(?:\[[^\]\s/?#\\@]*\]|[^\s/?#\\@:"'<>,;]*)(?::\d*)?(?:[\s/?#\\]|$)))@/gi;

export class PiSubscriptionError extends Error implements IPiSubscriptionError {
  public code: string;
  public txid?: string;
  public contractErrorCode?: number;
  public contractErrorName?: string;
  public detail?: string;
  public firstAttempt?: PiSubscriptionFirstAttempt;
  // Set by process() when the footprint guard didn't prepare the transaction sent last (the retry once it was sent,
  // otherwise the first), which was then sent as simulated: the guard's error code and detail, or
  // "fallback: <reason>" when it fell back without an error. firstAttempt carries the first transaction's.
  public footprintGuardError?: string;

  constructor(code: PiSubscriptionErrorCode, data?: PiSubscriptionErrorAdditionalData) {
    const contractError = data?.data?.contractErrorName
      ? ` ${data.data.contractErrorName} (#${data.data.contractErrorCode})`
      : "";
    super((code in errorMessages ? errorMessages[code] : "Unknown error") + contractError);
    this.code = code;
    this.txid = data?.data?.txid;
    this.contractErrorCode = data?.data?.contractErrorCode;
    this.contractErrorName = data?.data?.contractErrorName;
    // Diagnostic text can come from either an RPC exception or a response field.
    const detail = data?.data?.detail;
    this.detail = typeof detail === "string" ? detail.replace(URL_CREDENTIALS, "://") : detail;
    this.firstAttempt = data?.data?.firstAttempt;
  }
}

// Reads "Error(Contract, #N)" out of an RPC error text.
export const parseContractError = (text: string): { contractErrorCode: number; contractErrorName: string } | null => {
  const match = /Error\(Contract, #(\d+)\)/.exec(text);
  if (!match) return null;
  const code = Number(match[1]);
  return { contractErrorCode: code, contractErrorName: contractErrorNames[code] ?? "UnknownError" };
};
