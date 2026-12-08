// Must stay the first import: it checks the Node.js version before any dependency loads in the CommonJS build (in
// the ESM build the dependencies load first; see nodeVersion.ts).
import "./nodeVersion.js";
import * as StellarSdk from "@stellar/stellar-sdk";
import { NetworkPassphrase, PaymentArgs, PaymentDTO, TransactionData } from "./types";
import { createPlatformApiClient, isMainnet, isSubmitTransactionErrorResponse } from "./utils";
import { config } from "./config";
import { AxiosInstance, isAxiosError } from "axios";
import { PiPaymentError, PiPaymentErrorCode } from "./PiPaymentError";
import { PiPaymentApiCancelError, PiPaymentApiCompleteError, PiPaymentApiCreateError } from "./types/errors";
import { SmartContract } from "./subscription";
import { PiSubscriptionError } from "./PiSubscriptionError";

// The first operation's result code, else the transaction's, from a Horizon error the SDK threw. Only an HTTP 400
// answer carries a definite rejection (a gateway's 5xx can wrap anything), and nothing here may throw: the caller
// is holding a signed transaction's hash.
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
    return typeof code === "string" && code !== "" ? code : undefined;
  } catch {
    return undefined;
  }
};

// The URL path of a payment. An id that could point at another endpoint ("../../v2/me") is no payment id.
const paymentPath = (paymentId: unknown): string => {
  if (typeof paymentId !== "string" || paymentId === "" || paymentId === "." || paymentId === "..") {
    throw new PiPaymentError("payment_not_found");
  }
  return `/payments/${encodeURIComponent(paymentId)}`;
};

