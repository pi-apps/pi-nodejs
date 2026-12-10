import { PaymentDTO } from "./types/index.js";
import {
  PiPaymentApiValidationErrorCode,
  PiPaymentApiCreateErrorCode,
  PiPaymentApiCompleteErrorCode,
  PiPaymentApiCancelErrorCode,
} from "./types/errors.js";
import { OperationResultCode, TransactionResultCode } from "./utils.js";

export type PiPaymentSdkErrorCode =
  | TransactionResultCode
  | OperationResultCode
  | "amount_not_number"
  | "api_key_not_string"
  | "cancel_in_progress"
  | "envelope_expired"
  | "envelope_mismatch"
  | "invalid_sent_transaction"
  | "invalid_wallet_private_seed"
  | "landed_unlinked"
  | "memo_not_string"
  | "metadata_not_object"
  | "missing_amount"
  | "missing_api_key"
  | "missing_memo"
  | "missing_metadata"
  | "missing_uid"
  | "missing_wallet_private_seed"
  | "payment_already_has_linked_txid"
  | "payment_data_not_object"
  | "private_seed_mismatch"
  | "uid_not_string"
  | "wallet_private_seed_not_56_chars_long"
  | "wallet_private_seed_not_starts_with_S"
  | "wallet_private_seed_not_string";

export type PiPaymentApiErrorCode =
  | PiPaymentApiCancelErrorCode
  | PiPaymentApiCompleteErrorCode
  | PiPaymentApiCreateErrorCode
  | PiPaymentApiValidationErrorCode;

export type PiPaymentErrorCode = PiPaymentSdkErrorCode | PiPaymentApiErrorCode;

const errorMessages: Record<PiPaymentSdkErrorCode, string> = {
  amount_not_number: "Amount must be a number.",
  api_key_not_string: "API key must be a string.",
  cancel_in_progress:
    "A cancelPayment for this payment is running on this instance: nothing was sent. Wait for its outcome (it can still find the payment paid) before submitting.",
  envelope_expired:
    "Horizon has no successful record of this transaction, and its validity window (maxTime) has passed, so it can no longer be included. A lagging Horizon replica can miss a transaction: look the txid up yourself before paying again, and make sure no other transaction for this payment (from another process or instance) may still land.",
  envelope_mismatch: "The envelope is not a transaction this app wallet signed for this payment.",
  landed_unlinked:
    "This envelope's transaction (txid) landed on chain, but the platform doesn't link it to the payment: the payment is cancelled, or linked to another transaction (linkedTxid). It paid outside the payment: don't pay the payment again, reconcile this transaction.",
  invalid_sent_transaction:
    "The stored transaction must be { txid, maxTime } (a 64-character hex hash and Unix seconds) or { envelopeXdr }, as an earlier payment error gave them.",
  invalid_wallet_private_seed: "Invalid wallet private seed.",
  memo_not_string: "Memo must be a string.",
  metadata_not_object: "Metadata must be an object.",
  missing_amount: "Missing amount.",
  missing_api_key: "Missing API key.",
  missing_memo: "Missing memo.",
  missing_metadata: "Missing metadata.",
  missing_uid: "Missing uid.",
  missing_wallet_private_seed: "Missing wallet private seed.",
  payment_already_has_linked_txid: "This payment already has a linked txid.",
  payment_data_not_object: "Payment data must be an object.",
  private_seed_mismatch: "You should use a private seed of your app wallet.",
  uid_not_string: "Uid must be a string.",
  wallet_private_seed_not_56_chars_long: "Wallet private seed must be 56-character long.",
  wallet_private_seed_not_starts_with_S: "Wallet private seed must starts with 'S'.",
  wallet_private_seed_not_string: "Wallet private seed must be a string.",
  tx_failed: "Transaction failed.",
  tx_too_early: "Transaction submitted too early.",
  tx_too_late: "Transaction submitted too late.",
  tx_missing_operation: "Transaction is missing operation.",
  tx_bad_seq: "Transaction was submitted with invalid sequence number.",
  tx_bad_auth: "Transaction contains too few valid signatures.",
  tx_insufficient_balance: "Source account doesn't have enough balance for this transaction.",
  tx_no_source_accout: "Transaction has no source account.",
  tx_no_source_account: "Transaction has no source account.",
  tx_bad_minseq_age_or_gap: "Transaction's minimum sequence age or gap isn't met.",
  tx_not_supported: "Transaction type is not supported.",
  tx_bad_sponsorship: "Transaction has invalid sponsorship.",
  tx_fee_bump_inner_failed: "The inner transaction of the fee bump failed.",
  tx_frozen_key_accessed: "Transaction involves a frozen account.",
  tx_insufficient_fee: "Transaction was submitted with insufficient fee.",
  tx_bad_auth_extra: "Transaction contains unused signatures attached.",
  tx_internal_error: "Transaction internal error.",
  op_bad_auth: "Transaction contains too few valid signatures or was submitted to the wrong network.",
  op_no_source_account: "Operation is missing source account.",
  op_not_supported: "Operation is not supported.",
  op_too_many_subentries: "Account reached max number (1000) of subentries.",
  op_exceeded_work_limit: "Operation exceeded the work limit.",
  op_malformed: "The payment is malformed.",
  op_underfunded: "The app wallet doesn't have enough balance for this payment.",
  op_src_no_trust: "The app wallet has no trustline for the payment's asset.",
  op_src_not_authorized: "The app wallet isn't authorized to send the payment's asset.",
  op_no_destination: "The destination account doesn't exist.",
  op_no_trust: "The destination has no trustline for the payment's asset.",
  op_not_authorized: "The destination isn't authorized to hold the payment's asset.",
  op_line_full: "The destination's trustline is full.",
  op_no_issuer: "The payment's asset issuer doesn't exist.",
};

