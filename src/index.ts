// Must stay the first import: it checks the Node.js version before any dependency loads in the CommonJS build (in
// the ESM build the dependencies load first; see nodeVersion.ts).
import "./nodeVersion.js";
import * as StellarSdk from "@stellar/stellar-sdk";
import { NetworkPassphrase, PaymentArgs, PaymentDTO, SentTransaction, TransactionData } from "./types/index.js";
import { createPlatformApiClient, isMainnet, isSubmitTransactionErrorResponse } from "./utils.js";
import { config } from "./config.js";
import { AxiosInstance, isAxiosError } from "axios";
import { defaultMessage, PiPaymentError, PiPaymentErrorCode } from "./PiPaymentError.js";
import { PiPaymentApiCancelError, PiPaymentApiCompleteError, PiPaymentApiCreateError } from "./types/errors.js";
import { SmartContract } from "./subscription.js";
import { PiSubscriptionError } from "./PiSubscriptionError.js";
import { warnIfProxyIgnored } from "./proxyWarning.js";

// The first operation's result code, else the transaction's, from a Horizon error the SDK threw (or, for Pi Mainnet's
// 200 answer carrying the error document, the error submitPaymentOnce makes from it). Only a 400 carries a definite
// rejection (a gateway's 5xx can wrap anything), and nothing here may throw: the caller is holding a signed
// transaction's hash.
const rejectionResultCode = (err: unknown): string | undefined => {
  try {
    const response = (err as { response?: { status?: unknown; data?: unknown } } | null)?.response;
    if (response?.status !== 400 || !isSubmitTransactionErrorResponse(response.data)) return undefined;
    const codes: unknown = response.data.extras?.result_codes;
    if (typeof codes !== "object" || codes === null) return undefined;
    const { operations, transaction } = codes as { operations?: unknown; transaction?: unknown };
    const operationCode = Array.isArray(operations)
      ? operations.find((code: unknown) => typeof code === "string" && code !== "")
      : undefined;
    const code: unknown = operationCode ?? transaction;
    if (transaction === "tx_success" || transaction === "tx_fee_bump_inner_success") return undefined;
    // A "success" among rejection codes contradicts itself.
    if (code === "tx_success" || code === "tx_fee_bump_inner_success" || code === "op_success") return undefined;
    return typeof code === "string" && code !== "" ? code : undefined;
  } catch {
    return undefined;
  }
};

const snake = (name: string) => name.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);

// Horizon's name for a transaction result (XDR name txBadSeq -> tx_bad_seq), with the two it spells differently.
const horizonTxCode = (xdrName: string): string =>
  xdrName === "txNoAccount"
    ? "tx_no_source_account"
    : xdrName === "txBadMinSeqAgeOrGap"
      ? "tx_bad_minseq_age_or_gap"
      : snake(xdrName);

// Horizon's name for an operation result: opBadAuth -> op_bad_auth, a payment's paymentNoDestination ->
// op_no_destination.
const horizonOperationCode = (result: StellarSdk.xdr.OperationResult): string => {
  const name = result.switch().name;
  if (name === "opNoAccount") return "op_no_source_account";
  if (name !== "opInner") return snake(name);
  const inner = result.tr().value() as { switch(): { name: string } };
  const innerName = inner.switch().name;
  return snake(innerName.replace(/^payment/, "op"));
};

// Whether a Horizon submit answer's envelope/result XDR is consistent with the transaction that was sent. An absent
// field says nothing; a present one must be readable and agree. `success` says what the result must be.
const xdrAgrees = (
  fields: { envelope_xdr?: unknown; result_xdr?: unknown } | undefined,
  // The transaction that was sent, or just its hash and network (a txid the caller stored).
  transaction: { hash(): Buffer; networkPassphrase: string },
  success: boolean,
  // The transaction result code the answer reports (a rejection): the decoded result must say the same.
  reportedCode?: unknown,
  // The first operation result code the answer reports, when it reports operation codes.
  reportedOperationCode?: string
): boolean => {
  try {
    if (fields?.envelope_xdr !== undefined) {
      if (typeof fields.envelope_xdr !== "string") return false;
      const envelope = StellarSdk.TransactionBuilder.fromXDR(fields.envelope_xdr, transaction.networkPassphrase);
      // Horizon resolves a submission to a fee-bump that wraps it: the inner transaction is ours.
      const inner = "innerTransaction" in envelope ? envelope.innerTransaction : envelope;
      if (!inner.hash().equals(transaction.hash())) return false;
    }
    if (fields?.result_xdr !== undefined) {
      if (typeof fields.result_xdr !== "string") return false;
      const decoded = StellarSdk.xdr.TransactionResult.fromXDR(fields.result_xdr, "base64");
      const outerName = decoded.result().switch().name;
      // A fee-bump around the transaction reports the inner transaction's result: that is the one to check.
      const wrapped = outerName === "txFeeBumpInnerSuccess" || outerName === "txFeeBumpInnerFailed";
      // ...and names the transaction it is about, which must be ours.
      if (wrapped && !decoded.result().innerResultPair().transactionHash().equals(transaction.hash())) return false;
      const core = wrapped ? decoded.result().innerResultPair().result().result() : decoded.result();
      const resultName = core.switch().name;
      const isSuccess = resultName === "txSuccess";
      if (isSuccess !== success) return false;
      // The outer result of a fee-bump must say the same as the inner one.
      if (wrapped && (outerName === "txFeeBumpInnerSuccess") !== isSuccess) return false;
      // The payment has one operation: a result with another number of operation results isn't about it.
      if (resultName === "txFailed" || resultName === "txSuccess") {
        if (core.results().length !== 1) return false;
      }
      if (isSuccess) {
        // The one operation result must be a successful payment.
        const op = core.results()[0];
        const ok =
          op.switch().name === "opInner" &&
          op.tr().switch().name === "payment" &&
          op.tr().paymentResult().switch().name === "paymentSuccess";
        if (!ok) return false;
      }
      if (!isSuccess && resultName === "txFailed") {
        const op = core.results()[0];
        // The one operation is a payment: another kind of operation's result isn't about this transaction.
        if (op.switch().name === "opInner" && op.tr().switch().name !== "payment") return false;
        // A failed transaction's operation can't have succeeded.
        if (op.switch().name === "opInner" && op.tr().switch().name === "payment" && op.tr().paymentResult().switch().name === "paymentSuccess") {
          return false;
        }
      }
      if (typeof reportedCode === "string" && horizonTxCode(resultName) !== reportedCode) return false;
      if (reportedOperationCode !== undefined) {
        // Only a failed transaction has operation results to report.
        if (resultName !== "txFailed") return false;
        if (horizonOperationCode(core.results()[0]) !== reportedOperationCode) return false;
      }
    }
    return true;
  } catch {
    return false;
  }
};

// The state of a platform answer for a payment: booleans for the status flags, and the linked transaction as null or
// an object with a string txid. Anything else can't be acted on.
type PaymentState = { cancelled: boolean; completed: boolean; verified: boolean; txid: string | null; txVerified: boolean | undefined };

// The same, or what is wrong with the answer: the name of the field that is missing, invalid or contradicts another
// (names only, never values).
const readPaymentState = (data: PaymentDTO): PaymentState | { problem: string } => {
  const { status, transaction } = data as { status?: Record<string, unknown>; transaction?: unknown };
  if (typeof status !== "object" || status === null) return { problem: "status" };
  for (const flag of ["developer_approved", "transaction_verified", "cancelled", "user_cancelled", "developer_completed"]) {
    if (typeof status[flag] !== "boolean") return { problem: `status.${flag}` };
  }
  let txid: string | null = null;
  let txVerified: boolean | undefined;
  if (transaction !== null && transaction !== undefined) {
    if (typeof transaction !== "object") return { problem: "transaction" };
    if (typeof (transaction as { txid?: unknown }).txid !== "string" || (transaction as { txid: string }).txid === "") {
      return { problem: "transaction.txid" };
    }
    txid = (transaction as { txid: string }).txid;
    const verified = (transaction as { verified?: unknown }).verified;
    if (verified !== undefined && typeof verified !== "boolean") return { problem: "transaction.verified" };
    txVerified = verified;
  }
  // A payment can't be both completed and cancelled, and a verified transaction needs a transaction.
  if (status.transaction_verified && txid === null) return { problem: "status.transaction_verified (true without a transaction)" };
  if (status.transaction_verified && txVerified === false) {
    return { problem: "status.transaction_verified (true while transaction.verified is false)" };
  }
  const cancelled = (status.cancelled as boolean) || (status.user_cancelled as boolean);
  if (cancelled && status.developer_completed) return { problem: "status.developer_completed (true for a cancelled payment)" };
  return {
    cancelled,
    completed: status.developer_completed as boolean,
    verified: status.transaction_verified as boolean,
    txid,
    txVerified,
  };
};

// The message for a platform answer that can't be acted on, naming what is wrong with it.
const answerProblem = (problem: string, prefix?: string): string =>
  `${prefix ? `${prefix} ` : ""}The Pi Platform's answer can't be trusted: ${problem} is missing, invalid or inconsistent.`;

// What is wrong with a platform answer about a payment, if anything: the field name only.
const paymentAnswerProblem = (data: unknown, paymentId: string): string | undefined => {
  if (typeof data !== "object" || data === null) return "the answer body (not an object)";
  if ((data as { identifier?: unknown }).identifier !== paymentId) return "identifier (not the payment asked about)";
  if ((data as { transaction?: unknown }).transaction === undefined) return "transaction";
  const read = readPaymentState(data as PaymentDTO);
  return "problem" in read ? read.problem : undefined;
};

// How long past a transaction's validity window it may still be included: the ledger close time can trail the clock.
const INCLUSION_GRACE_MS = 10_000;
// Extra time before a transaction's window that Horizon's history must still cover (signing, clock differences).
const HISTORY_MARGIN_MS = 90_000;
// A Horizon whose root reports history_elder_ledger at or below this keeps history back to genesis.
const FULL_HISTORY_ELDER_LEDGER = 2;

// How long this instance keeps remembering a sent transaction (and a cancel that got no decision) after the
// transaction's validity window has ended. Never less than the window: the guard stays while the transaction may
// still be included. After that, the memory is dropped as after a restart, so a long-running server doesn't keep
// every unsettled payment forever. A transaction Horizon confirmed is never dropped (see pruneExpired for what lifts
// it); one other than the transaction the payment was completed with stays, as a record that it paid as well.
const GUARD_RETENTION_MS = 24 * 60 * 60 * 1000;

type SentEntry = {
  txid: string;
  transaction?: StellarSdk.Transaction;
  validUntilMs: number;
  validUntilMono: number;
  maxTimeMs: number;
  network: NetworkPassphrase;
  confirmed: boolean;
  others?: SentEntry[];
};
const PRUNE_INTERVAL_MS = 60_000;

// Every Platform API request is aborted after PI_BACKEND_HORIZON_TIMEOUT_MS (20 s; see utils.ts). An aborted complete or
// cancel may still have been applied by the platform, so its error says to read the payment before retrying.
const COMPLETE_UNDECIDED_MESSAGE =
  "The platform's answer to the completion was lost, late (a platform request is aborted after 20 s), unreadable or a server error: the payment may have been completed. Check it with getPayment before calling completePayment again.";
// A submission whose outcome is unknown: the transaction was signed and may have reached Horizon.
const MAY_HAVE_LANDED_MESSAGE =
  "The transaction was signed and may have landed, or may still land until its maxTime. Don't submit again: send the same envelope with resubmitPayment, or look the txid up on Horizon after maxTime and then complete or cancel.";
// A submit that failed before anything was signed (the platform or Horizon didn't answer, or answered something the
// SDK can't use). It states only what this submission did: a resubmitPayment that joined it (calls for one payment
// share one run) may hold an envelope that was sent earlier, so the message gives no retry advice.
const NOT_SIGNED_MESSAGE =
  "The payment transaction couldn't be prepared (the Pi Platform or Horizon didn't answer usably): this submission signed and sent nothing.";
// A resubmission that failed before the envelope was sent again (only the platform is asked before that): this call
// sent nothing, and the envelope's earlier sending is as unknown as before.
const NOT_RESENT_MESSAGE =
  "The envelope couldn't be sent again (the Pi Platform didn't answer usably): this call sent nothing, and the earlier transaction's outcome is still unknown.";
// cancelPayment's own refusal (the platform's carries its own message): a transaction for the payment is on chain,
// may still be included until its maxTime, or is being submitted right now (then the error has no txid yet).
const TX_PRESENT_MESSAGE =
  "A transaction for this payment is on chain, may still be included, or is being submitted: complete the payment with its txid once known, or cancel only after its maxTime if it never lands.";
// Errors for a lookup Horizon can't answer because it no longer keeps the transaction's ledgers (marked, not matched
// by their wording).
const prunedLookups = new WeakSet<Error>();
const markPruned = (err: PiPaymentError): PiPaymentError => {
  prunedLookups.add(err);
  return err;
};
// A resubmission past the envelope's window whose transaction Horizon shows failed.
const EXPIRED_FAILED_MESSAGE =
  "This transaction failed on chain (Horizon has its failed record): it made no payment, and its window (maxTime) has passed. Make sure no other transaction for this payment (from another process or instance) may still land before paying again.";
// A resubmission past the envelope's window that Horizon can't settle because its history doesn't reach the window:
// asking that Horizon again won't help.
const EXPIRED_PRUNED_MESSAGE =
  "The transaction's validity window has passed, and this Horizon no longer keeps history back to it, so it can't show whether it was included. Nothing was sent. Don't submit the payment again: look the txid up on a Horizon with full history (or another source).";