// Whether a request failed before anything was delivered (the connection was refused, or the host didn't resolve),
// so the transaction it carried can't be on its way to the network.
const neverReachedHorizon = (err: unknown): boolean => {
  try {
    const code =
      (err as { cause?: { code?: unknown }; code?: unknown } | null)?.cause?.code ??
      (err as { code?: unknown } | null)?.code;
    return code === "ECONNREFUSED" || code === "ENOTFOUND";
  } catch {
    return false;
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

export default class PiNetwork {
  // ES private fields: unlike TypeScript's `private`, they stay out of util.inspect, JSON.stringify and Object.keys,
  // so logging a PiNetwork can't leak the wallet seed or the API key.
  #api: AxiosInstance;
  #myKeypair: StellarSdk.Keypair;
  private currentPayment: PaymentDTO | null = null;

  constructor(apiKey: string, walletPrivateSeed: string) {
    this.validateSeedFormat(walletPrivateSeed);
    this.validateApiKey(apiKey);

    this.#myKeypair = StellarSdk.Keypair.fromSecret(walletPrivateSeed);
    this.#api = createPlatformApiClient(apiKey);
  }

  public createPayment = async (payment: PaymentArgs): Promise<string> => {
    try {
      this.validatePaymentData(payment);

      const response = await this.#api.post<PaymentDTO>(`/payments`, { payment });
      if (typeof response.data?.identifier !== "string") throw new PiPaymentError("unknown_error");
      this.currentPayment = response.data;

      return response.data.identifier;
    } catch (err) {
      if (err instanceof PiPaymentError) {
        throw err;
      }

      if (isAxiosError<PiPaymentApiCreateError>(err) && typeof err.response?.data?.error === "string") {
        throw new PiPaymentError(err.response?.data.error, {
          messageOverride: err.response.data.error_message,
          data:
            err.response.data.error === "ongoing_payment_found" ? { payment: err.response.data.payment } : undefined,
        });
      }

      throw new PiPaymentError("unknown_error");
    }
  };

  // Payments this instance has signed a transaction for, by payment id, and the calls that are still running.
  // They stop the same payment from being paid twice by a retry or a second concurrent call. They live in memory only:
  // they don't protect across restarts or several server processes.
  private sentTransactions = new Map<string, string>();
  private submissionsInFlight = new Map<string, Promise<string>>();

  public submitPayment = (paymentId: string): Promise<string> => {
    // The id is checked before it keys anything: it must be a plain string (not a String object) a path can carry.
    try {
      paymentPath(paymentId);
    } catch (err) {
      return Promise.reject(err);
    }
    // A concurrent call for the same payment shares the running call's outcome instead of building a second transaction.
    const running = this.submissionsInFlight.get(paymentId);
    if (running) return running;
    const call = this.submitPaymentOnce(paymentId).finally(() => {
      this.submissionsInFlight.delete(paymentId);
    });
    this.submissionsInFlight.set(paymentId, call);
    return call;
  };

  private submitPaymentOnce = async (paymentId: string): Promise<string> => {
    let submittedTxid: string | undefined;
    try {
      const earlierTxid = this.sentTransactions.get(paymentId);
      if (earlierTxid !== undefined) {
        throw new PiPaymentError("payment_already_has_linked_txid", { data: { paymentId, txid: earlierTxid } });
      }
      if (!this.currentPayment || this.currentPayment.identifier !== paymentId) {
        this.currentPayment = await withDeadline(this.getPayment(paymentId), config.PI_BACKEND_HORIZON_TIMEOUT_MS);
        // The platform must have answered for the payment that was asked for: its identifier goes on chain as the memo.
        if (this.currentPayment.identifier !== paymentId) throw new PiPaymentError("unknown_error");
        // The platform reports "no transaction yet" as null. An answer without the field can't be trusted to say so.
        if (this.currentPayment.transaction === undefined) throw new PiPaymentError("unknown_error");
      }
      const linkedTxid = this.currentPayment.transaction?.txid;
      if (linkedTxid) {
        throw new PiPaymentError("payment_already_has_linked_txid", { data: { paymentId, txid: linkedTxid } });
      }
      // Money must not go out for a payment the platform has closed (a payment created by this instance included).
      const { status } = this.currentPayment;
      if (status?.cancelled || status?.user_cancelled) {
        throw new PiPaymentError("cancelled_payment", { data: { paymentId } });
      }
      if (status?.developer_completed) throw new PiPaymentError("already_completed", { data: { paymentId } });

      const {
        amount,
        identifier: paymentIdentifier,
        from_address: fromAddress,
        to_address: toAddress,
      } = this.currentPayment;

      const piHorizon = this.getHorizonClient(this.currentPayment.network);
      const transactionData: TransactionData = {
        amount,
        paymentIdentifier,
        fromAddress,
        toAddress,
      };

      const transaction = await this.buildA2UTransaction(piHorizon, transactionData, this.currentPayment.network);
      submittedTxid = transaction.hash().toString("hex");
      this.sentTransactions.set(paymentId, submittedTxid);
      const response = await withDeadline(
        piHorizon.submitTransaction(transaction),
        config.PI_BACKEND_HORIZON_SUBMIT_TIMEOUT_MS
      );

      // An included transaction always comes back with the ledger that closed it.
      if (
        response?.successful === true &&
        response.hash === submittedTxid &&
        Number.isInteger(response.ledger) &&
        response.ledger > 0
      ) {
        return submittedTxid;
      }

      // Any other answer to a fulfilled request is an unknown outcome: only a rejected request (below) is definite.
    } catch (err) {
      if (err instanceof PiPaymentError) {
        throw err;
      }
      // The Stellar SDK rejects when Horizon answers with an error status. A rejection that carries result codes
      // is definite: the transaction was not included, so report the code instead of an unknown outcome.
      if (submittedTxid !== undefined && neverReachedHorizon(err)) this.sentTransactions.delete(paymentId);
      const resultCode = rejectionResultCode(err);
      if (resultCode && submittedTxid !== undefined) {
        // Rejected: the transaction was not included, so the payment may be submitted again.
        this.sentTransactions.delete(paymentId);
        throw new PiPaymentError(resultCode as PiPaymentErrorCode, { data: { paymentId, txid: submittedTxid } });
      }
    } finally {
      this.currentPayment = null;
    }

    // Horizon may already have accepted the transaction. Its signed hash lets the caller look it up.
    throw new PiPaymentError("unknown_error", {
      data: submittedTxid === undefined ? undefined : { paymentId, txid: submittedTxid },
    });
  };

  public completePayment = async (paymentId: string, txid: string): Promise<PaymentDTO> => {
    try {
      const response = await this.#api.post<PaymentDTO>(`${paymentPath(paymentId)}/complete`, { txid });
      if (typeof response.data !== "object" || response.data === null) throw new PiPaymentError("unknown_error");
      // The guard is lifted only when the platform confirms the payment is completed, with the linked transaction.
      if (response.data.identifier === paymentId && response.data.status?.developer_completed === true) {
        this.sentTransactions.delete(paymentId);
      }
      return response.data;
    } catch (err) {
      if (err instanceof PiPaymentError) throw err;
      if (isAxiosError<PiPaymentApiCompleteError>(err) && typeof err.response?.data?.error === "string") {
        throw new PiPaymentError(err.response.data.error, {
          messageOverride: err.response.data.error_message,
          data:
            err.response.data.error === "verification_failed"
              ? { verificationError: err.response.data.verification_error }
              : undefined,
        });
      }
      throw new PiPaymentError("unknown_error");
    } finally {
      this.currentPayment = null;
    }
  };

  public getPayment = async (paymentId: string): Promise<PaymentDTO> => {
    try {
      const response = await this.#api.get<PaymentDTO>(paymentPath(paymentId));
      if (typeof response.data !== "object" || response.data === null) throw new PiPaymentError("unknown_error");
      return response.data;
    } catch (err) {
      if (err instanceof PiPaymentError) throw err;
      if (
        isAxiosError<{ error: "payment_not_found"; error_message: string }>(err) &&
        typeof err.response?.data?.error === "string"
      ) {
        throw new PiPaymentError(err.response.data.error, {
          messageOverride: err.response.data.error_message,
        });
      }
      throw new PiPaymentError("unknown_error");
    }
  };

  public cancelPayment = async (paymentId: string): Promise<PaymentDTO> => {
    try {
      const response = await this.#api.post<PaymentDTO>(`${paymentPath(paymentId)}/cancel`);
      if (typeof response.data !== "object" || response.data === null) throw new PiPaymentError("unknown_error");
      // The guard is lifted only when the platform confirms the payment is cancelled, and no call is still sending it.
      const cancelled = response.data.status?.cancelled === true || response.data.status?.user_cancelled === true;
      if (response.data.identifier === paymentId && cancelled && !this.submissionsInFlight.has(paymentId)) {
        this.sentTransactions.delete(paymentId);
      }
      return response.data;
    } catch (err) {
      if (err instanceof PiPaymentError) throw err;
      if (isAxiosError<PiPaymentApiCancelError>(err) && typeof err.response?.data?.error === "string") {
        throw new PiPaymentError(err.response.data.error, {
          messageOverride: err.response.data.error_message,
          data:
            err.response.data.error === "forbidden" ||
            err.response.data.error === "already_completed" ||
            err.response.data.error === "cancelled_payment"
              ? { payment: err.response.data.payment }
              : undefined,
        });
      }
      throw new PiPaymentError("unknown_error");
    } finally {
      this.currentPayment = null;
    }
  };

  public getIncompleteServerPayments = async (): Promise<Array<PaymentDTO>> => {
    try {
      const response = await this.#api.get<{ incomplete_server_payments: Array<PaymentDTO> }>(
        "/payments/incomplete_server_payments"
      );
      const payments = response.data?.incomplete_server_payments;
      if (!Array.isArray(payments)) throw new PiPaymentError("unknown_error");
      return payments;
    } catch (err) {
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
    if (transactionData.fromAddress !== this.#myKeypair.publicKey()) {
      throw new PiPaymentError("private_seed_mismatch");
    }

    const timeoutMs = config.PI_BACKEND_HORIZON_TIMEOUT_MS;
    const myAccount = await withDeadline(piHorizon.loadAccount(this.#myKeypair.publicKey()), timeoutMs);
    const baseFee = await withDeadline(piHorizon.fetchBaseFee(), timeoutMs);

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

    transaction.sign(this.#myKeypair);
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
} from "./types/subscription";
export type { PiSubscriptionErrorCode } from "./PiSubscriptionError";