// Messages for Pi Platform codes the SDK also raises itself (for example when it reads a closed payment before
// paying it), so an error without the platform's own text isn't "Unknown error".
export const platformCodeMessages: Readonly<Record<string, string>> = {
  cancelled_payment: "The payment is cancelled on the Pi Platform.",
  already_completed: "The payment is already completed on the Pi Platform.",
  payment_not_found: "The Pi Platform has no payment with this identifier for this app.",
  ongoing_payment_found: "The user has an incomplete payment with this app: complete or cancel it before creating another.",
};

// The SDK's own text for a code, if it has one.
export const defaultMessage = (code: string): string | undefined =>
  Object.prototype.hasOwnProperty.call(errorMessages, code)
    ? errorMessages[code as PiPaymentSdkErrorCode]
    : Object.prototype.hasOwnProperty.call(platformCodeMessages, code)
      ? platformCodeMessages[code]
      : undefined;

export interface PiPaymentErrorAdditionalData {
  data?: {
    payment?: PaymentDTO;
    paymentId?: string;
    txid?: string;
    // With a txid this SDK signed: the transaction's maxTime (Unix seconds, on the network's clock). It can't be
    // included in a ledger that closes after it.
    maxTime?: number;
    // With a txid this SDK signed: the signed transaction envelope (base64 XDR). It holds no secret (signatures are
    // public). Resubmitting it (resubmitPayment) can't pay twice: its sequence number lets it land at most once.
    envelopeXdr?: string;
    verificationError?: string;
    // landed_unlinked: the transaction the platform links to the payment, if any.
    linkedTxid?: string;
    // An error the Pi Platform answered: its HTTP status (not named `status`, which Express and Koa error handlers
    // would send to the app's own client). A 5xx, a gateway's 408/499, and for a cancel a 4xx that
    // isn't one of its refusals (401, 429) aren't decisions: the request may have been applied (the message says).
    httpStatus?: number;
  };
  messageOverride?: string;
}

export interface IPiPaymentError {
  code: string;
  payment?: PaymentDTO;
  paymentId?: string;
  txid?: string;
  maxTime?: number;
  envelopeXdr?: string;
  verificationError?: string;
  linkedTxid?: string;
  httpStatus?: number;
}

export class PiPaymentError extends Error implements IPiPaymentError {
  public code: string;
  public payment?: PaymentDTO;
  public paymentId?: string;
  public txid?: string;
  public maxTime?: number;
  public envelopeXdr?: string;
  public verificationError?: string;
  public linkedTxid?: string;
  // The error this one was reported in place of (resubmitPayment reports a transaction this instance holds that
  // Horizon confirmed first; the envelope's own outcome, with its txid and code, is kept here).
  public cause?: PiPaymentError;
  public httpStatus?: number;

  constructor(code: PiPaymentErrorCode, data?: PiPaymentErrorAdditionalData) {
    super(
      data?.messageOverride || (defaultMessage(code) ?? "Unknown error")
    );
    this.code = code;
    this.payment = data?.data?.payment;
    this.paymentId = data?.data?.paymentId;
    this.txid = data?.data?.txid;
    if (data?.data?.maxTime !== undefined) this.maxTime = data.data.maxTime;
    if (data?.data?.envelopeXdr !== undefined) this.envelopeXdr = data.data.envelopeXdr;
    this.verificationError = data?.data?.verificationError;
    if (data?.data?.linkedTxid !== undefined) this.linkedTxid = data.data.linkedTxid;
    if (data?.data?.httpStatus !== undefined) this.httpStatus = data.data.httpStatus;
  }
}