// Request errors that mean no connection was made, so nothing reached the platform.
const NOT_CONNECTED_CODES = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "ERR_INVALID_URL"]);
// TLS handshake failures (before any request is sent) whose codes don't start with ERR_TLS_ or CERT_.
const TLS_FAILURE_CODES = new Set([
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "UNABLE_TO_GET_ISSUER_CERT",
  "ERR_SSL_WRONG_VERSION_NUMBER",
]);
// 4xx statuses a gateway answers after it may have forwarded the request (a timeout, a closed client).
const FORWARDED_TIMEOUT_STATUSES = new Set([408, 499]);
// A 5xx answer to createPayment: the payment may have been created.
const CREATE_UNDECIDED_MESSAGE =
  "The platform's answer to the payment's creation was lost, late (a platform request is aborted after 20 s), unreadable or a server error: the payment may exist. Look for it with getIncompleteServerPayments before creating it again.";
// A payment held back by a cancelPayment that got no decision from the platform.
const CANCEL_UNSETTLED_BLOCKS_MESSAGE =
  "An earlier cancelPayment for this payment got no decision from the platform: it may still be applied, so nothing was sent. This instance refuses to pay it until a cancelPayment gets the platform's decision (or 24 h pass). Calling cancelPayment again cancels the payment if the platform still can.";
// A payment id the SDK refuses before any request ("", ".", "..", or one a URL can't carry).
const INVALID_ID_MESSAGE = "Not a valid payment identifier: the Pi Platform wasn't asked.";
// A resubmission past the envelope's window whose outcome Horizon can't settle yet.
const EXPIRED_UNSETTLED_MESSAGE =
  "The transaction's validity window has passed, but Horizon can't confirm yet whether it was included. Nothing was sent. Don't submit the payment again: call resubmitPayment with the same envelope later, or look the txid up on Horizon.";
const CANCEL_UNDECIDED_MESSAGE =
  "The platform's answer to the cancel was lost, late (a platform request is aborted after 20 s), unreadable or a server error: the payment may have been cancelled. Check it with getPayment before calling cancelPayment again.";

// A sent transaction for cancelPayment to check on Horizon: one this instance remembers, or one the caller stored.
type SentCheck = {
  txid: string;
  maxTimeMs: number; // Infinity: no limit
  network: NetworkPassphrase;
  // What the Horizon record must be about: the transaction itself, or just its hash and network.
  expected: { hash(): Buffer; networkPassphrase: string };
  transaction?: StellarSdk.Transaction;
  // With only a stored txid: the payment a failed record's envelope must be for.
  payment?: PaymentDTO;
  data: { paymentId: string; txid: string; maxTime?: number; envelopeXdr?: string };
  onChain?: () => void;
  onFailed?: () => void; // a complete record that says it failed (it made no payment)
};

// The message of a Pi Platform error answer. A 4xx is the platform's refusal: its own error_message, else the SDK's
// text for the code, else one naming the code (and a failed verification's reason). Any other status (a 5xx) may
// have been applied: a complete or cancel says so (undecided), and nothing says "refused".
const platformMessage = (
  data: { error: string; error_message?: unknown; verification_error?: unknown },
  status: number | undefined,
  undecided?: string
): string => {
  const code = data.error.slice(0, 100);
  const own = typeof data.error_message === "string" && data.error_message !== "" ? data.error_message : undefined;
  if (status === undefined || status < 400 || status >= 500 || FORWARDED_TIMEOUT_STATUSES.has(status)) {
    if (undecided !== undefined) return own !== undefined ? `${undecided} (Pi Platform: ${own.slice(0, 200)})` : undecided;
    return own ?? `The Pi Platform answered ${code} with HTTP ${status ?? "(no status)"}.`;
  }
  if (own !== undefined) return own;
  const reason = typeof data.verification_error === "string" && data.verification_error !== "" ? ` (${data.verification_error.slice(0, 100)})` : "";
  if (reason === "") {
    const text = defaultMessage(code);
    if (text !== undefined) return text;
  }
  return `The Pi Platform refused the request: ${code}${reason}.`;
};

// The cancel refusals the platform documents. Only these are its decision about the cancel; any other 4xx (an
// authentication failure, a rate limit, a proxy's answer) says nothing about whether an earlier cancel was applied.
const CANCEL_DECISION_CODES: ReadonlySet<string> = new Set([
  "payment_not_found",
  "forbidden",
  "already_completed",
  "cancelled_payment",
  "payment_tx_present",
]);

// Whether a platform answer is the payment that was asked about (an empty object or another payment's data isn't).
const isPaymentAnswer = (data: unknown, paymentId: string): data is PaymentDTO =>
  typeof data === "object" && data !== null && (data as { identifier?: unknown }).identifier === paymentId;

// The payment an ongoing_payment_found refusal names: kept only from a decided 4xx and an answer that passes the checks;
// else only its txid, as linkedTxid.
const ongoingPayment = (status: number | undefined, payment: unknown): { payment: PaymentDTO } | { linkedTxid: string } | undefined => {
  const id = (payment as { identifier?: unknown } | null | undefined)?.identifier;
  const decided = status !== undefined && status >= 400 && status < 500 && !FORWARDED_TIMEOUT_STATUSES.has(status);
  if (decided && typeof id === "string" && paymentAnswerProblem(payment, id) === undefined) return { payment: payment as PaymentDTO };
  const txid = (payment as { transaction?: { txid?: unknown } } | null | undefined)?.transaction?.txid;
  return typeof txid === "string" && txid !== "" ? { linkedTxid: txid } : undefined;
};

// The hash an error body names for the payment asked about; the one for another payment is no use.
const namedTxid = (body: unknown, paymentId: string): string | undefined => {
  const payment = (body as { payment?: PaymentDTO } | null)?.payment;
  const txid = payment?.transaction?.txid;
  return payment?.identifier === paymentId && typeof txid === "string" ? txid : undefined;
};

// The URL path of a payment. An id that could point at another endpoint ("../../v2/me") is no payment id.
const paymentPath = (paymentId: unknown): string => {
  if (typeof paymentId !== "string" || paymentId === "" || paymentId === "." || paymentId === "..") {
    throw new PiPaymentError("payment_not_found", { messageOverride: INVALID_ID_MESSAGE });
  }
  try {
    return `/payments/${encodeURIComponent(paymentId)}`;
  } catch {
    // An unpaired surrogate can't be encoded; it is no payment id either.
    throw new PiPaymentError("payment_not_found", { messageOverride: INVALID_ID_MESSAGE });
  }
};

// Rejects when a Horizon request hasn't answered in time. The request itself can't be aborted through the Stellar
// SDK, so it is left to finish on its own; what matters is that the caller gets an answer.
const withDeadline = <T>(promise: Promise<T>, ms: number): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Horizon did not answer in time")), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });

// Each instance's Platform API client (it holds the API key) and wallet keypair (the seed). They are kept here, not on
// the instance, so they stay out of util.inspect, JSON.stringify and Object.keys and logging a PiNetwork can't leak
// them. (Not ES `#private` fields: those put a `#private;` line in the declaration file, which apps compiling for ES5
// with skipLibCheck off can't compile.)
const credentials = new WeakMap<PiNetwork, { api: AxiosInstance; keypair: StellarSdk.Keypair }>();
const own = (pi: PiNetwork) => {
  const found = credentials.get(pi);
  if (!found) throw new TypeError("not a constructed PiNetwork");
  return found;
};

export default class PiNetwork {
  constructor(apiKey: string, walletPrivateSeed: string) {
    this.validateSeedFormat(walletPrivateSeed);
    this.validateApiKey(apiKey);

    credentials.set(this, { keypair: StellarSdk.Keypair.fromSecret(walletPrivateSeed), api: createPlatformApiClient(apiKey) });
  }

  public createPayment = async (payment: PaymentArgs): Promise<string> => {
    // Once the request is sent, an unknown outcome may still have created the payment.
    let sent = false;
    try {
      this.validatePaymentData(payment);

      const { api } = own(this);
      sent = true;
      const response = await api.post<PaymentDTO>(`/payments`, { payment });
      if (typeof response.data?.identifier !== "string") {
        throw new PiPaymentError("unknown_error", { messageOverride: CREATE_UNDECIDED_MESSAGE });
      }
      return response.data.identifier;
    } catch (err) {
      if (err instanceof PiPaymentError) {
        throw err;
      }

      if (isAxiosError<PiPaymentApiCreateError>(err) && typeof err.response?.data?.error === "string") {
        throw new PiPaymentError(err.response?.data.error, {
          messageOverride: platformMessage(err.response.data, err.response.status, CREATE_UNDECIDED_MESSAGE),
          data: {
            httpStatus: err.response.status,
            // The ongoing payment only from the platform's decided 4xx, and only an answer that passes the checks.
            ...(err.response.data.error === "ongoing_payment_found" ? ongoingPayment(err.response.status, err.response.data.payment) : undefined),
          },
        });
      }

      // Nothing reached the platform (no connection), or it refused the request (a 4xx without the platform's error
      // body, e.g. a proxy's): no payment was created.
      // Anything but a request error (e.g. metadata that can't be serialized) failed before sending.
      const reached =
        sent &&
        isAxiosError(err) &&
        !(err.response === undefined
          ? NOT_CONNECTED_CODES.has(err.code ?? "") || /^(ERR_TLS_|CERT_)/.test(err.code ?? "") || TLS_FAILURE_CODES.has(err.code ?? "")
          : err.response.status >= 400 && err.response.status < 500 && !FORWARDED_TIMEOUT_STATUSES.has(err.response.status));
      throw new PiPaymentError("unknown_error", reached ? { messageOverride: CREATE_UNDECIDED_MESSAGE } : undefined);
    }
  };

  // Payments this instance has signed a transaction for, by payment id, and the calls that are still running.
  // They stop the same payment from being paid twice by a retry or a second concurrent call. They live in memory only:
  // they don't protect across restarts or several server processes.
  // Entries are dropped GUARD_RETENTION_MS after the transaction's validity window, except those Horizon confirmed
  // (see pruneExpired).
  // `transaction` is absent only for a transaction cancelPayment found on chain from a stored txid (always confirmed).
  // `others` keeps the other transactions this instance holds for the payment: ones Horizon confirmed while this
  // one was held confirmed, and an unconfirmed one a landed transaction took the place of (it may still land).
  // Lifting this guard puts the next of them in its place (a confirmed one first), so none is forgotten; an
  // unconfirmed one is dropped once its window and the retention period are over.
  private sentTransactions = new Map<string, SentEntry>();

  // Records a transaction Horizon confirmed for the payment: in place of no guard or an unconfirmed one, else
  // alongside the confirmed one held (once).
  private recordLanded = (paymentId: string, entry: SentEntry): void => {
    const now = this.sentTransactions.get(paymentId);
    const same = (e: SentEntry) => e.txid.toLowerCase() === entry.txid.toLowerCase();
    if (now === undefined) {
      this.sentTransactions.set(paymentId, { ...entry, confirmed: true, others: undefined });
      return;
    }
    if (same(now)) {
      now.confirmed = true;
      return;
    }
    const rest = (now.others ?? []).filter((e) => !same(e));
    if (!now.confirmed) {
      // The landed one goes on top; the unconfirmed one is kept below it (it may still land).
      this.sentTransactions.set(paymentId, { ...entry, confirmed: true, others: [{ ...now, others: undefined }, ...rest] });
      return;
    }
    now.others = [...rest, { ...entry, confirmed: true, others: undefined }];
  };

  // Whether the platform shows the payment completed and verified with this transaction.
  private completedWith = (payment: PaymentDTO, txid: string): boolean => {
    const state = readPaymentState(payment);
    return (
      !("problem" in state) &&
      state.completed &&
      state.verified &&
      state.txVerified === true &&
      state.txid?.toLowerCase() === txid.toLowerCase()
    );
  };

  // A transaction other than this one that this instance holds for the payment and Horizon confirmed.
  private heldConfirmedOther = (paymentId: string, txid: string): SentEntry | undefined => {
    const now = this.sentTransactions.get(paymentId);
    if (now === undefined) return undefined;
    return [now, ...(now.others ?? [])].find((e) => e.confirmed && e.txid.toLowerCase() !== txid.toLowerCase());
  };

  // The txid of an envelope this instance holds for the payment (parsed for the network it was held for).
  private heldTxidOf = (paymentId: string, envelopeXdr: unknown): string | undefined => {
    const now = this.sentTransactions.get(paymentId);
    if (now === undefined || typeof envelopeXdr !== "string") return undefined;
    for (const e of [now, ...(now.others ?? [])]) {
      try {
        const hash = new StellarSdk.Transaction(envelopeXdr, e.network).hash().toString("hex");
        if (hash === e.txid.toLowerCase()) return hash;
      } catch {
        // Not a transaction for that network.
      }
    }
    return undefined;
  };

  // A transaction this instance holds for the payment that Horizon confirmed (a confirmed one first).
  private heldConfirmed = (paymentId: string): SentEntry | undefined => {
    const now = this.sentTransactions.get(paymentId);
    return now === undefined ? undefined : [now, ...(now.others ?? [])].find((e) => e.confirmed);
  };

  // Errors that already say what a held transaction means (passed through by resubmitPaymentChecked).
  private saysHeld = new WeakSet<PiPaymentError>();

  private paidByHeld = (paymentId: string, paid: SentEntry, also = "", cause?: PiPaymentError): PiPaymentError => {
    const out = new PiPaymentError("payment_already_has_linked_txid", {
      messageOverride: `This instance holds a transaction for the payment that Horizon confirmed on chain (the txid on this error): the payment is paid. Nothing was sent; settle that transaction.${also}`,
      data: this.sentData(paymentId, paid),
    });
    if (cause !== undefined) out.cause = cause;
    this.saysHeld.add(out);
    return out;
  };

  // Whether this instance knows the transaction landed: confirmed on top, or among the others it holds.
  private knownLanded = (paymentId: string, txid: string): boolean => {
    const now = this.sentTransactions.get(paymentId);
    return now !== undefined && [now, ...(now.others ?? [])].some((e) => e.confirmed && e.txid.toLowerCase() === txid.toLowerCase());
  };

  // Lifts this guard (when it is still the one held): the next transaction known to have landed, if any, takes its
  // place.
  private liftGuard = (paymentId: string, entry: SentEntry): void => {
    if (this.sentTransactions.get(paymentId) !== entry) return;
    const others = entry.others ?? [];
    const next = others.find((e) => e.confirmed) ?? others[0];
    const rest = others.filter((e) => e !== next);
    if (next === undefined) this.sentTransactions.delete(paymentId);
    else this.sentTransactions.set(paymentId, { ...next, others: rest.length > 0 ? rest : undefined });
  };
  private cancelsInFlight = new Map<string, number>();
  // cancelPayment calls still checking a payment's transaction (on Horizon) before asking the platform, per payment.
  private cancelsChecking = new Map<string, number>();
  // Payments whose cancel request ended without a platform decision (timeout, dropped connection, unreadable
  // answer): the platform may still cancel them, so this instance doesn't pay them until a cancel is settled.
  // payment -> clock tick at which its cancel was left undecided, and the monotonic time of that (for pruning).
  private cancelsUnsettled = new Map<string, { tick: number; atMono: number }>();
  private lastPruneMono = -Infinity;
  private cancelClock = 0;
  private cancelDecisions = new Map<string, number>(); // platform decisions seen per payment (orders overlapping cancels)
  private submissionsInFlight = new Map<string, Promise<string>>();

  // The error data for a transaction this instance sent: its hash, its maxTime (Unix seconds) so a caller can wait
  // out the validity window, even after a restart, before deciding it never landed, and its signed envelope, which
  // resubmitPayment can send again after a restart (same sequence number: it lands at most once).
  private sentData = (
    paymentId: string,
    sent: { txid: string; maxTimeMs: number; transaction?: StellarSdk.Transaction } | undefined
  ): { paymentId: string; txid: string; maxTime?: number; envelopeXdr?: string } | undefined => {
    if (sent === undefined) return undefined;
    let envelopeXdr: string | undefined;
    try {
      envelopeXdr = sent.transaction?.toXDR();
    } catch {
      envelopeXdr = undefined; // the hash and maxTime still go along
    }
    return {
      paymentId,
      txid: sent.txid,
      ...(Number.isFinite(sent.maxTimeMs) && sent.maxTimeMs > 0 ? { maxTime: sent.maxTimeMs / 1000 } : undefined),
      ...(typeof envelopeXdr === "string" && envelopeXdr !== "" ? { envelopeXdr } : undefined),
    };
  };

  // Forgets sent transactions and undecided cancels GUARD_RETENTION_MS after the transaction's validity window, by
  // both clocks, unless a call for the payment is running. At most once per PRUNE_INTERVAL_MS.
  // A transaction Horizon confirmed is never forgotten: the payment is paid. Only completePayment (a verified
  // completion with it, or already_completed when the payment was completed with it) or resubmitPayment
  // (landed_unlinked, or the payment completed and verified with it) lifts its guard. Forgetting it would let
  // cancelPayment cancel a paid payment unchecked and submitPayment pay it again.
  private pruneExpired = (): void => {
    const mono = performance.now();
    if (mono - this.lastPruneMono < PRUNE_INTERVAL_MS) return;
    this.lastPruneMono = mono;
    const wall = Date.now();
    const busy = (paymentId: string) =>
      this.submissionsInFlight.has(paymentId) || this.cancelsInFlight.has(paymentId) || this.cancelsChecking.has(paymentId);
    // An unbounded window (Infinity) is never over.
    const over = (e: SentEntry) =>
      !e.confirmed && wall >= e.validUntilMs + GUARD_RETENTION_MS && mono >= e.validUntilMono + GUARD_RETENTION_MS;
    for (const [paymentId, sent] of this.sentTransactions) {
      if (busy(paymentId)) continue;
      if (sent.others !== undefined) {
        const kept = sent.others.filter((e) => !over(e));
        sent.others = kept.length > 0 ? kept : undefined;
      }
      if (over(sent)) this.liftGuard(paymentId, sent);
    }
    for (const [paymentId, mark] of this.cancelsUnsettled) {
      if (!busy(paymentId) && mono >= mark.atMono + GUARD_RETENTION_MS) this.cancelsUnsettled.delete(paymentId);
    }
  };

  // It doesn't share a running resubmission's outcome (which is about that envelope): it waits for it, then runs its
  // own checks.
  public submitPayment = async (paymentId: string): Promise<string> => {
    for (
      let running = typeof paymentId === "string" ? this.submissionsInFlight.get(paymentId) : undefined;
      running !== undefined && this.resubmittingEnvelope.has(paymentId);
      running = this.submissionsInFlight.get(paymentId)
    ) {
      await running.catch(() => undefined);
    }
    return this.runSubmission(paymentId, this.submitPaymentOnce);
  };

  // Sends again the signed envelope an error gave (PiPaymentError.envelopeXdr), e.g. after a restart, when this
  // instance no longer remembers the transaction. Nothing new is signed: the envelope must be a transaction this
  // wallet signed for this payment (amount, destination, memo = payment id, network), and its sequence number lets
  // it land at most once, however often it is sent. Resolves with its txid when Horizon confirms it is on chain
  // (also when an earlier submission already landed it).
  // It shares a running resubmission of the same envelope; any other running call for the payment (which may be
  // for another transaction) it waits for, then checks its own envelope.
  public resubmitPayment = async (paymentId: string, envelopeXdr: string): Promise<string> => {
    for (
      let running = typeof paymentId === "string" ? this.submissionsInFlight.get(paymentId) : undefined;
      running !== undefined && (typeof envelopeXdr !== "string" || this.resubmittingEnvelope.get(paymentId) !== envelopeXdr);
      running = this.submissionsInFlight.get(paymentId)
    ) {
      await running.catch(() => undefined);
    }
    return this.runSubmission(paymentId, (id) => {
      this.resubmittingEnvelope.set(id, envelopeXdr);
      return this.resubmitPaymentChecked(id, envelopeXdr);
    });
  };
  // A resubmission's success, unless this instance holds another transaction for the payment (on top, or below this
  // one): then both may have paid, and that is said instead of a plain success.
  private aloneOrRefused = (paymentId: string, txid: string): string => {
    const now = this.sentTransactions.get(paymentId);
    if (now === undefined) return txid;
    const other = now.txid.toLowerCase() !== txid.toLowerCase() ? now : (now.others?.find((e) => e.confirmed) ?? now.others?.[0]);
    if (other !== undefined) throw this.bothMayHavePaid(paymentId, txid, other);
    return txid;
  };

  private bothMayHavePaid = (
    paymentId: string,
    txid: string,
    other: { txid: string; maxTimeMs: number; transaction?: StellarSdk.Transaction },
    replaced = false,
    closed?: { cancelled: boolean; linkedTxid?: string }
  ): PiPaymentError => {
    const tail =
      closed === undefined
        ? " Look both up: the payment can be completed with one of them only (it may already be, with this one); reconcile any other that landed as an extra payment."
        : ` The platform shows the payment ${closed.cancelled ? "cancelled" : `linked to another transaction (linkedTxid)`}: this envelope's transaction paid outside it. Look both up and reconcile each that landed.`;
    const out = new PiPaymentError("payment_already_has_linked_txid", {
      messageOverride: `This instance holds another transaction for the payment (the txid on this error), and this envelope's transaction (${txid}) landed as well: both may have paid.${replaced ? " This instance now guards the payment with this envelope's transaction first (the other one is kept: it may still land)." : ""}${tail}`,
      data: { ...this.sentData(paymentId, other), ...(closed?.linkedTxid !== undefined ? { linkedTxid: closed.linkedTxid } : {}) },
    });
    this.saysHeld.add(out);
    return out;
  };

  // The envelope of the resubmission running for a payment.
  private resubmittingEnvelope = new Map<string, string>();

  // A concurrent call for the same payment shares the running call's outcome instead of sending a second transaction.
  private runSubmission = (paymentId: string, once: (paymentId: string) => Promise<string>): Promise<string> => {
    // The id is checked before it keys anything: it must be a plain string (not a String object) a path can carry.
    try {
      paymentPath(paymentId);
    } catch (err) {
      return Promise.reject(err);
    }
    const running = this.submissionsInFlight.get(paymentId);
    if (running) return running;
    this.pruneExpired();
    const call = once(paymentId).finally(() => {
      this.submissionsInFlight.delete(paymentId);
      // In the same step: no call can see the resubmission ended but its promise still running.
      this.resubmittingEnvelope.delete(paymentId);
    });
    this.submissionsInFlight.set(paymentId, call);
    return call;
  };

  private refuseWhileCancelling = (paymentId: string): void => {
    if ((this.cancelsInFlight.get(paymentId) ?? 0) > 0 || (this.cancelsChecking.get(paymentId) ?? 0) > 0) {
      // Its own code: the cancel may yet find the payment paid, so this is no answer that it was cancelled.
      throw new PiPaymentError("cancel_in_progress", { data: { paymentId } });
    }
  };

  // Reads the payment and refuses to pay one that is closed, linked to a transaction, being cancelled, or answered
  // in a shape that can't be trusted.
  private openPayment = async (paymentId: string): Promise<PaymentDTO> => {
    const payment = await this.readPayment(paymentId);
    const refusal = this.paymentRefusal(paymentId, payment);
    // An untrusted answer's linked txid is only reported (linkedTxid), not given as the payment's.
    if (refusal?.kind === "untrusted" && refusal.error.code === "payment_already_has_linked_txid") {
      throw new PiPaymentError("unknown_error", {
        messageOverride: answerProblem(paymentAnswerProblem(payment, paymentId) ?? "status"),
        data: { paymentId, linkedTxid: refusal.error.txid },
      });
    }
    if (refusal !== undefined) throw refusal.error;
    return payment;
  };

  // The payment, read again for paying it (refused while a cancel runs).
  private readPayment = async (paymentId: string): Promise<PaymentDTO> => {
    // A cancel is running: it may find a stored transaction on chain, or be asking the platform. Paying now could pay
    // twice, or pay a payment that is being cancelled.
    this.refuseWhileCancelling(paymentId);
    // Always read the payment again: what it was when it was created, or when it was last read, may have changed
    // (cancelled, completed, linked to a transaction).
    const payment = await withDeadline(this.getPayment(paymentId), config.PI_BACKEND_HORIZON_TIMEOUT_MS);
    // The platform must have answered for the payment that was asked for: its identifier goes on chain as the memo.
    if (payment.identifier !== paymentId) {
      throw new PiPaymentError("unknown_error", { messageOverride: answerProblem("identifier (not the payment asked about)") });
    }
    return payment;
  };

  // Why a payment can't be paid, if it can't: closed when the platform linked a transaction to it, cancelled it or
  // completed it.
  // kind: closed (the platform linked a transaction, cancelled or completed it), undecided (an earlier cancel got no
  // decision), untrusted (an answer that can't be read).
  private paymentRefusal = (
    paymentId: string,
    payment: PaymentDTO
  ): { error: PiPaymentError; kind: "closed" | "undecided" | "untrusted" } | undefined => {
    // The platform reports "no transaction yet" as null and the state as a status object. An answer without them
    // can't be trusted to say that the payment is open. A linked transaction is reported first: its txid is what
    // the caller needs, whatever else is wrong with the answer.
    const linkedTxid = payment.transaction?.txid;
    if (typeof linkedTxid === "string" && linkedTxid !== "") {
      const untrusted = paymentAnswerProblem(payment, paymentId) !== undefined;
      return {
        error: new PiPaymentError("payment_already_has_linked_txid", { data: { paymentId, txid: linkedTxid } }),
        kind: untrusted ? "untrusted" : "closed",
      };
    }
    const problem = paymentAnswerProblem(payment, paymentId);
    if (problem !== undefined) return { error: new PiPaymentError("unknown_error", { messageOverride: answerProblem(problem) }), kind: "untrusted" };
    // Money must not go out for a payment the platform has closed.
    const { status } = payment;
    if (status.cancelled || status.user_cancelled) {
      return { error: new PiPaymentError("cancelled_payment", { data: { paymentId } }), kind: "closed" };
    }
    if (status.developer_completed) return { error: new PiPaymentError("already_completed", { data: { paymentId } }), kind: "closed" };
    // An earlier cancel request got no decision: it may still be applied. Call cancelPayment again to settle it.
    if (this.cancelsUnsettled.has(paymentId)) {
      return {
        error: new PiPaymentError("unknown_error", { messageOverride: CANCEL_UNSETTLED_BLOCKS_MESSAGE, data: { paymentId } }),
        kind: "undecided",
      };
    }
    return undefined;
  };

  private submitPaymentOnce = async (paymentId: string): Promise<string> => {
    let transaction: StellarSdk.Transaction;
    let payment: PaymentDTO;
    let piHorizon: StellarSdk.Horizon.Server;
    try {
      const earlier = this.sentTransactions.get(paymentId);
      if (earlier !== undefined) {
        throw new PiPaymentError("payment_already_has_linked_txid", { data: this.sentData(paymentId, earlier) });
      }
      payment = await this.openPayment(paymentId);
      const { amount, identifier: paymentIdentifier, from_address: fromAddress, to_address: toAddress } = payment;
      piHorizon = this.getHorizonClient(payment.network);
      const transactionData: TransactionData = {
        amount,
        paymentIdentifier,
        fromAddress,
        toAddress,
      };
      transaction = await this.buildA2UTransaction(piHorizon, transactionData, payment.network);
    } catch (err) {
      if (err instanceof PiPaymentError) throw err;
      // Nothing was signed.
      throw new PiPaymentError("unknown_error", { messageOverride: NOT_SIGNED_MESSAGE });
    }
    return this.sendSigned(paymentId, transaction, payment.network, piHorizon, false);
  };

  // Every resubmitPayment failure, last: a transaction this instance holds that Horizon confirmed (other than this
  // envelope's) is said first, whatever went wrong (the payment is paid); an envelope this instance knows landed
  // gets a failure that says so, not that its outcome is unknown.
  private resubmitPaymentChecked = async (paymentId: string, envelopeXdr: unknown): Promise<string> => {
    const seen: { txid?: string } = {};
    try {
      return await this.resubmitPaymentOnce(paymentId, envelopeXdr, seen);
    } catch (err) {
      // The envelope's txid, also when the call failed before computing it: by the network of a transaction held.
      const own = seen.txid ?? this.heldTxidOf(paymentId, envelopeXdr);
      const paid = own !== undefined ? this.heldConfirmedOther(paymentId, own) : this.heldConfirmed(paymentId);
      // An envelope known to have landed: its failure keeps its txid and says it landed (one that names it, a held
      // transaction, or landed_unlinked is already precise), the original error kept as the cause.
      let failure: unknown = err;
      const held = this.sentTransactions.get(paymentId);
      const heldTxids = held === undefined ? [] : [held, ...(held.others ?? [])].map((e) => e.txid.toLowerCase());
      if (
        own !== undefined &&
        this.knownLanded(paymentId, own) &&
        err instanceof PiPaymentError &&
        !this.saysHeld.has(err) &&
        err.code !== "landed_unlinked" &&
        !(typeof err.txid === "string" && heldTxids.includes(err.txid.toLowerCase()))
      ) {
        const landed = new PiPaymentError("unknown_error", {
          messageOverride: `This envelope's transaction (txid) is known on this instance to have landed on chain, but the payment couldn't be settled now (${err.message}). Nothing was sent; call resubmitPayment again later.`,
          data: { paymentId, txid: own },
        });
        landed.cause = err; // the original code and data (e.g. a txid the platform links)
        failure = landed;
      }
      // A transaction this instance holds that Horizon confirmed is said first, the envelope's own outcome as its
      // cause; passed through only when it already says what the held transaction means (paid, or both may have paid).
      if (paid !== undefined && !(failure instanceof PiPaymentError && this.saysHeld.has(failure))) {
        // Its text (with the txid filled in) and the error itself (err.cause).
        const was =
          failure instanceof PiPaymentError
            ? ` (Also, for this envelope${own !== undefined ? ` (${own})` : ""}: ${own !== undefined ? failure.message.split("(txid)").join(`(${own})`) : failure.message})`
            : "";
        throw this.paidByHeld(paymentId, paid, was, failure instanceof PiPaymentError ? failure : undefined);
      }
      throw failure;
    }
  };

  private resubmitPaymentOnce = async (paymentId: string, envelopeXdr: unknown, seen: { txid?: string } = {}): Promise<string> => {
    let transaction: StellarSdk.Transaction;
    let payment: PaymentDTO;
    let expired: { txid: string; maxTimeMs: number } | undefined;
    // Why the payment can't be paid now (closed by the platform, or held by a cancel that got no decision). Nothing
    // is sent then; but an expired envelope may have landed earlier, which the caller must learn, so it is still
    // looked up and the refusal is given only if it didn't.
    let refusal: PiPaymentError | undefined;
    try {
      payment = await this.readPayment(paymentId);
      const found = this.paymentRefusal(paymentId, payment);
      // An answer that can't be trusted can't check the envelope either, nor decide anything: a linked txid in it is
      // only reported (linkedTxid), not given as the payment's.
      if (found?.kind === "untrusted") {
        if (found.error.code !== "payment_already_has_linked_txid") throw found.error;
        throw new PiPaymentError("unknown_error", {
          messageOverride: `${answerProblem(paymentAnswerProblem(payment, paymentId) ?? "status")} It names a linked transaction (linkedTxid), which can't be relied on: nothing was sent; call resubmitPayment again later.`,
          data: { paymentId, linkedTxid: found.error.txid },
        });
      }
      refusal = found?.error;
      try {
        if (payment.from_address !== own(this).keypair.publicKey()) throw new PiPaymentError("private_seed_mismatch");
        transaction = this.signedEnvelopeFor(payment, envelopeXdr);
      } catch (err) {
        throw refusal ?? err;
      }
      const txid = transaction.hash().toString("hex");
      seen.txid = txid;
      // A transaction whose window has passed can't be included any more: sending it again is pointless. (A clock
      // ahead of the network's only refuses earlier; one behind gets Horizon's tx_too_late.)
      const maxTimeMs = Number(transaction.timeBounds?.maxTime) * 1000;
      if (Number.isFinite(maxTimeMs) && maxTimeMs > 0 && Date.now() >= maxTimeMs) expired = { txid, maxTimeMs };
      // Known to have landed (on top or among the others held), or the payment completed and verified with it:
      // settled as a landed envelope, also within its window, without sending it again or refusing it for the
      // platform's link to it or another held transaction.
      else if (this.knownLanded(paymentId, txid) || this.completedWith(payment, txid)) {
        expired = { txid, maxTimeMs: Number.isFinite(maxTimeMs) && maxTimeMs > 0 ? maxTimeMs : Infinity };
      }
      if (refusal !== undefined) {
        if (expired === undefined) {
          // (A transaction this instance holds that Horizon confirmed is said first by resubmitPaymentChecked, with
          // this refusal as its cause.)
          throw refusal;
        }
      } else if (expired === undefined) {
        // This instance sent another transaction for the payment: it may still land, so this one must not be sent.
        // (An expired one isn't sent: it is looked up, and settleExpired says if both may have paid.)
        const earlier = this.sentTransactions.get(paymentId);
        if (earlier !== undefined && earlier.txid !== txid) {
          throw new PiPaymentError("payment_already_has_linked_txid", { data: this.sentData(paymentId, earlier) });
        }
      }
    } catch (err) {
      if (err instanceof PiPaymentError) throw err;
      throw new PiPaymentError("unknown_error", { messageOverride: NOT_RESENT_MESSAGE });
    }
    if (expired !== undefined) {
      return this.aloneOrRefused(paymentId, await this.settleExpired(paymentId, payment, transaction, expired.txid, expired.maxTimeMs, refusal));
    }
    let horizon: ReturnType<PiNetwork["getHorizonClient"]>;
    try {
      horizon = this.getHorizonClient(payment.network);
    } catch {
      throw new PiPaymentError("unknown_error", { messageOverride: NOT_RESENT_MESSAGE, data: { paymentId, txid: seen.txid } });
    }
    return this.aloneOrRefused(paymentId, await this.sendSigned(paymentId, transaction, payment.network, horizon, true));
  };

  // A resubmitted envelope whose window has passed can't be sent, but it may have landed earlier: Horizon is asked,
  // as cancelPayment asks it about a stored transaction (unless this instance already knows it landed). Nothing is
  // ever sent. The outcomes:
  // - Horizon can't tell yet (within 10 s of maxTime, ledgers not past it, an answer that can't be trusted, pruned
  //   history): unknown_error with the txid (naming the platform's refusal, if any).
  // - Not landed (a failed record, or not found): by the payment's status, read again after the lookup (unreadable:
  //   unknown_error, nothing decided): completed and verified with it, its txid (Horizon lags); else cancelled_payment, already_completed, or
  //   payment_already_has_linked_txid for another linked transaction; then an undecided cancel's refusal; then
  //   another transaction this instance holds; else envelope_expired (failed: it made no payment; linked to this
  //   very transaction: don't complete with it unless found); a failed record while the platform shows the payment
  //   completed and verified with it: unknown_error (they disagree). This instance's own unconfirmed guard for it
  //   is dropped when it failed, or the payment is completed and verified with it; otherwise it stays (a lagging
  //   replica can miss a landed transaction).
  // - Completed and verified with it when the call started: its txid, without asking Horizon or the platform again
  //   (no guard; another transaction this instance holds: both may have paid).
  // - Landed: this instance records it for good (a confirmed guard) before reading the platform again; the
  //   platform's view decides. Another transaction held by this instance: both may have paid (that one is kept: for good if confirmed, until pruned if not). Platform unreadable, or completed without a transaction: unknown_error, can't be read (the guard
  //   stays). Cancelled, or linked (or completed) with another transaction: landed_unlinked (it paid outside the payment), and no guard is
  //   left. Otherwise (linked to it, or to nothing, or completed with it): its txid, to complete the payment with
  //   (completed and verified: no guard is left).
  private settleExpired = async (
    paymentId: string,
    payment: PaymentDTO,
    transaction: StellarSdk.Transaction,
    txid: string,
    maxTimeMs: number,
    refusal: PiPaymentError | undefined
  ): Promise<string> => {
    const data = this.sentData(paymentId, { txid, maxTimeMs, transaction }) ?? { paymentId, txid };
    const withRefusal = (message: string) => (refusal !== undefined ? `${message} (The platform: ${refusal.message})` : message);
    // This instance already knows it is on chain (its submit or a cancel's lookup confirmed it): no lookup, which a
    // lagging replica could contradict.
    // The platform already completed the payment with it, verified on chain: it landed (a lagging Horizon replica
    // isn't asked to contradict that).
    // What the platform said about the payment when the call started (readable: untrusted answers were refused).
    const read = readPaymentState(payment);
    const initial = "problem" in read ? undefined : read;
    const linksThis = initial?.txid != null && initial.txid.toLowerCase() === txid.toLowerCase();
    const completedWithIt = initial !== undefined && initial.completed && initial.verified && initial.txVerified === true && linksThis;
    // Known to have landed: confirmed on top, or among the others this instance holds.
    let onChain = this.knownLanded(paymentId, txid) || completedWithIt;
    let failed = false;
    // Horizon can't tell yet whether it landed: with nothing held for the payment, this instance holds it as sent
    // (unconfirmed), so a submitPayment or cancelPayment here is refused as after a lost reply. Lifted as any
    // unconfirmed guard: a later resubmission finding its failed record or the payment completed and verified with
    // it, a cancellation answer, or 24 h (a later envelope_expired, not found, keeps it).
    const holdUnsettled = () => {
      if (!Number.isFinite(maxTimeMs)) return;
      const endMs = maxTimeMs + INCLUSION_GRACE_MS;
      const entry: SentEntry = {
        txid,
        transaction,
        validUntilMs: endMs,
        validUntilMono: performance.now() + Math.max(0, endMs - Date.now()),
        maxTimeMs,
        network: payment.network,
        confirmed: false,
      };
      const now = this.sentTransactions.get(paymentId);
      if (now === undefined) {
        this.sentTransactions.set(paymentId, entry);
        return;
      }
      // Kept below the transaction held (liftGuard promotes it when that one is lifted; pruned after 24 h).
      if ([now, ...(now.others ?? [])].some((e) => e.txid.toLowerCase() === txid.toLowerCase())) return;
      now.others = [...(now.others ?? []), entry];
    };
    if (!onChain) {
      // A ledger that closes a little late can still include it.
      if (Date.now() < maxTimeMs + INCLUSION_GRACE_MS) {
        holdUnsettled();
        throw new PiPaymentError("unknown_error", { messageOverride: withRefusal(EXPIRED_UNSETTLED_MESSAGE), data });
      }
      try {
        await this.checkSentOnHorizon({
          txid,
          maxTimeMs,
          network: payment.network,
          expected: transaction,
          data,
          onChain: () => (onChain = true),
          onFailed: () => (failed = true),
        });
      } catch (err) {
        if (!onChain) {
          // Every outcome Horizon can't settle reads as one: nothing was sent, ask again later. (The lookup's own
          // messages are worded for cancelPayment.)
          const pruned = err instanceof Error && prunedLookups.has(err);
          holdUnsettled();
          throw new PiPaymentError("unknown_error", {
            messageOverride: withRefusal(pruned ? EXPIRED_PRUNED_MESSAGE : EXPIRED_UNSETTLED_MESSAGE),
            data,
          });
        }
      }
    }
    const held = this.sentTransactions.get(paymentId);
    const bothMayHavePaid = (other: SentEntry, replaced = false, closed?: { cancelled: boolean; linkedTxid?: string }) =>
      this.bothMayHavePaid(paymentId, txid, other, replaced, closed);
    const dropOwnGuard = () => {
      const own = this.sentTransactions.get(paymentId);
      if (own?.txid === txid) this.liftGuard(paymentId, own);
    };
    // What the platform says about the payment now (it may have changed during the lookup); undefined if it can't
    // be read.
    const readNow = async (): Promise<PaymentState | undefined> => {
      try {
        const now = await withDeadline(this.getPayment(paymentId), config.PI_BACKEND_HORIZON_TIMEOUT_MS);
        const state = readPaymentState(now);
        return !("problem" in state) && paymentAnswerProblem(now, paymentId) === undefined ? state : undefined;
      } catch {
        return undefined;
      }
    };
    if (!onChain) {
      // Not landed. A transaction this instance holds that Horizon confirmed comes first (the payment is paid);
      // then what closes or holds the payment, by its status now (not by which refusal the payment's read raised
      // first): cancelled, completed, linked to another transaction, an undecided cancel; then another transaction
      // this instance holds (settle that one). A status that can't be read now decides nothing.
      const status = await readNow();
      const linksThisNow = status?.txid != null && status.txid.toLowerCase() === txid.toLowerCase();
      // It made no payment for sure (failed: its sequence number is used up): this instance's own unconfirmed guard
      // for it is dropped. A payment that reads cancelled doesn't (not found may be a lagging replica): a cancel the
      // platform answers lifts it.
      if (held !== undefined && held.txid === txid && !held.confirmed && failed) dropOwnGuard();
      // Also when it is kept unconfirmed below another transaction.
      const below = this.sentTransactions.get(paymentId);
      if (failed && below?.others !== undefined) {
        const kept = below.others.filter((e) => e.confirmed || e.txid.toLowerCase() !== txid.toLowerCase());
        below.others = kept.length > 0 ? kept : undefined;
      }
      if (status === undefined) {
        throw new PiPaymentError("unknown_error", {
          messageOverride: `${failed ? EXPIRED_FAILED_MESSAGE : (defaultMessage("envelope_expired") as string)} The platform's answer about the payment can't be read now, so nothing else is decided: nothing was sent; call resubmitPayment again later.`,
          data,
        });
      }
      // Completed and verified with it: Horizon lags (not found), done. A failed record contradicts the platform.
      if (status?.completed && status.verified && status.txVerified === true && linksThisNow) {
        if (failed) {
          throw new PiPaymentError("unknown_error", {
            messageOverride:
              "Horizon has a failed record of this transaction, but the platform shows the payment completed and verified with it: the two disagree. Look the txid up on Horizon and check the payment with getPayment.",
            data: { paymentId, txid },
          });
        }
        // Another transaction this instance holds may have paid too: said, not hidden behind a success.
        const heldNow = this.sentTransactions.get(paymentId);
        if (heldNow !== undefined && heldNow.txid !== txid) throw bothMayHavePaid(heldNow);
        dropOwnGuard();
        return txid;
      }
      // (A transaction this instance holds that Horizon confirmed is said first by resubmitPaymentChecked, with the
      // outcome below as its cause.)
      if (status?.cancelled) throw new PiPaymentError("cancelled_payment", { data: { paymentId } });
      // Completed with it (not verified) while Horizon has its failed record: the two disagree, as above.
      if (status?.completed && linksThisNow && failed) {
        throw new PiPaymentError("unknown_error", {
          messageOverride:
            "Horizon has a failed record of this transaction, but the platform shows the payment completed with it: the two disagree. Look the txid up on Horizon and check the payment with getPayment.",
          data: { paymentId, txid },
        });
      }
      if (status?.completed) throw new PiPaymentError("already_completed", { data: { paymentId } });
      if (status?.txid != null && !linksThisNow) {
        throw new PiPaymentError("payment_already_has_linked_txid", { data: { paymentId, txid: status.txid } });
      }
      if (this.cancelsUnsettled.has(paymentId)) {
        throw new PiPaymentError("unknown_error", { messageOverride: CANCEL_UNSETTLED_BLOCKS_MESSAGE, data: { paymentId } });
      }
      // Read again: the platform read above may have let another call lift it meanwhile.
      const heldNow = this.sentTransactions.get(paymentId);
      if (heldNow !== undefined && heldNow.txid !== txid) {
        const heldBelow = (heldNow.others ?? []).some((e) => e.txid.toLowerCase() === txid.toLowerCase());
        throw new PiPaymentError("payment_already_has_linked_txid", {
          ...(failed
            ? {
                messageOverride:
                  "This envelope's transaction failed on chain (Horizon has its failed record: it paid nothing), and this instance holds another transaction for the payment (the txid on this error): settle that one.",
              }
            : heldBelow
              ? {
                  messageOverride:
                    "Horizon didn't find this envelope's transaction past its window, but a lagging replica can miss a landed one, so this instance keeps holding it, below another transaction it holds for the payment (the txid on this error). It is released when Horizon shows it failed (resubmitPayment again), when the payment is completed and that one is settled, or after 24 h; meanwhile cancelPayment is refused.",
                }
              : {}),
          data: this.sentData(paymentId, heldNow),
        });
      }
      if (failed) throw new PiPaymentError("envelope_expired", { messageOverride: EXPIRED_FAILED_MESSAGE, data });
      // Not found: a guard this instance holds stays (a lagging replica can miss a landed transaction).
      throw new PiPaymentError("envelope_expired", {
        ...(linksThisNow
          ? {
              messageOverride: `${defaultMessage("envelope_expired")} The platform links this transaction to the payment: don't complete the payment with it unless you find it on chain.`,
            }
          : {}),
        data,
      });
    }
    // Landed: this instance records it for good (a confirmed guard for it).
    const record = () =>
      this.recordLanded(paymentId, {
        txid,
        transaction,
        validUntilMs: maxTimeMs + INCLUSION_GRACE_MS,
        validUntilMono: performance.now(),
        maxTimeMs,
        network: payment.network,
        confirmed: true,
      });
    // Another transaction this instance holds for the payment may have paid too.
    if (held !== undefined && held.txid !== txid) {
      // The payment is paid (by this one, maybe by both): this one is recorded for good, the held one kept with it.
      // Not when the platform completed and verified the payment with this one: the held one stays as it is (24 h
      // if unconfirmed, for good if confirmed).
      // A confirmed held one stays in place (it landed too), with this one kept alongside; an unconfirmed one is
      // replaced (any guard refuses another payment).
      if (!completedWithIt) {
        record();
        // What the platform shows now (unreadable: as if open): cancelled or linked elsewhere is said.
        const now = await readNow();
        const elsewhere =
          typeof now?.txid === "string" && ![txid, held.txid].some((t) => t.toLowerCase() === (now.txid as string).toLowerCase()) ? now.txid : undefined;
        throw bothMayHavePaid(held, !held.confirmed, now?.cancelled || elsewhere !== undefined ? { cancelled: now?.cancelled === true, linkedTxid: elsewhere } : undefined);
      }
      throw bothMayHavePaid(held);
    }
    // It landed: this instance records it for good now, before the platform is read, so a completePayment that
    // confirms the payment meanwhile lifts the guard (and isn't undone afterwards), and an unreadable platform
    // leaves it recorded. A guard already confirmed stays confirmed. Not when the platform completed and verified the
    // payment with it (settled); landed_unlinked below drops it.
    const wasConfirmed = held?.confirmed === true;
    if (!wasConfirmed && !completedWithIt) record();
    // Completed and verified with it when the call started: done, nothing to read again or to guard.
    if (completedWithIt) {
      dropOwnGuard();
      return txid;
    }
    const view = await readNow();
    const cantRead = () =>
      new PiPaymentError("unknown_error", {
        messageOverride: `This envelope's transaction landed on chain, but the platform's answer about the payment can't be read (or says it was completed without a transaction).${
          this.sentTransactions.get(paymentId)?.txid === txid ? " This instance guards the payment." : ""
        } Check the payment with getPayment before completing or paying it.`,
        data,
      });
    // Unreadable: the guard stays (it landed, so it is never forgotten); completePayment with its txid lifts it,
    // also when the platform answers that the payment is already completed.
    if (view === undefined) throw cantRead();
    // From here the platform's answer decides; landed_unlinked leaves no guard: the error says it paid, and a guard
    // for a transaction the platform doesn't link to the payment would block its cancel with nothing to lift it.
    const linked = view.txid;
    const same = linked !== null && linked.toLowerCase() === txid.toLowerCase();
    // Cancelled (which the platform confirms): this transaction paid outside the payment; nothing left to guard.
    // Another transaction this instance still holds for the payment (after this one's guard is lifted) is named too.
    const alsoHeld = (message: string) => {
      const next = this.sentTransactions.get(paymentId);
      return next !== undefined && next.txid !== txid
        ? `${message} This instance also holds another transaction for the payment (${next.txid}): look it up too.`
        : message;
    };
    if (view.cancelled) {
      dropOwnGuard();
      throw new PiPaymentError("landed_unlinked", {
        messageOverride: alsoHeld(
          same
            ? "The platform cancelled the payment, although this envelope's transaction (txid), which it links to the payment, landed on chain: it paid. Don't pay the payment again, reconcile this transaction."
            : (defaultMessage("landed_unlinked") as string)
        ),
        data: { ...data, ...(linked !== null ? { linkedTxid: linked } : {}) },
      });
    }
    // Linked to another transaction: this one paid outside the payment.
    if (linked !== null && !same) {
      dropOwnGuard();
      throw new PiPaymentError("landed_unlinked", {
        messageOverride: alsoHeld(defaultMessage("landed_unlinked") as string),
        data: { ...data, linkedTxid: linked },
      });
    }
    if (view.completed) {
      // Completed without a transaction: an answer that can't be trusted.
      if (!same) throw cantRead();
      // Completed with it: done. Verified as completePayment requires, nothing is left to guard.
      // Not verified yet: the guard stays (completePayment with it lifts it).
      if (view.verified && view.txVerified === true) dropOwnGuard();
      return txid;
    }
    // Linked to it (not completed yet), or to nothing: complete the payment with it.
    return txid;
  };

  // The transaction in a signed envelope, if it is one this wallet signed for this payment: a single native payment
  // of the payment's amount to its destination, with the payment id as the memo, signed for the payment's network.
  private signedEnvelopeFor = (payment: PaymentDTO, envelopeXdr: unknown): StellarSdk.Transaction => {
    const mismatch = () => new PiPaymentError("envelope_mismatch", { data: { paymentId: payment.identifier } });
    if (typeof envelopeXdr !== "string" || envelopeXdr === "") throw mismatch();
    try {
      const parsed = StellarSdk.TransactionBuilder.fromXDR(envelopeXdr, payment.network);
      // A fee-bump isn't what this SDK signs.
      if ("innerTransaction" in parsed) throw new Error("fee-bump");
      const transaction = parsed as StellarSdk.Transaction;
      const me = own(this).keypair;
      // The hash covers the network passphrase: a signature for another network doesn't verify.
      const hash = transaction.hash();
      const signed = transaction.signatures.some(
        (signature) => signature.hint().equals(me.signatureHint()) && me.verify(hash, signature.signature())
      );
      const raw = transaction.tx as StellarSdk.xdr.Transaction;
      const operations = raw.operations();
      const expectedOperation = StellarSdk.Operation.payment({
        destination: payment.to_address,
        asset: StellarSdk.Asset.native(),
        amount: payment.amount.toString(),
      });
      const ok =
        transaction.toEnvelope().switch().name === "envelopeTypeTx" &&
        transaction.source === me.publicKey() &&
        signed &&
        operations.length === 1 &&
        operations[0].toXDR("base64") === expectedOperation.toXDR("base64") &&
        raw.memo().toXDR("base64") === StellarSdk.Memo.text(payment.identifier).toXDRObject().toXDR("base64");
      if (!ok) throw new Error("not this payment's");
      return transaction;
    } catch {
      throw mismatch();
    }
  };

  // Sends a transaction this instance signed (or a resubmitted envelope it signed earlier) and reads Horizon's
  // answer. The double-pay guard is set before the request goes out.
  private sendSigned = async (
    paymentId: string,
    transaction: StellarSdk.Transaction,
    network: NetworkPassphrase,
    piHorizon: StellarSdk.Horizon.Server,
    resubmit: boolean
  ): Promise<string> => {
    const submittedTxid = transaction.hash().toString("hex");
    // The transaction can be included until its validity window has ended. The window is 180 s from the moment
    // the time bounds were fetched, which is before this point, so counting 180 s of this machine's clock from here
    // ends no earlier than the real window, whatever the difference between this machine's clock and Horizon's. The
    // later of that and the transaction's own maxTime is used, in case this clock is behind. (For a resubmitted
    // envelope this is longer than its window: the guard errs on the side of staying.)
    const maxTimeMs = Number(transaction.timeBounds?.maxTime) * 1000;
    const localEndMs = Date.now() + config.PI_BACKEND_HORIZON_DEFAULT_TIMEBOUNDS * 1000;
    const validUntilMs = Math.max(localEndMs, Number.isFinite(maxTimeMs) ? maxTimeMs : 0) + INCLUSION_GRACE_MS;
    // The same window on the monotonic clock: a step of the wall clock (e.g. a time sync) can't end it early.
    const unbounded = !(Number.isFinite(maxTimeMs) && maxTimeMs > 0); // maxTime 0 means no limit at all
    const submittedMaxTimeMs = unbounded ? Infinity : maxTimeMs;
    const validUntilMono = unbounded ? Infinity : performance.now() + (localEndMs - Date.now()) + INCLUSION_GRACE_MS;
    // Checked again here, after the caller's awaits and with none before the send: another call may have recorded a
    // transaction for this payment meanwhile (a cancel that found a stored transaction on chain, or a resubmission).
    // Then this one is never sent. A resubmission of the transaction this instance already holds keeps what is known
    // about it.
    const earlier = this.sentTransactions.get(paymentId);
    if (earlier !== undefined && earlier.txid !== submittedTxid) {
      throw new PiPaymentError("payment_already_has_linked_txid", { data: this.sentData(paymentId, earlier) });
    }
    this.refuseWhileCancelling(paymentId);
    const same = earlier !== undefined;
    this.sentTransactions.set(paymentId, {
      txid: submittedTxid,
      transaction,
      validUntilMs: Math.max(unbounded ? Infinity : validUntilMs, same ? earlier.validUntilMs : -Infinity),
      validUntilMono: Math.max(validUntilMono, same ? earlier.validUntilMono : -Infinity),
      maxTimeMs: submittedMaxTimeMs,
      network,
      confirmed: same ? earlier.confirmed : false,
      others: same ? earlier.others : undefined,
    });
    const held = this.sentData(paymentId, { txid: submittedTxid, maxTimeMs: submittedMaxTimeMs, transaction });
    try {
      const response = await withDeadline(
        piHorizon.submitTransaction(transaction),
        config.PI_BACKEND_HORIZON_SUBMIT_TIMEOUT_MS
      );

      // An included transaction always comes back with the ledger that closed it.
      if (
        response?.successful === true &&
        response.hash === submittedTxid &&
        Number.isInteger(response.ledger) &&
        response.ledger > 0 &&
        // The result must be there and say success for this transaction: an absent one proves nothing.
        typeof (response as { result_xdr?: unknown }).result_xdr === "string" &&
        xdrAgrees(response as { envelope_xdr?: unknown; result_xdr?: unknown }, transaction, true)
      ) {
        // Horizon confirmed the inclusion: the payment is paid, and a later lookup that can't find it (a lagging
        // replica) must never lead to cancelling it.
        // Also when the guard was lifted meanwhile (by a completion): it is recorded again, since it paid; a
        // completePayment answering already_completed lifts it once the platform shows the payment completed with it.
        const entry = this.sentTransactions.get(paymentId);
        if (entry?.txid === submittedTxid) entry.confirmed = true;
        else {
          this.recordLanded(paymentId, {
            txid: submittedTxid,
            transaction,
            validUntilMs: unbounded ? Infinity : validUntilMs,
            validUntilMono,
            maxTimeMs: submittedMaxTimeMs,
            network,
            confirmed: true,
          });
        }
        return submittedTxid;
      }

      // Pi Mainnet's Horizon answers a rejected submission with HTTP 200 and the error document as the body (its
      // `status` field says 400), so the SDK resolves with it instead of rejecting. Such an answer goes through the
      // same checks as a 400 below: only result codes with this transaction's envelope and result XDR, agreeing with
      // them, make it definite. The HTTP status proves nothing either way.
      if (isSubmitTransactionErrorResponse(response) && response.status === 400) {
        throw Object.assign(new Error("Horizon rejected the transaction in a 200 answer"), {
          response: { status: 400, data: response },
        });
      }

      // Any other answer to a fulfilled request is an unknown outcome: only a rejected request (below) is definite.
    } catch (err) {
      if (err instanceof PiPaymentError) {
        throw err;
      }
      // The Stellar SDK rejects when Horizon answers with an error status. A rejection that carries result codes
      // is definite: the transaction made no payment (Horizon refused it, or it was included in a ledger and failed,
      // which charges the fee and uses the sequence number but moves nothing), so report the code instead of an
      // unknown outcome.
      // The rejection must also be about this transaction: its envelope and result must be present and agree.
      const resultCode = rejectionResultCode(err);
      const extras = (err as { response?: { data?: { extras?: { envelope_xdr?: unknown; result_xdr?: unknown } } } })
        ?.response?.data?.extras;
      if (resultCode) {
        const txCode = (err as { response?: { data?: { extras?: { result_codes?: { transaction?: unknown } } } } })
          ?.response?.data?.extras?.result_codes?.transaction;
        const operations = (
          err as { response?: { data?: { extras?: { result_codes?: { operations?: unknown } } } } }
        )?.response?.data?.extras?.result_codes?.operations;
        const firstOperationCode = Array.isArray(operations)
          ? operations.find((code: unknown) => typeof code === "string" && code !== "")
          : undefined;
        // Without the envelope and the result, nothing shows that the rejection is about the transaction that was
        // sent, nor that its result codes are the ones Horizon decoded: the outcome stays unknown and the guard stays.
        if (
          typeof txCode !== "string" ||
          typeof extras?.envelope_xdr !== "string" ||
          typeof extras?.result_xdr !== "string" ||
          !xdrAgrees(extras, transaction, false, txCode, firstOperationCode)
        ) {
          throw new PiPaymentError("unknown_error", { messageOverride: MAY_HAVE_LANDED_MESSAGE, data: held });
        }
        // A resubmission's rejection says only that this copy wasn't included: an earlier copy of the same envelope
        // may have landed (tx_bad_seq is what a landed one gets before Horizon has it). The guard stays.
        if (resubmit) throw new PiPaymentError(resultCode as PiPaymentErrorCode, { data: held });
        // Rejected: the transaction made no payment (refused, or included and failed), so the payment may be
        // submitted again with a new transaction (its own guard is lifted, not another one's).
        const own = this.sentTransactions.get(paymentId);
        if (own?.txid === submittedTxid && !own.confirmed) this.liftGuard(paymentId, own);
        throw new PiPaymentError(resultCode as PiPaymentErrorCode, { data: { paymentId, txid: submittedTxid } });
      }
    }

    // Horizon may already have accepted the transaction. Its signed hash lets the caller look it up, its maxTime
    // says when it can no longer be included, and its envelope can be resubmitted.
    throw new PiPaymentError("unknown_error", { messageOverride: MAY_HAVE_LANDED_MESSAGE, data: held });
  };

  public completePayment = async (paymentId: string, txid: string): Promise<PaymentDTO> => {
    // The hash the caller supplied goes on errors where the completion may have gone through.
    // Any unknown outcome after the request was sent says that the completion may have been applied.
    const known = { messageOverride: COMPLETE_UNDECIDED_MESSAGE, data: typeof txid === "string" ? { paymentId, txid } : undefined };
    try {
      const response = await own(this).api.post<PaymentDTO>(`${paymentPath(paymentId)}/complete`, { txid });
      // An answer that can't be trusted names the field that is wrong (never its value).
      const untrusted = (problem: string) =>
        new PiPaymentError("unknown_error", { ...known, messageOverride: answerProblem(problem, COMPLETE_UNDECIDED_MESSAGE) });
      if (!isPaymentAnswer(response.data, paymentId)) {
        throw untrusted(paymentAnswerProblem(response.data, paymentId) ?? "identifier");
      }
      const read = readPaymentState(response.data);
      if ("problem" in read) throw untrusted(read.problem);
      const state = read;
      // A payment can't be completed without a transaction.
      if (state.completed && state.txid === null) throw untrusted("transaction (null for a completed payment)");
      // The answer must be about the transaction that was asked to be completed.
      if (state.txid !== null && state.txid.toLowerCase() !== String(txid).toLowerCase()) {
        throw untrusted("transaction.txid (not the txid asked to complete)");
      }
      // The guard is lifted when the platform confirms the payment completed and verified: with the guarded
      // transaction, or an unconfirmed one (a completed payment is refused anyway). A transaction Horizon confirmed
      // that isn't the one the payment was completed with paid as well: it is kept, as a record of that.
      if (state.completed && state.verified && state.txVerified === true) {
        const held = this.sentTransactions.get(paymentId);
        if (held !== undefined && (!held.confirmed || held.txid.toLowerCase() === state.txid?.toLowerCase())) {
          this.liftGuard(paymentId, held);
        }
      }
      if (state.completed) this.cancelDecided(paymentId, true); // a completed payment can't be cancelled
      return response.data;
    } catch (err) {
      if (err instanceof PiPaymentError) throw err;
      if (isAxiosError<PiPaymentApiCompleteError>(err) && typeof err.response?.data?.error === "string") {
        // The platform's decision that the payment is already completed: an unconfirmed guard is lifted (a completed
        // payment is refused anyway); a confirmed one only when the payment was completed with it (named in the
        // answer, or read from the platform), else it paid as well and is kept, as a record of that.
        const status = err.response.status ?? 0;
        if (
          err.response.data.error === "already_completed" &&
          status >= 400 &&
          status < 500 &&
          !FORWARDED_TIMEOUT_STATUSES.has(status) &&
          typeof txid === "string"
        ) {
          const held = this.sentTransactions.get(paymentId);
          if (held !== undefined) {
            // The answer's own payment isn't trusted to say verified: a confirmed guard needs the platform's read.
            let settledWith: string | undefined;
            if (held.confirmed) {
              try {
                const now = await withDeadline(this.getPayment(paymentId), config.PI_BACKEND_HORIZON_TIMEOUT_MS);
                const state = readPaymentState(now);
                if (!("problem" in state) && state.completed && state.verified && state.txVerified === true) {
                  settledWith = state.txid ?? undefined;
                }
              } catch {
                // Can't be read: the guard stays.
              }
            }
            if (
              this.sentTransactions.get(paymentId) === held &&
              (!held.confirmed || settledWith?.toLowerCase() === held.txid.toLowerCase())
            ) {
              this.liftGuard(paymentId, held);
            }
          }
        }
        throw new PiPaymentError(err.response.data.error, {
          messageOverride: platformMessage(err.response.data, err.response.status, COMPLETE_UNDECIDED_MESSAGE),
          data: {
            ...known?.data,
            httpStatus: err.response.status,
            ...(err.response.data.error === "verification_failed"
              ? { verificationError: err.response.data.verification_error }
              : undefined),
          },
        });
      }
      throw new PiPaymentError("unknown_error", known);
    }
  };

  public getPayment = async (paymentId: string): Promise<PaymentDTO> => {
    try {
      const response = await own(this).api.get<PaymentDTO>(paymentPath(paymentId));
      if (!isPaymentAnswer(response.data, paymentId)) {
        throw new PiPaymentError("unknown_error", {
          messageOverride: answerProblem(paymentAnswerProblem(response.data, paymentId) ?? "identifier"),
        });
      }
      return response.data;
    } catch (err) {
      if (err instanceof PiPaymentError) throw err;
      if (
        isAxiosError<{ error: "payment_not_found"; error_message: string }>(err) &&
        typeof err.response?.data?.error === "string"
      ) {
        throw new PiPaymentError(err.response.data.error, {
          messageOverride: platformMessage(err.response.data, err.response.status),
          data: { httpStatus: err.response.status },
        });
      }
      throw new PiPaymentError("unknown_error");
    }
  };

  // The platform decided about a payment's cancel. A terminal state (cancelled or completed) also stops cancels that
  // are still in flight from being marked unsettled: whatever they did, the payment is closed.
  // A decision that isn't terminal (a refusal, a valid answer for an open payment) settles only a cancel that was left
  // undecided before that decision's own request was sent: an overlapping one may still be applied.
  private cancelDecided = (paymentId: string, terminal: boolean, askedAt?: number): void => {
    const markedAt = this.cancelsUnsettled.get(paymentId)?.tick;
    if (markedAt !== undefined && (terminal || (askedAt !== undefined && askedAt > markedAt))) {
      this.cancelsUnsettled.delete(paymentId);
    }
    if (terminal && this.cancelsInFlight.has(paymentId)) {
      this.cancelDecisions.set(paymentId, (this.cancelDecisions.get(paymentId) ?? 0) + 1);
    }
  };

  // A transaction the caller stored from an earlier payment error, read for cancelPayment: the txid and maxTime, or
  // the signed envelope (checked as resubmitPayment checks it). Undefined when the platform links a transaction to the
  // payment: the platform then decides about the cancel, as without a stored transaction.
  private storedTransactionCheck = async (paymentId: string, stored: unknown): Promise<SentCheck | undefined> => {
    const invalid = () => new PiPaymentError("invalid_sent_transaction", { data: { paymentId } });
    if (typeof stored !== "object" || stored === null || Array.isArray(stored)) throw invalid();
    const { txid, maxTime, envelopeXdr } = stored as { txid?: unknown; maxTime?: unknown; envelopeXdr?: unknown };
    const txidOk = (value: unknown): value is string => typeof value === "string" && /^[0-9a-fA-F]{64}$/.test(value);
    const maxTimeOk = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value > 0;
    if (envelopeXdr === undefined) {
      if (!txidOk(txid) || !maxTimeOk(maxTime)) throw invalid();
    } else if ((txid !== undefined && !txidOk(txid)) || (maxTime !== undefined && !maxTimeOk(maxTime))) {
      throw invalid();
    }
    const payment = await this.getPayment(paymentId);
    const linkedTxid = payment.transaction?.txid;
    if (typeof linkedTxid === "string" && linkedTxid !== "") {
      // Only a trusted answer's link lets the cancel go on unchecked (the platform refuses to cancel a linked payment).
      const untrusted = paymentAnswerProblem(payment, paymentId);
      if (untrusted === undefined) return undefined;
      throw new PiPaymentError("unknown_error", { messageOverride: answerProblem(untrusted), data: { paymentId, linkedTxid } });
    }
    // The network says where to look the transaction up: an answer that doesn't say which can't be acted on.
    const problem =
      paymentAnswerProblem(payment, paymentId) ??
      (payment.network !== "Pi Network" && payment.network !== "Pi Testnet" ? "network" : undefined);
    if (problem !== undefined) {
      throw new PiPaymentError("unknown_error", { messageOverride: answerProblem(problem), data: { paymentId } });
    }
    const network = payment.network;
    if (envelopeXdr === undefined) {
      const hash = (txid as string).toLowerCase();
      return {
        txid: hash,
        maxTimeMs: (maxTime as number) * 1000,
        network,
        expected: { hash: () => Buffer.from(hash, "hex"), networkPassphrase: network },
        payment,
        data: { paymentId, txid: hash, maxTime: maxTime as number },
      };
    }
    const transaction = this.signedEnvelopeFor(payment, envelopeXdr);
    const hash = transaction.hash().toString("hex");
    const envelopeMaxTimeMs = Number(transaction.timeBounds?.maxTime) * 1000;
    const maxTimeMs = Number.isFinite(envelopeMaxTimeMs) && envelopeMaxTimeMs > 0 ? envelopeMaxTimeMs : Infinity; // 0: no limit
    // A txid or maxTime given with the envelope must be the envelope's.
    if ((txid !== undefined && (txid as string).toLowerCase() !== hash) || (maxTime !== undefined && (maxTime as number) * 1000 !== maxTimeMs)) {
      throw invalid();
    }
    return {
      txid: hash,
      maxTimeMs,
      network,
      expected: transaction,
      transaction,
      data: this.sentData(paymentId, { txid: hash, maxTimeMs, transaction }) ?? { paymentId, txid: hash },
    };
  };

  // Whether a Horizon transaction record is this wallet's transaction for the payment: its source (the inner
  // transaction's, for a fee-bump) is the app wallet and its memo the payment id, and, when the record carries the
  // envelope, it is the payment signed by this wallet (one native payment of the amount to the recipient).
  private isPaymentsRecord = (
    payment: PaymentDTO,
    network: NetworkPassphrase,
    record: { source_account?: unknown; memo_type?: unknown; memo?: unknown; envelope_xdr?: unknown }
  ): boolean => {
    try {
      if (record.source_account !== own(this).keypair.publicKey()) return false;
      if (record.memo_type !== "text" || record.memo !== payment.identifier) return false;
      if (record.envelope_xdr !== undefined) {
        if (typeof record.envelope_xdr !== "string") return false;
        const envelope = StellarSdk.TransactionBuilder.fromXDR(record.envelope_xdr, network);
        const inner = "innerTransaction" in envelope ? envelope.innerTransaction : envelope;
        this.signedEnvelopeFor(payment, inner.toXDR());
      }
      return true;
    } catch {
      return false;
    }
  };

  // Asks Horizon about a sent transaction whose validity window has ended. Returns when it is not on chain (a failed
  // record, or not found once Horizon's latest ledger closed after its window and a second lookup still finds
  // nothing); throws payment_tx_present when it is, or may still be, and unknown_error for any answer that can't be
  // trusted.
  private checkSentOnHorizon = async (check: SentCheck): Promise<void> => {
    const horizon = this.getHorizonClient(check.network);
    const unknown = () => new PiPaymentError("unknown_error", { data: check.data });
    const present = () => new PiPaymentError("payment_tx_present", { messageOverride: TX_PRESENT_MESSAGE, data: check.data });
    // What Horizon says about the sent transaction: its record (successful or failed), or not found. Any other
    // answer, or a record that isn't this transaction's or contradicts itself, is unknown.
    const lookUp = async (): Promise<"successful" | "failed" | "not_found"> => {
      let found: unknown;
      try {
        found = await withDeadline(
          horizon.transactions().transaction(check.txid).call(),
          config.PI_BACKEND_HORIZON_TIMEOUT_MS
        );
      } catch (err) {
        // Horizon's own 404 (a problem document), not a gateway's or a proxy's.
        const body = (err as { response?: { status?: unknown; title?: unknown } } | null)?.response;
        if (err instanceof StellarSdk.NotFoundError && body?.status === 404 && typeof body.title === "string") {
          return "not_found";
        }
        throw unknown();
      }
      try {
        const record = found as {
          hash?: unknown;
          inner_transaction?: { hash?: unknown };
          fee_bump_transaction?: unknown;
          successful?: unknown;
          envelope_xdr?: unknown;
          result_xdr?: unknown;
          source_account?: unknown;
          memo_type?: unknown;
          memo?: unknown;
        };
        // A fee-bump around the sent transaction is found under the sent (inner) hash, and records its own.
        const hash =
          record.hash === check.txid
            ? record.hash
            : record.fee_bump_transaction !== undefined
              ? record.inner_transaction?.hash
              : undefined;
        if (hash !== check.txid || typeof record.successful !== "boolean") throw new Error("not this record");
        // The record's XDR must be the sent transaction's, and agree with its own flag.
        if (!xdrAgrees(record, check.expected, record.successful)) throw new Error("XDR disagrees");
        // A record that says "failed" authorizes a cancel, so it must be a complete one.
        if (!record.successful && (typeof record.result_xdr !== "string" || typeof record.envelope_xdr !== "string")) {
          throw new Error("incomplete record");
        }
        // Only a txid was stored: the failed transaction must still be this wallet's for this payment.
        if (!record.successful && check.payment !== undefined) {
          const envelope = StellarSdk.TransactionBuilder.fromXDR(record.envelope_xdr as string, check.network);
          const inner = "innerTransaction" in envelope ? envelope.innerTransaction : envelope;
          this.signedEnvelopeFor(check.payment, inner.toXDR());
        }
        // Only a txid was stored and it is on chain: it guards this payment only if it is this wallet's transaction
        // for this payment, checked as the envelope form is (else a wrong txid would block the payment). A record
        // without its source or memo can't be judged either way, so the outcome is unknown, not "another payment's".
        if (
          record.successful &&
          check.payment !== undefined &&
          (typeof record.source_account !== "string" ||
            typeof record.memo_type !== "string" ||
            (record.memo_type !== "none" && typeof record.memo !== "string"))
        ) {
          throw new Error("incomplete record");
        }
        const foreign = record.successful && check.payment !== undefined && !this.isPaymentsRecord(check.payment, check.network, record);
        if (!foreign) return record.successful ? "successful" : "failed";
      } catch {
        throw unknown();
      }
      // Not this payment's transaction: no guard is recorded, and nothing is cancelled.
      throw new PiPaymentError("invalid_sent_transaction", {
        messageOverride: `The stored transaction isn't this payment's: Horizon has ${check.txid} as another wallet's transaction or for another payment. Pass the txid and maxTime (or envelopeXdr) the payment's own error carried.`,
        data: check.data,
      });
    };
    let outcome = await lookUp();
    if (outcome === "not_found") {
      // Not found is only conclusive once Horizon has ingested ledgers closed after the transaction's window
      // (a replica that lags behind may not have the ledger yet), and the transaction is still not there after.
      let closedAtMs: number;
      let latestSequence: unknown;
      try {
        const latest = await withDeadline(
          horizon.ledgers().order("desc").limit(1).call(),
          config.PI_BACKEND_HORIZON_TIMEOUT_MS
        );
        const record = latest.records[0] as { closed_at?: unknown; sequence?: unknown } | undefined;
        closedAtMs = Date.parse(String(record?.closed_at));
        latestSequence = record?.sequence;
      } catch {
        throw unknown();
      }
      if (!Number.isFinite(closedAtMs) || closedAtMs < check.maxTimeMs) throw present();
      // ...and only if Horizon still keeps history back to the first ledger the transaction could have landed in:
      // a Horizon that has pruned it answers "not found" for a transaction that landed.
      const prunedHistory = (detail: string) =>
        markPruned(new PiPaymentError("unknown_error", {
          messageOverride: `Horizon no longer keeps history for this transaction's validity window (${detail}), so not finding it proves nothing. Look the txid up on a Horizon with full history (or another source) before cancelling.`,
          data: check.data,
        }));
      // When the range can't be read, nothing shows it reaches the window: no cancel either, but this is worth retrying.
      const historyUnchecked = (detail: string) =>
        new PiPaymentError("unknown_error", {
          messageOverride: `Horizon's history range couldn't be checked (${detail}), so not finding the transaction proves nothing yet. Nothing was cancelled: call cancelPayment again later.`,
          data: check.data,
        });
      let elder: unknown;
      try {
        const root = await withDeadline(horizon.root(), config.PI_BACKEND_HORIZON_TIMEOUT_MS);
        elder = (root as { history_elder_ledger?: unknown } | undefined)?.history_elder_ledger;
      } catch {
        throw historyUnchecked("Horizon's root didn't answer");
      }
      if (!Number.isSafeInteger(elder) || (elder as number) < 1) {
        throw historyUnchecked("Horizon's root has no valid history_elder_ledger");
      }
      if (!Number.isSafeInteger(latestSequence) || (latestSequence as number) < 1) {
        throw historyUnchecked("the latest ledger has no valid sequence");
      }
      // The transaction was signed no earlier than its window's length before maxTime (the SDK signs with a 180 s
      // window, from Horizon's time). Counting one ledger per second back from the latest one (faster than ledgers
      // close) gives a ledger no later than the first it could have landed in; Horizon must keep that one. A Horizon
      // whose oldest ledger is 2 or less keeps history back to genesis (ledger 1 holds no transactions), so it has
      // every ledger the transaction could be in, however long ago its window was.
      const earliestMs = check.maxTimeMs - config.PI_BACKEND_HORIZON_DEFAULT_TIMEBOUNDS * 1000 - HISTORY_MARGIN_MS;
      const earliestLedger = (latestSequence as number) - Math.ceil(Math.max(0, closedAtMs - earliestMs) / 1000);
      if ((elder as number) > FULL_HISTORY_ELDER_LEDGER && (elder as number) > earliestLedger) {
        throw prunedHistory(`its oldest ledger is ${elder as number}`);
      }
      outcome = await lookUp();
    }
    if (outcome === "successful") {
      check.onChain?.();
      throw present();
    }
    if (outcome === "failed") check.onFailed?.();
  };

  // Cancels the payment on the platform. A transaction sent for it that may land, or that landed, must not be
  // cancelled under: one this instance remembers is checked, and so is one the caller stored from an earlier error
  // (`sentTransaction`: the error's txid and maxTime, or its envelopeXdr), e.g. after a restart.
  public cancelPayment = async (paymentId: string, sentTransaction?: SentTransaction): Promise<PaymentDTO> => {
    // The hash held when the call started: another call may clear the guard meanwhile, and it is what the caller
    // needs to settle an unknown outcome.
    this.pruneExpired();
    const heldEntry = this.sentTransactions.get(paymentId);
    const heldTxid = heldEntry?.txid;
    const heldData = this.sentData(paymentId, heldEntry);
    let asked = false; // the cancel request was sent to the platform
    let decisionsAtAsk = 0;
    let askedAt = 0;
    let checking = false;
    try {
      const path = paymentPath(paymentId);
      // While this call runs, the payment's memory isn't pruned.
      this.cancelsChecking.set(paymentId, (this.cancelsChecking.get(paymentId) ?? 0) + 1);
      checking = true;
      // A transaction that may still be included must not be cancelled under: while a call is sending it, or its
      // validity window hasn't ended, the platform would be told "cancelled" for a payment that may be paid.
      const sent = this.sentTransactions.get(paymentId);
      if (
        this.submissionsInFlight.has(paymentId) ||
        (sent !== undefined &&
          (sent.confirmed || Date.now() < sent.validUntilMs || performance.now() < sent.validUntilMono))
      ) {
        const unsettledBelow = sent?.others?.[0];
        throw new PiPaymentError("payment_tx_present", {
          messageOverride:
            unsettledBelow === undefined
              ? TX_PRESENT_MESSAGE
              : `${TX_PRESENT_MESSAGE} This instance also holds another transaction for the payment whose outcome isn't settled (${unsettledBelow.txid}).`,
          data: this.sentData(paymentId, sent) ?? { paymentId },
        });
      }
      // Another transaction held below this one (an envelope Horizon couldn't settle yet, or one replaced) may have
      // landed and isn't checked here: refused, naming it, until resubmitPayment settles it (or 24 h pass).
      const below = sent?.others?.[0];
      if (below !== undefined) {
        throw new PiPaymentError("payment_tx_present", {
          messageOverride:
            "This instance also holds another transaction for the payment (the txid on this error) whose outcome isn't settled: it may have paid. Call resubmitPayment with its envelope (envelopeXdr): only Horizon showing it failed, or landed, settles it; if Horizon doesn't find it, it stays held (a lagging replica can miss a landed transaction) until 24 h pass.",
          data: this.sentData(paymentId, below) ?? { paymentId },
        });
      }
      // A transaction the caller stored, which this instance may not know (a restart, another process, pruning).
      const stored = sentTransaction === undefined ? undefined : await this.storedTransactionCheck(paymentId, sentTransaction);
      // It may still be included until its maxTime (by this clock, plus the grace for a ledger closing late).
      if (stored !== undefined && !(Date.now() >= stored.maxTimeMs + INCLUSION_GRACE_MS)) {
        throw new PiPaymentError("payment_tx_present", { messageOverride: TX_PRESENT_MESSAGE, data: stored.data });
      }
      // The windows have ended, but a transaction may have been included: ask Horizon before cancelling. A
      // transaction that is on chain and successful means the payment was made, so it is completed, not cancelled.
      if (sent !== undefined) {
        await this.checkSentOnHorizon({
          txid: sent.txid,
          maxTimeMs: sent.maxTimeMs,
          network: sent.network,
          expected: sent.transaction ?? { hash: () => Buffer.from(sent.txid, "hex"), networkPassphrase: sent.network },
          data: this.sentData(paymentId, sent) ?? { paymentId, txid: sent.txid },
          // A later lookup that can't find it (a lagging replica) must not allow a cancel. Recorded again if another
          // call lifted its guard meanwhile (or replaced it with an unconfirmed one): it landed.
          onChain: () => {
            sent.confirmed = true;
            if (this.sentTransactions.get(paymentId) !== sent) this.recordLanded(paymentId, sent);
          },
        });
      }
      if (stored !== undefined && stored.txid !== sent?.txid) {
        const { transaction } = stored;
        await this.checkSentOnHorizon({
          ...stored,
          // This instance now guards the payment as if it had sent the transaction and Horizon had confirmed it, by
          // envelope or by txid alone: submitPayment is refused until completePayment confirms it. It replaces an
          // entry for another transaction, which was just found not to have paid (else this call stopped there).
          onChain: () => {
            const endMs = stored.maxTimeMs + INCLUSION_GRACE_MS;
            this.recordLanded(paymentId, {
              txid: stored.txid,
              transaction,
              validUntilMs: endMs,
              validUntilMono: performance.now() + Math.max(0, endMs - Date.now()),
              maxTimeMs: stored.maxTimeMs,
              network: stored.network,
              confirmed: true,
            });
          },
        });
      }
      // A concurrent cancel may have found the transaction on chain meanwhile, or a submission for the payment may
      // have started, or sent a transaction, while this call was checking.
      const latest = this.sentTransactions.get(paymentId);
      if (sent?.confirmed || this.submissionsInFlight.has(paymentId) || (latest !== undefined && (latest !== sent || latest.confirmed))) {
        throw new PiPaymentError("payment_tx_present", { messageOverride: TX_PRESENT_MESSAGE, data: this.sentData(paymentId, latest ?? sent) ?? { paymentId } });
      }
      // While the platform is asked, a submitPayment for this payment is refused.
      this.cancelsInFlight.set(paymentId, (this.cancelsInFlight.get(paymentId) ?? 0) + 1);
      try {
        asked = true;
        decisionsAtAsk = this.cancelDecisions.get(paymentId) ?? 0;
        askedAt = ++this.cancelClock;
        const response = await own(this).api.post<PaymentDTO>(`${path}/cancel`);
        // An answer that can't be trusted: the hash this instance holds goes along, to settle the payment.
        const sentHeld = { messageOverride: CANCEL_UNDECIDED_MESSAGE, data: this.sentData(paymentId, sent) };
        const untrusted = (problem: string) =>
          new PiPaymentError("unknown_error", { ...sentHeld, messageOverride: answerProblem(problem, CANCEL_UNDECIDED_MESSAGE) });
        if (!isPaymentAnswer(response.data, paymentId)) {
          throw untrusted(paymentAnswerProblem(response.data, paymentId) ?? "identifier");
        }
        // Checked as fully as any payment answer (a missing transaction field included) before it decides a lift.
        const answerIssue = paymentAnswerProblem(response.data, paymentId);
        if (answerIssue !== undefined) throw untrusted(answerIssue);
        const read = readPaymentState(response.data);
        if ("problem" in read) throw untrusted(read.problem);
        const state = read;
        this.cancelDecided(paymentId, state.cancelled || state.completed, askedAt);
        // The guard is lifted only when the platform confirms the payment is cancelled, and only an unconfirmed one:
        // another call may have found its transaction on chain meanwhile.
        const current = this.sentTransactions.get(paymentId);
        if (state.cancelled && current?.confirmed === false) this.liftGuard(paymentId, current);
        return response.data;
      } finally {
        const left = (this.cancelsInFlight.get(paymentId) ?? 1) - 1;
        if (left > 0) this.cancelsInFlight.set(paymentId, left);
        else this.cancelsInFlight.delete(paymentId);
      }
    } catch (err) {
      // A 4xx answer with one of the platform's cancel refusals is a decision (the cancel was refused); a 5xx may
      // have been applied, and any other 4xx (401, 429, a proxy's 403) isn't the platform's answer about the cancel.
      const decided =
        isAxiosError<PiPaymentApiCancelError>(err) &&
        typeof err.response?.data?.error === "string" &&
        CANCEL_DECISION_CODES.has(err.response.data.error) &&
        (err.response.status ?? 0) >= 400 &&
        (err.response.status ?? 0) < 500 &&
        !FORWARDED_TIMEOUT_STATUSES.has(err.response.status ?? 0);
      if (decided) {
        const code = (err.response?.data as { error?: string }).error;
        this.cancelDecided(paymentId, code === "already_completed" || code === "cancelled_payment", askedAt);
        // Already cancelled, the platform's decision: as a cancel it confirms, it lifts an unconfirmed guard, once
        // the payment is shown cancelled by an answer that passes the checks (the one embedded, else a read).
        if (code === "cancelled_payment" && this.sentTransactions.get(paymentId)?.confirmed === false) {
          const shownCancelled = (data: unknown) => {
            if (paymentAnswerProblem(data, paymentId) !== undefined) return false;
            const state = readPaymentState(data as PaymentDTO);
            return !("problem" in state) && state.cancelled;
          };
          let cancelledNow = shownCancelled((err.response?.data as { payment?: unknown }).payment);
          if (!cancelledNow) {
            try {
              cancelledNow = shownCancelled(await withDeadline(this.getPayment(paymentId), config.PI_BACKEND_HORIZON_TIMEOUT_MS));
            } catch {
              // Unreadable: nothing decided, the guard stays.
            }
          }
          const current = this.sentTransactions.get(paymentId);
          if (cancelledNow && current?.confirmed === false) this.liftGuard(paymentId, current);
        }
      }
      // Not marked if another cancel for the payment got a decision since this one was sent.
      let marked = false;
      if (!decided && asked && (this.cancelDecisions.get(paymentId) ?? 0) === decisionsAtAsk && !(err instanceof PiPaymentError && err.code !== "unknown_error")) {
        this.cancelsUnsettled.set(paymentId, { tick: ++this.cancelClock, atMono: performance.now() });
        marked = true;
      }
      if (err instanceof PiPaymentError) throw err;
      if (isAxiosError<PiPaymentApiCancelError>(err) && typeof err.response?.data?.error === "string") {
        throw new PiPaymentError(err.response.data.error, {
          messageOverride: decided
            ? platformMessage(err.response.data, err.response.status)
            : platformMessage(
                err.response.data,
                undefined,
                asked
                  ? (err.response.status ?? 0) >= 400 &&
                    (err.response.status ?? 0) < 500 &&
                    !FORWARDED_TIMEOUT_STATUSES.has(err.response.status ?? 0)
                    ? `The platform answered ${err.response.data.error.slice(0, 100)} (HTTP ${err.response.status}), which isn't its decision on the cancel: this request most likely didn't cancel the payment.${
                        marked
                          ? " This instance can't be sure, so it refuses to pay the payment until a cancelPayment gets the platform's decision (or 24 h pass)."
                          : " Check the payment with getPayment."
                      }`
                    : CANCEL_UNDECIDED_MESSAGE
                  : undefined
              ),
          // The hash this instance holds for the payment goes along, to settle it.
          data: {
            paymentId,
            httpStatus: err.response.status,
            // The hash held when the call started (with its maxTime), else the one the platform names on the payment.
            ...heldData,
            // (Named by the platform only in its decision: another answer's txid is reported as linkedTxid.)
            // (A decision's embedded payment must also pass the answer checks to name the payment's txid.)
            txid: heldTxid ?? (decided && paymentAnswerProblem((err.response.data as { payment?: unknown }).payment, paymentId) === undefined ? namedTxid(err.response.data, paymentId) : undefined),
            ...(heldTxid === undefined &&
            !(decided && paymentAnswerProblem((err.response.data as { payment?: unknown }).payment, paymentId) === undefined) &&
            namedTxid(err.response.data, paymentId) !== undefined
              ? { linkedTxid: namedTxid(err.response.data, paymentId) }
              : {}),
            ...(err.response.data.error === "forbidden" ||
            err.response.data.error === "already_completed" ||
            err.response.data.error === "cancelled_payment"
              ? // Only the payment asked about: another payment's data (and hash) is no use here.
                decided && isPaymentAnswer(err.response.data.payment, paymentId) && paymentAnswerProblem(err.response.data.payment, paymentId) === undefined
                ? { payment: err.response.data.payment }
                : undefined
              : undefined),
          },
        });
      }
      // The hash this instance holds for the payment is what the caller needs to settle an unknown outcome. Once the
      // request was sent, the message says that the cancel may have been applied.
      throw new PiPaymentError("unknown_error", { messageOverride: asked ? CANCEL_UNDECIDED_MESSAGE : undefined, data: heldData });
    } finally {
      if (checking) {
        const left = (this.cancelsChecking.get(paymentId) ?? 1) - 1;
        if (left > 0) this.cancelsChecking.set(paymentId, left);
        else this.cancelsChecking.delete(paymentId);
      }
      // Nothing is in flight any more: the counter that ordered overlapping cancels isn't needed.
      if (!this.cancelsInFlight.has(paymentId)) this.cancelDecisions.delete(paymentId);
    }
  };

  public getIncompleteServerPayments = async (): Promise<Array<PaymentDTO>> => {
    try {
      const response = await own(this).api.get<{ incomplete_server_payments: Array<PaymentDTO> }>(
        "/payments/incomplete_server_payments"
      );
      const payments = response.data?.incomplete_server_payments;
      if (!Array.isArray(payments)) throw new PiPaymentError("unknown_error");
      return payments;
    } catch (err) {
      if (err instanceof PiPaymentError) throw err;
      if (
        isAxiosError<{ error: string; error_message?: string }>(err) &&
        typeof err.response?.data?.error === "string"
      ) {
        throw new PiPaymentError(err.response.data.error as PiPaymentErrorCode, {
          messageOverride: platformMessage(err.response.data, err.response.status),
          data: { httpStatus: err.response.status },
        });
      }
      throw new PiPaymentError("unknown_error");
    }
  };

  private validateApiKey = (apiKey: unknown) => {
    if (!apiKey) throw new PiPaymentError("missing_api_key");
    if (typeof apiKey !== "string") throw new PiPaymentError("api_key_not_string");
  };

  private validateSeedFormat = (seed: unknown) => {
    if (!seed) throw new PiPaymentError("missing_wallet_private_seed");
    if (typeof seed !== "string") throw new PiPaymentError("wallet_private_seed_not_string");
    if (!seed.startsWith("S")) throw new PiPaymentError("wallet_private_seed_not_starts_with_S");
    if (seed.length !== 56) throw new PiPaymentError("wallet_private_seed_not_56_chars_long");
    if (!StellarSdk.StrKey.isValidEd25519SecretSeed(seed)) throw new PiPaymentError("invalid_wallet_private_seed");
  };

  private validatePaymentData = (paymentData: unknown) => {
    if (typeof paymentData !== "object" || paymentData === null) throw new PiPaymentError("payment_data_not_object");
    if (!("amount" in paymentData)) throw new PiPaymentError("missing_amount");
    if (typeof paymentData.amount !== "number") throw new PiPaymentError("amount_not_number");
    if (!("memo" in paymentData)) throw new PiPaymentError("missing_memo");
    if (typeof paymentData.memo !== "string") throw new PiPaymentError("memo_not_string");
    if (!("metadata" in paymentData)) throw new PiPaymentError("missing_metadata");
    if (typeof paymentData.metadata !== "object" || paymentData.metadata === null)
      throw new PiPaymentError("metadata_not_object");
    if (!("uid" in paymentData)) throw new PiPaymentError("missing_uid");
    if (typeof paymentData.uid !== "string") throw new PiPaymentError("uid_not_string");
  };

  private getHorizonClient = (network: NetworkPassphrase) => {
    // Right before the first Horizon request, so a proxy dispatcher the app sets after `new PiNetwork` counts.
    warnIfProxyIgnored();
    const serverUrl = isMainnet(network)
      ? config.PI_BACKEND_HORIZON_MAINNET_URL
      : config.PI_BACKEND_HORIZON_TESTNET_URL;
    const horizon = new StellarSdk.Horizon.Server(serverUrl);
    // A request that reaches the timeout is aborted, so its connection is closed. (The submission sets its own.)
    horizon.httpClient.defaults.timeout = config.PI_BACKEND_HORIZON_TIMEOUT_MS;
    return horizon;
  };

  private buildA2UTransaction = async (
    piHorizon: StellarSdk.Horizon.Server,
    transactionData: TransactionData,
    network: NetworkPassphrase
  ): Promise<StellarSdk.Transaction> => {
    if (transactionData.fromAddress !== own(this).keypair.publicKey()) {
      throw new PiPaymentError("private_seed_mismatch");
    }

    const timeoutMs = config.PI_BACKEND_HORIZON_TIMEOUT_MS;
    const myAccount = await withDeadline(piHorizon.loadAccount(own(this).keypair.publicKey()), timeoutMs);
    // A negative or non-numeric sequence number is no real account's; signing on it would send a transaction Horizon can't accept.
    if (!/^(0|[1-9]\d*)$/.test(myAccount.sequenceNumber())) throw new PiPaymentError("unknown_error");
    const baseFee = await withDeadline(piHorizon.fetchBaseFee(), timeoutMs);
    // An unusable or absurd fee answer must not become a signed transaction.
    if (!Number.isInteger(baseFee) || baseFee <= 0 || baseFee > config.PI_BACKEND_MAX_BASE_FEE_STROOPS) {
      throw new PiPaymentError("unknown_error");
    }

    const paymentOperation = StellarSdk.Operation.payment({
      destination: transactionData.toAddress,
      asset: StellarSdk.Asset.native(),
      amount: transactionData.amount.toString(),
    });

    const transaction = new StellarSdk.TransactionBuilder(myAccount, {
      fee: baseFee.toString(),
      networkPassphrase: network,
      timebounds: await withDeadline(
        piHorizon.fetchTimebounds(config.PI_BACKEND_HORIZON_DEFAULT_TIMEBOUNDS),
        timeoutMs
      ),
    })
      .addOperation(paymentOperation)
      .addMemo(StellarSdk.Memo.text(transactionData.paymentIdentifier))
      .build();

    transaction.sign(own(this).keypair);
    return transaction;
  };
}

export { PiPaymentError, SmartContract, PiSubscriptionError };
export type {
  IntegerInput,
  ProcessMode,
  ProcessOptions,
  ProcessResult,
  ProcessSubmitResult,
} from "./types/subscription.js";
export type { PiSubscriptionErrorCode, PiSubscriptionFirstAttempt } from "./PiSubscriptionError.js";
export type { SentTransaction } from "./types/index.js";
