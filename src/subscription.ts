import * as StellarSdk from "@stellar/stellar-sdk";
import { IntegerInput, ProcessOptions, ProcessResult, ProcessSubmitResult } from "./types/subscription.js";
import { parseContractError, PiSubscriptionError, PiSubscriptionErrorCode } from "./PiSubscriptionError.js";
import {
  FetchedEntry,
  hasDiagnosticEvents,
  hasFootprintError,
  keysToAdd,
  keysToPromote,
  MAX_GUARD_ADDED_FEE,
  NETWORK_COST_KEYS,
  NetworkCosts,
  planWideningWithReason,
  readNetworkCosts,
  Widening,
  WideningPlan,
} from "./footprintGuard.js";
import { warnIfProxyIgnored } from "./proxyWarning.js";

// Inclusion fee in stroops (0.01 Pi), the same as the client SDK's smart-contract calls.
const INCLUSION_FEE = "100000";
// Headroom on the simulated resource fee. process() extends the TTL of every entry it touches, and the rent
// for that can grow between simulation and inclusion; a too-tight fee fails with insufficient_refundable_fee.
// The unused refundable part is returned to the merchant.
const RESOURCE_FEE_MARGIN_PERCENT = BigInt(150);
// A retry after insufficient_refundable_fee reserves 3x the simulated resource fee instead of 1.5x.
const RETRY_RESOURCE_FEE_MARGIN_PERCENT = BigInt(300);
// Defaults for Pi Testnet, the only network the Subscription contract is on. Each can be overridden in options.
const DEFAULT_RPC_URL = "https://rpc.testnet.minepi.com";
const DEFAULT_NETWORK_PASSPHRASE = "Pi Testnet";
const DEFAULT_CONTRACT_ADDRESS = "CCUF75B6W3HRJTJD6O7OXNI72HGJ7DERZ5MUNOMFMSK23ME5GUIKPFYV";
const DEFAULT_TIMEOUT_SECS = 180;
const U32_MAX = 0xffffffff;
const U32_MAX_BIGINT = BigInt(U32_MAX);
const U64_MAX = BigInt("18446744073709551615");
// The account sequence is an int64, and the transaction uses the next one.
const SEQUENCE_MAX = BigInt("9223372036854775806");
const POLL_INTERVAL_MS = 1000;
// A retry shares the first attempt's validity window. It's only tried while
// this much of the window is left: enough for its RPC requests and inclusion. This is checked before the retry starts
// and again right before it is sent (after any wait for the RPC server).
const MIN_RETRY_WINDOW_SECS = 90;
// The first transaction is sent only while this much of its validity window is left: about one ledger close, so a
// send that just misses the next ledger can't end unconfirmed after the window. Windows of 10 s or less (timeoutSecs)
// can't spare it: they are sent until the window has ended.
const FIRST_SEND_MARGIN_SECS = 5;
// How long a retry waits for an RPC server that hasn't reached the failed transaction's ledger yet. Simulating
// before then would simulate the state the first attempt failed on. It bounds the retry's whole reload-and-simulate
// phase: each request's timeout is cut to what is left of it, and no request starts once it has run out.
const RETRY_LEDGER_WAIT_MS = 15_000;
// Contract-call failures that a fresh simulation can fix. The typical case: a subscription falls due between the
// simulation and the ledger that includes the transaction, so the contract charges it and touches entries outside
// the simulated footprint (trapped), needs more resources than simulated, or more rent than the fee covered.
// A failed transaction changes nothing on chain except the fee and the sequence number, so resending is safe.
const RETRYABLE_INVOKE_FAILURES = new Set([
  "invokeHostFunctionTrapped",
  "invokeHostFunctionResourceLimitExceeded",
  "invokeHostFunctionInsufficientRefundableFee",
]);
// Per RPC request, so one request that never answers can't hold process() forever. (rpc.Server accepts a timeout
// option but doesn't apply it, so it's enforced here.)
const REQUEST_TIMEOUT_MS = 30_000;

// Integer arguments may be a number, a bigint or a string of digits (IDs read from a database or a request).
const toBigInt = (value: unknown): bigint | null => {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isSafeInteger(value)) return BigInt(value);
  if (typeof value === "string" && /^\d+$/.test(value)) return BigInt(value);
  return null;
};

const toU64 = (value: unknown, code: PiSubscriptionErrorCode): bigint => {
  const parsed = toBigInt(value);
  if (parsed === null || parsed < BigInt(0) || parsed > U64_MAX) throw new PiSubscriptionError(code);
  return parsed;
};

const toU32 = (value: unknown, code: PiSubscriptionErrorCode): number => {
  const parsed = toBigInt(value);
  if (parsed === null || parsed < BigInt(0) || parsed > U32_MAX_BIGINT) throw new PiSubscriptionError(code);
  return Number(parsed);
};

// An http(s) URL, normalized (e.g. the scheme lowercased, which the Stellar SDK requires), or null.
const toHttpUrl = (value: unknown): URL | null => {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
};

// Splits the credentials off a URL (http://user:pass@host/...). The fetch transport of the Stellar SDK refuses a URL
// that carries them, so they're sent as an HTTP Basic Authorization header instead. Null when they aren't valid
// percent-encoding.
const splitCredentials = (url: URL): { url: URL; headers?: Record<string, string> } | null => {
  if (url.username === "" && url.password === "") return { url };
  let credentials: string;
  try {
    credentials = `${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`;
  } catch {
    return null;
  }
  const bare = new URL(url.href);
  bare.username = "";
  bare.password = "";
  return { url: bare, headers: { Authorization: `Basic ${Buffer.from(credentials, "utf8").toString("base64")}` } };
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// An RPC value as text for a diagnostic detail. It must not throw, so the original error is preserved: even parsed
// JSON can be too deeply nested to stringify (on some engines), and an object can have no usable toString. A huge
// value is cut short so the detail stays readable.
const MAX_VALUE_TEXT = 500;
const valueText = (value: unknown): string => {
  let text: string;
  try {
    text = JSON.stringify(value) ?? String(value);
  } catch {
    return "<unreadable value>";
  }
  return text.length > MAX_VALUE_TEXT ? `${text.slice(0, MAX_VALUE_TEXT)}... (${text.length} characters)` : text;
};

// The Stellar SDK throws a JSON-RPC error as the plain { code, message } object, not as an Error.
const errorText = (err: unknown): string => {
  if ((err instanceof Error || isObject(err)) && typeof err.message === "string") return err.message;
  return valueText(err);
};

// txid is set once the transaction has been sent, so an unreadable result still says which transaction it was.
const toProcessResult = (value: StellarSdk.xdr.ScVal, txid?: string): ProcessResult => {
  const unreadable = (detail: string) => new PiSubscriptionError("unexpected_response", { data: { txid, detail } });
  const fields = ["charged", "failed", "skipped", "total"] as const;
  // Read the raw map: each count must be the one u32 value of its own symbol key. (Converting to a JavaScript object
  // first would hide another encoding, or a duplicate key, behind the last value.)
  if (value.switch().name !== "scvMap") throw unreadable("The contract did not return a ProcessResult.");
  const counts = new Map<string, number>();
  for (const entry of value.map() ?? []) {
    if (entry.key().switch().name !== "scvSymbol") throw unreadable("The contract did not return a ProcessResult.");
    const name = entry.key().sym().toString();
    if (!(fields as readonly string[]).includes(name)) continue;
    if (counts.has(name)) throw unreadable("The contract returned a ProcessResult with a repeated field.");
    if (entry.val().switch().name !== "scvU32") {
      throw unreadable("The contract returned a ProcessResult with counts that are not u32.");
    }
    counts.set(name, entry.val().u32());
  }
  if (!fields.every((name) => counts.has(name))) throw unreadable("The contract did not return a ProcessResult.");
  return {
    charged: counts.get("charged") as number,
    failed: counts.get("failed") as number,
    skipped: counts.get("skipped") as number,
    total: counts.get("total") as number,
  };
};

// A ledger sequence as the RPC server reports it, or undefined when it isn't a positive u32.
const toLedger = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isInteger(value) && value > 0 && value <= U32_MAX ? value : undefined;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Rejects when the request hasn't answered within ms. The request itself can't be aborted, but it's no longer waited for.
const withTimeout = <T>(request: Promise<T>, ms: number, method: string): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${method}: no answer within ${Math.ceil(ms / 1000)} s`)), ms);
    request.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });

// The RPC methods below are called through the Stellar SDK's raw variants (_getLedgerEntries, _simulateTransaction,
// _sendTransaction, _getTransaction) and their answers are checked here, so that a failing RPC server is reported
// as such (not as a missing account or an unknown outcome), and nothing out of range is ever signed.

const loadAccount = async (
  server: StellarSdk.rpc.Server,
  publicKey: string,
  timeoutMs = REQUEST_TIMEOUT_MS
): Promise<StellarSdk.Account> => {
  const key = StellarSdk.xdr.LedgerKey.account(
    new StellarSdk.xdr.LedgerKeyAccount({ accountId: StellarSdk.Keypair.fromPublicKey(publicKey).xdrPublicKey() })
  );
  let raw: unknown;
  try {
    raw = await withTimeout(server._getLedgerEntries(key), timeoutMs, "getLedgerEntries");
  } catch (err) {
    throw new PiSubscriptionError("rpc_error", { data: { detail: `getLedgerEntries: ${errorText(err)}` } });
  }
  if (!isObject(raw) || typeof raw.latestLedger !== "number") {
    throw new PiSubscriptionError("rpc_error", { data: { detail: "getLedgerEntries: no result" } });
  }
  if (toLedger(raw.latestLedger) === undefined) {
    throw new PiSubscriptionError("unexpected_response", {
      data: { detail: `getLedgerEntries: latestLedger is not a ledger number: ${valueText(raw.latestLedger)}` },
    });
  }
  const entries = raw.entries ?? [];
  if (!Array.isArray(entries)) {
    throw new PiSubscriptionError("unexpected_response", {
      data: { detail: "getLedgerEntries: entries is not a list" },
    });
  }
  if (entries.length === 0) throw new PiSubscriptionError("account_not_found");
  let sequence: bigint;
  try {
    // A row that names another key than the one asked for isn't this account's entry.
    const rowKey = (entries[0] as { key?: unknown }).key;
    if (typeof rowKey === "string" && rowKey !== "" && rowKey !== key.toXDR("base64")) {
      throw new Error("the entry is for another key");
    }
    const data = StellarSdk.xdr.LedgerEntryData.fromXDR((entries[0] as { xdr: string }).xdr, "base64");
    const entryAccount = StellarSdk.StrKey.encodeEd25519PublicKey(data.account().accountId().ed25519());
    // The entry must be the merchant's own account: its sequence number is what gets signed.
    if (entryAccount !== publicKey) throw new Error("the entry is for another account");
    sequence = BigInt(data.account().seqNum().toString());
  } catch (err) {
    throw new PiSubscriptionError("unexpected_response", { data: { detail: `Account entry: ${errorText(err)}` } });
  }
  if (sequence < BigInt(0) || sequence > SEQUENCE_MAX) {
    throw new PiSubscriptionError("unexpected_response", {
      data: { detail: `Account sequence out of range: ${sequence}` },
    });
  }
  return new StellarSdk.Account(publicKey, sequence.toString());
};

// Whether an entry's own identity is the one its key names, for the types the guard reads. Other types are only
// compared by type.
const entryMatchesKey = (key: StellarSdk.xdr.LedgerKey, data: StellarSdk.xdr.LedgerEntryData): boolean => {
  const same = (a: { toXDR(): Buffer }, b: { toXDR(): Buffer }) => a.toXDR().equals(b.toXDR());
  switch (key.switch().name) {
    case "account":
      return same(data.account().accountId(), key.account().accountId());
    case "trustline":
      return (
        same(data.trustLine().accountId(), key.trustLine().accountId()) &&
        same(data.trustLine().asset(), key.trustLine().asset())
      );
    case "contractData":
      return (
        same(data.contractData().contract(), key.contractData().contract()) &&
        same(data.contractData().key(), key.contractData().key()) &&
        data.contractData().durability().value === key.contractData().durability().value
      );
    case "contractCode":
      return data.contractCode().hash().equals(key.contractCode().hash());
    case "configSetting":
      return data.configSetting().switch().value === key.configSetting().configSettingId().value;
    default:
      return true;
  }
};

// The most keys one getLedgerEntries request may hold: the limit of the reference Soroban RPC server, which Pi's
// RPC server enforces too. A transaction's footprint can be larger (400 entries on Pi Testnet).
const MAX_LEDGER_KEYS_PER_REQUEST = 200;

// Reads ledger entries for the footprint guard, keyed by their base64 LedgerKey, in as many requests as the keys
// need. A key the server doesn't have is absent. Every returned entry must be one of the requested keys (of that
// request), returned once, readable, and of its key's type.
const fetchLedgerEntries = async (
  server: StellarSdk.rpc.Server,
  keys: StellarSdk.xdr.LedgerKey[],
  // The end of the transaction's validity window (seconds): no further request is made once it has passed.
  maxTime?: number
): Promise<Map<string, FetchedEntry>> => {
  const entries = new Map<string, FetchedEntry>();
  for (let start = 0; start < keys.length; start += MAX_LEDGER_KEYS_PER_REQUEST) {
    if (maxTime !== undefined && windowLeftSecs(maxTime) <= 0)
      throw new PiSubscriptionError("rpc_error", { data: { detail: WINDOW_ENDED_DETAIL } });
    const chunk = keys.slice(start, start + MAX_LEDGER_KEYS_PER_REQUEST);
    let raw: unknown;
    try {
      raw = await withTimeout(server._getLedgerEntries(...chunk), REQUEST_TIMEOUT_MS, "getLedgerEntries");
    } catch (err) {
      throw new PiSubscriptionError("rpc_error", { data: { detail: `getLedgerEntries: ${errorText(err)}` } });
    }
    if (!isObject(raw) || typeof raw.latestLedger !== "number") {
      throw new PiSubscriptionError("rpc_error", { data: { detail: "getLedgerEntries: no result" } });
    }
    if (toLedger(raw.latestLedger) === undefined) {
      throw new PiSubscriptionError("unexpected_response", {
        data: { detail: `getLedgerEntries: latestLedger is not a ledger number: ${valueText(raw.latestLedger)}` },
      });
    }
    const list = raw.entries ?? [];
    const requested = new Set(chunk.map((key) => key.toXDR("base64")));
    try {
      if (!Array.isArray(list)) throw new Error("entries is not a list");
      for (const item of list) {
        if (!isObject(item)) throw new Error(`entry is not an object: ${valueText(item)}`);
        const key = decodeXdr("entry key", item.key, (text) => StellarSdk.xdr.LedgerKey.fromXDR(text, "base64"));
        const id = key.toXDR("base64");
        if (!requested.has(id)) throw new Error("an entry for a key that wasn't requested");
        if (entries.has(id)) throw new Error("the same entry twice");
        const data = decodeXdr("entry xdr", item.xdr, (text) => StellarSdk.xdr.LedgerEntryData.fromXDR(text, "base64"));
        if (data.switch().value !== key.switch().value) throw new Error("an entry of another type than its key");
        if (!entryMatchesKey(key, data)) throw new Error("an entry that isn't the one its key names");
        // The network counts a written entry as its whole LedgerEntry: the data, lastModifiedLedgerSeq and ext.
        const extSize =
          item.extXdr === undefined
            ? 4
            : decodeXdr("entry extXdr", item.extXdr, (text) =>
                StellarSdk.xdr.LedgerEntryExt.fromXDR(text, "base64")
              ).toXDR().length;
        entries.set(id, { data, size: data.toXDR().length + 4 + extSize });
      }
    } catch (err) {
      throw new PiSubscriptionError("unexpected_response", { data: { detail: `getLedgerEntries: ${errorText(err)}` } });
    }
  }
  return entries;
};

// The simulateTransaction replies this call can legitimately get. Each is checked in full before anything is used:
// the SDK's parseRawSimulation doesn't reject a malformed reply but fills in defaults (an empty footprint and zero
// resource limits for missing transactionData, void for a missing return value, the first of several results), and
// skips decoding altogether when the reply carries _parsed.
type CheckedSimulation =
  | { kind: "error"; latestLedger: number | undefined; error: string }
  | { kind: "restore"; latestLedger: number }
  | {
      kind: "success";
      latestLedger: number;
      minResourceFee: bigint;
      retval: StellarSdk.xdr.ScVal;
      response: StellarSdk.rpc.Api.SimulateTransactionSuccessResponse;
    };

const isDigits = (value: unknown): value is string => typeof value === "string" && /^\d+$/.test(value);
const isNonEmptyString = (value: unknown): value is string => typeof value === "string" && value.length > 0;

// Decodes base64 XDR, naming the field when it can't be read.
const decodeXdr = <T>(field: string, value: unknown, decode: (text: string) => T): T => {
  if (!isNonEmptyString(value)) throw new Error(`${field} is missing or empty: ${valueText(value)}`);
  try {
    return decode(value);
  } catch (err) {
    throw new Error(`${field} is not readable: ${errorText(err)}`);
  }
};

// Says which of the three shapes a raw reply is, or throws:
// - error: error is a non-empty string, with none of the fields of a usable simulation;
// - restore: restorePreamble holds the restore's transactionData and minResourceFee (the rest isn't used);
// - success: transactionData, minResourceFee and exactly one invocation result with its return value.
// Success and restore replies require a readable latestLedger. An early RPC error can have no known ledger.
// No raw reply may carry _parsed (only the SDK's parsed response does).
const checkRawSimulation = (raw: Record<string, unknown>): CheckedSimulation => {
  if ("_parsed" in raw) throw new Error("Raw response was marked as parsed.");
  const latestLedger = toLedger(raw.latestLedger);
  if (raw.events !== undefined && (!Array.isArray(raw.events) || !raw.events.every(isNonEmptyString))) {
    throw new Error(`events is not a list of XDR strings: ${valueText(raw.events)}`);
  }

  if (raw.error !== undefined) {
    if (!isNonEmptyString(raw.error)) throw new Error(`Simulation error is not text: ${valueText(raw.error)}`);
    if (latestLedger === undefined && raw.latestLedger !== undefined && raw.latestLedger !== 0) {
      throw new Error(`latestLedger is not a ledger number: ${valueText(raw.latestLedger)}`);
    }
    for (const field of ["transactionData", "results", "restorePreamble"]) {
      if (raw[field] !== undefined) throw new Error(`An error reply also has ${field}.`);
    }
    return { kind: "error", latestLedger, error: raw.error };
  }

  if (latestLedger === undefined) {
    throw new Error(`latestLedger is not a ledger number: ${valueText(raw.latestLedger)}`);
  }

  if (raw.restorePreamble !== undefined) {
    const preamble = raw.restorePreamble;
    if (!isObject(preamble)) throw new Error(`restorePreamble is not an object: ${valueText(preamble)}`);
    decodeXdr("restorePreamble.transactionData", preamble.transactionData, (text) =>
      StellarSdk.xdr.SorobanTransactionData.fromXDR(text, "base64")
    );
    if (!isDigits(preamble.minResourceFee)) {
      throw new Error(
        `restorePreamble.minResourceFee is not a non-negative integer: ${valueText(preamble.minResourceFee)}`
      );
    }
    return { kind: "restore", latestLedger };
  }

  if (!isDigits(raw.minResourceFee)) {
    throw new Error(`minResourceFee is not a non-negative integer: ${valueText(raw.minResourceFee)}`);
  }
  decodeXdr("transactionData", raw.transactionData, (text) =>
    StellarSdk.xdr.SorobanTransactionData.fromXDR(text, "base64")
  );
  // This call has exactly one invocation.
  const results = raw.results;
  if (!Array.isArray(results) || results.length !== 1 || !isObject(results[0])) {
    throw new Error(`Expected exactly one invocation result, got: ${valueText(results)}`);
  }
  const [result] = results;
  const retval = decodeXdr("invocation result xdr", result.xdr, (text) => StellarSdk.xdr.ScVal.fromXDR(text, "base64"));
  // Absent auth is allowed by the spec.
  if (result.auth !== undefined) {
    if (!Array.isArray(result.auth)) throw new Error(`invocation result auth is not a list: ${valueText(result.auth)}`);
    result.auth.forEach((entry, i) =>
      decodeXdr(`invocation result auth[${i}]`, entry, (text) =>
        StellarSdk.xdr.SorobanAuthorizationEntry.fromXDR(text, "base64")
      )
    );
  }

  // Everything the SDK reads is present and readable, so it fills in no defaults. It still decodes events and state
  // changes, and throws on unreadable ones.
  const response = StellarSdk.rpc.parseRawSimulation(
    raw as unknown as StellarSdk.rpc.Api.RawSimulateTransactionResponse
  );
  if (
    !StellarSdk.rpc.Api.isSimulationSuccess(response) ||
    StellarSdk.rpc.Api.isSimulationRestore(response) ||
    !response.result
  ) {
    throw new Error("The SDK did not read the reply as a successful simulation.");
  }
  return { kind: "success", latestLedger, minResourceFee: BigInt(raw.minResourceFee), retval, response };
};

const simulate = async (
  server: StellarSdk.rpc.Server,
  transaction: StellarSdk.Transaction,
  timeoutMs = REQUEST_TIMEOUT_MS
): Promise<CheckedSimulation> => {
  let raw: unknown;
  try {
    raw = await withTimeout(server._simulateTransaction(transaction), timeoutMs, "simulateTransaction");
  } catch (err) {
    throw new PiSubscriptionError("rpc_error", { data: { detail: `simulateTransaction: ${errorText(err)}` } });
  }
  if (!isObject(raw)) {
    throw new PiSubscriptionError("rpc_error", { data: { detail: "simulateTransaction: no result" } });
  }
  try {
    return checkRawSimulation(raw);
  } catch (err) {
    throw new PiSubscriptionError("unexpected_response", { data: { detail: `Simulation: ${errorText(err)}` } });
  }
};

// What a TransactionResult says: its result code (e.g. "txBadSeq") and, when the transaction failed because its one
// contract call failed, that call's result code (e.g. "invokeHostFunctionTrapped"). Each is undefined when it can't
// be read.
type TxResult = { code: string | undefined; invokeCode: string | undefined; foreign?: boolean };

const readTxResult = (resultXdr: unknown, txid?: string): TxResult => {
  let code: string | undefined;
  let invokeCode: string | undefined;
  let foreign = false;
  if (typeof resultXdr !== "string") return { code, invokeCode };
  try {
    const result = StellarSdk.xdr.TransactionResult.fromXDR(resultXdr, "base64").result();
    code = result.switch().name;
    // A fee-bump around the transaction carries the inner transaction's operation results.
    // It must name the transaction asked about: another transaction's failure says nothing about this one.
    const pair =
      code === "txFeeBumpInnerFailed" || code === "txFeeBumpInnerSuccess" ? result.innerResultPair() : undefined;
    const ownPair = pair === undefined || txid === undefined || pair.transactionHash().toString("hex") === txid;
    const inner = pair !== undefined ? pair.result().result() : result;
    // The inner result must say the same as the outer one (a failed fee-bump wraps a failed inner transaction).
    const consistent = pair === undefined || (code === "txFeeBumpInnerSuccess") === (pair.result().result().switch().name === "txSuccess");
    foreign = !ownPair || !consistent;
    const ops = ownPair && inner.switch().name === "txFailed" ? inner.results() : [];
    const op = ops.length === 1 ? ops[0] : undefined;
    if (op?.switch().name === "opInner" && op.tr().switch().name === "invokeHostFunction") {
      invokeCode = op.tr().invokeHostFunctionResult().switch().name;
    }
  } catch {
    // Whatever was read before the failure stands.
  }
  return { code, invokeCode, foreign };
};

const isSuccessCode = (code: string | undefined): boolean => code === "txSuccess" || code === "txFeeBumpInnerSuccess";

// The resource fee to sign: the simulated minimum plus a margin. A retry's larger margin is cut back to what a
// transaction can carry, but never below the usual margin (which fee_too_high reports instead).
const resourceFeeFor = (minResourceFee: bigint, marginPercent: bigint): bigint => {
  const wanted = (minResourceFee * marginPercent) / BigInt(100);
  const usual = (minResourceFee * RESOURCE_FEE_MARGIN_PERCENT) / BigInt(100);
  const cap = U32_MAX_BIGINT - BigInt(INCLUSION_FEE);
  return wanted > cap && usual <= cap ? cap : wanted;
};

const send = async (server: StellarSdk.rpc.Server, transaction: StellarSdk.Transaction, txid: string) => {
  let raw: unknown;
  try {
    raw = await withTimeout(server._sendTransaction(transaction), REQUEST_TIMEOUT_MS, "sendTransaction");
  } catch (err) {
    // The request may have reached the server: the transaction can still land under this hash.
    throw new PiSubscriptionError("transaction_not_confirmed", { data: { txid, detail: errorText(err) } });
  }
  if (!isObject(raw)) {
    throw new PiSubscriptionError("transaction_not_confirmed", {
      data: { txid, detail: "sendTransaction: no result" },
    });
  }
  // A definitive rejection must name this transaction and agree with any decoded result. Poll ambiguous responses
  // using the locally computed hash.
  const namesThis = typeof raw.hash === "string" && raw.hash.toLowerCase() === txid;
  if ((raw.status === "ERROR" || raw.status === "TRY_AGAIN_LATER") && namesThis) {
    const { code } = readTxResult(raw.errorResultXdr);
    if (isSuccessCode(code)) return;
    throw new PiSubscriptionError("transaction_rejected", {
      data: { txid, detail: code ?? raw.status },
    });
  }
};

// The return value of a Soroban transaction's contract call, from its result metadata. Throws when the metadata is
// missing or unreadable.
const readReturnValue = (metaXdr: unknown): StellarSdk.xdr.ScVal | null | undefined => {
  if (typeof metaXdr !== "string") throw new Error("Missing transaction metadata XDR.");
  const meta = StellarSdk.xdr.TransactionMeta.fromXDR(metaXdr, "base64");
  const sorobanMeta =
    meta.switch() === 3 ? meta.v3().sorobanMeta() : meta.switch() === 4 ? meta.v4().sorobanMeta() : null;
  return sorobanMeta?.returnValue();
};

// The ProcessResult a successful transaction returned. The transaction succeeded, so anything missing or
// unreadable here is unexpected_response, with the txid.
const successResult = (raw: Record<string, unknown>, txid: string): ProcessSubmitResult => {
  const ledger = toLedger(raw.ledger);
  if (ledger === undefined) {
    throw new PiSubscriptionError("unexpected_response", {
      data: { txid, detail: `Transaction ledger: ${valueText(raw.ledger)}` },
    });
  }
  let returnValue: StellarSdk.xdr.ScVal | null | undefined;
  try {
    returnValue = readReturnValue(raw.resultMetaXdr);
  } catch (err) {
    throw new PiSubscriptionError("unexpected_response", {
      data: { txid, detail: `Transaction result: ${errorText(err)}` },
    });
  }
  if (!returnValue) {
    throw new PiSubscriptionError("unexpected_response", {
      data: { txid, detail: "The transaction succeeded but returned no value." },
    });
  }
  return { txid, ledger, result: toProcessResult(returnValue, txid) };
};

// A sent transaction's outcome, as getTransaction confirmed it. A failure says why (detail), its contract call's
// result code when that call failed, its ledger, and whether its diagnostics show an access outside the footprint;
// a failure without a readable ledger isn't retried, since the retry must wait for that ledger.
type Outcome =
  | { kind: "success"; result: ProcessSubmitResult }
  | {
      kind: "failed";
      detail: string;
      invokeCode: string | undefined;
      ledger: number | undefined;
      footprintError: boolean;
      // Whether the reply carried any diagnostic event: without them footprintError can't be known.
      diagnostics: boolean;
    };

// A getTransaction reply for txid as the outcome it confirms, or as unknown (with the reason) when it confirms none:
// still pending, about another transaction, or contradicting itself. Throws unexpected_response when the
// transaction succeeded but its result can't be read.
const readLookup = (
  raw: Record<string, unknown>,
  txid: string,
  networkPassphrase: string
): Outcome | { kind: "unknown"; detail: string } => {
  const unknown = (detail: string) => ({ kind: "unknown" as const, detail });
  if (raw.status !== "SUCCESS" && raw.status !== "FAILED") {
    return unknown(typeof raw.status === "string" ? raw.status : "getTransaction: invalid status");
  }
  // Older RPC servers leave txHash out: the reply then has to carry the envelope, which is checked below.
  if (raw.txHash === undefined ? raw.envelopeXdr === undefined : typeof raw.txHash !== "string" || raw.txHash.toLowerCase() !== txid) {
    return unknown("getTransaction: result hash did not match the requested transaction");
  }
  // An envelope in the reply must be this transaction's: it is hashed with the network passphrase.
  let envelopeIsFeeBump: boolean | undefined;
  if (raw.envelopeXdr !== undefined) {
    let envelopeHash: string | undefined;
    try {
      if (typeof raw.envelopeXdr === "string") {
        const envelope = StellarSdk.TransactionBuilder.fromXDR(raw.envelopeXdr, networkPassphrase);
        // RPC resolves the inner hash of a fee-bump transaction to the fee-bump envelope: its inner transaction is ours.
        envelopeIsFeeBump = "innerTransaction" in envelope;
        const inner = "innerTransaction" in envelope ? envelope.innerTransaction : envelope;
        envelopeHash = inner.hash().toString("hex");
      }
    } catch {
      // Unreadable: treated like a mismatch below.
    }
    if (envelopeHash !== txid) return unknown("getTransaction: envelope did not match the requested transaction");
  }
  const { code, invokeCode, foreign } = readTxResult(raw.resultXdr, txid);
  if (foreign) return unknown("getTransaction: the fee-bump result names another transaction");
  // A fee-bump result belongs with a fee-bump envelope, and the other way round.
  if (envelopeIsFeeBump !== undefined && typeof code === "string" && code.startsWith("txFeeBump") !== envelopeIsFeeBump) {
    return unknown("getTransaction: the result and the envelope disagree about a fee-bump");
  }
  if (raw.status === "SUCCESS") {
    // An unreadable result code is accepted: successResult still requires the result meta to hold a ProcessResult
    // return value, which only a successful contract call produces. A success never leads to a retry, so this
    // can't cause a second charge. A readable failure code contradicts the status.
    if (code !== undefined && !isSuccessCode(code)) {
      return unknown("getTransaction: SUCCESS status with a failed transaction result");
    }
    return { kind: "success", result: successResult(raw, txid) };
  }
  if (isSuccessCode(code)) return unknown("getTransaction: FAILED status with a successful transaction result");
  // Core only writes the contract call's return value on success. V3 failure metadata can still hold a default
  // value; process() returns a map.
  let returnsMap = false;
  try {
    returnsMap = readReturnValue(raw.resultMetaXdr)?.switch().name === "scvMap";
  } catch {
    // No readable return value.
  }
  if (returnsMap) return unknown("getTransaction: FAILED status with a contract return value");
  return {
    kind: "failed",
    detail: invokeCode ? `txFailed: ${invokeCode}` : (code ?? "unreadable transaction result"),
    invokeCode,
    ledger: toLedger(raw.ledger),
    footprintError: hasFootprintError(raw),
    diagnostics: hasDiagnosticEvents(raw),
  };
};

// Polls getTransaction until the transaction's outcome is confirmed, or throws transaction_not_confirmed once the
// deadline has passed. A failed request or an answer that confirms nothing is polled again, so one network blip
// doesn't end the wait early. A failure on chain is returned, not thrown, so the caller can decide whether to retry.
const waitForTransaction = async (
  server: StellarSdk.rpc.Server,
  txid: string,
  deadlineMs: number,
  networkPassphrase: string
): Promise<Outcome> => {
  let lastDetail: string | undefined;
  for (;;) {
    let raw: unknown;
    try {
      // Cap the timeout at the time left, with a 1 s minimum for the final poll.
      const ms = Math.min(REQUEST_TIMEOUT_MS, Math.max(deadlineMs - Date.now(), 1000));
      raw = await withTimeout(server._getTransaction(txid), ms, "getTransaction");
    } catch (err) {
      lastDetail = errorText(err);
    }
    if (isObject(raw)) {
      const lookup = readLookup(raw, txid, networkPassphrase);
      if (lookup.kind !== "unknown") return lookup;
      lastDetail = lookup.detail;
    } else if (raw !== undefined || lastDetail === undefined) {
      lastDetail = "getTransaction: no result";
    }
    if (Date.now() > deadlineMs) {
      throw new PiSubscriptionError("transaction_not_confirmed", { data: { txid, detail: lastDetail } });
    }
    await sleep(POLL_INTERVAL_MS);
  }
};

type FirstAttempt = NonNullable<PiSubscriptionError["firstAttempt"]>;

// What a retry builds on, from the failed first attempt (see buildAndSimulate in processSubscriptions), and whether
// the first attempt touched an entry outside its footprint (the retry then widens its footprint in any case).
// After invokeHostFunctionResourceLimitExceeded, the first attempt's reservation: a retry that reserves no more would
// fail the same way.
type RetryBasis = {
  afterSequence: string;
  afterLedger: number;
  maxTime: number;
  footprintError: boolean;
  exceeded?: Reservation;
};

// The resources a transaction reserves. A retry after invokeHostFunctionResourceLimitExceeded must reserve more of at
// least one of them than the first attempt did.
type Reservation = { instructions: number; diskReadBytes: number; writeBytes: number };

// Thrown inside a retry, before anything is sent, when it isn't sent: too little of the validity window is left,
// it would reserve no more than the first attempt that ran out of resources, or it follows an access outside the
// footprint and the retry's footprint guard falls back (with the guard off, such a retry is refused earlier). A retry whose guard has nothing to widen (its new
// simulation already writes every key a charge writes) is sent as simulated: the fresh simulation is the point.
class RetryNotSent extends Error {}

const windowLeftSecs = (maxTime: number) => maxTime - Date.now() / 1000;
const WINDOW_ENDED_DETAIL = "The transaction's validity window ended before it could be sent. Nothing was sent.";
// footprintGuardError when the network doesn't have the ConfigSetting entries the footprint guard prices with.
const MISSING_NETWORK_COSTS_FALLBACK =
  "fallback: the network lacks the ConfigSetting entries the footprint guard needs to price the widening";

// An error after a retry, with the first attempt added: it was included and its fee was paid, so the caller must
// learn about it whatever happened next. It goes in firstAttempt and the message; detail keeps its exact value
// (e.g. "NOT_FOUND") for callers that compare it. An error that isn't a PiSubscriptionError becomes
// unexpected_response.
const withFirstAttempt = (err: unknown, firstAttempt: FirstAttempt): PiSubscriptionError => {
  const error =
    err instanceof PiSubscriptionError
      ? err
      : new PiSubscriptionError("unexpected_response", { data: { detail: errorText(err) } });
  error.firstAttempt = firstAttempt;
  error.message += ` (retried once: the first attempt, ${firstAttempt.txid}, failed with ${firstAttempt.detail})`;
  return error;
};

/**
 * Runs the subscription contract's process() for a service, signed with the merchant's own secret on the
 * server, and sends it straight to the Soroban RPC server: no Pi Browser, no wallet passphrase screen.
 *
 * process() charges every due, auto-renewing subscription in [offset, offset + limit) of the service's
 * subscription list. Read the merchant secret from your server's environment; never send it to a client.
 *
 * - mode "submit" (default): signs, sends, waits for the result and resolves with the txid, ledger and
 *   ProcessResult.
 * - mode "simulate": resolves with the ProcessResult the call would produce, without signing or sending.
 *
 * If the transaction is included but its contract call fails in a way a fresh simulation can fix (typically a
 * subscription that fell due between the simulation and the ledger, which the simulation didn't prepare for), it is
 * simulated and sent once more, within the first transaction's validity window (so not when less than 90 s of it is
 * left). A failed transaction changes nothing but the fee and the sequence number, so this can't charge anyone twice.
 * The merchant pays the fee of each attempt. Whenever there was a retry, firstAttempt names the first transaction:
 * on the result when the retry succeeds, on the error when it fails too or fails before it is sent. (When too little
 * of the window is left by the time the retry is ready, or after a resource limit failure it would reserve no more
 * than the first attempt, it isn't sent and the call fails as if it hadn't retried.) There is no retry after a
 * resource limit failure of a transaction the footprint guard widened, nor after an access outside the footprint
 * with options.footprintGuard = false or after the guard fell back for the first attempt: either would fail the same
 * way. Nor is a trap retried when the first attempt wasn't prepared by the guard (guard off, fell back or failed)
 * and the RPC returned no diagnostic events for it: it may have been an access outside the footprint. A trap whose
 * diagnostic events don't mention an access outside the footprint is retried. options.retry = false turns this off.
 *
 * The call uses the merchant account's next sequence number. If the same wallet also sends other transactions
 * (for example A2U payments with PiNetwork created from the same seed), don't run them at the same time as
 * process(): two transactions built on the same sequence number can't both land. When process() loses, it fails
 * with transaction_rejected (detail "txBadSeq") if the other transaction had already landed when it was sent, or
 * the RPC server drops it after accepting it and it ends in transaction_not_confirmed (detail "NOT_FOUND") once
 * the polling deadline has passed. With transaction_not_confirmed, verify the outcome by txid before running the
 * batch again. Run them one after the other, or use separate wallets.
 */
function processSubscriptions(
  merchantSecret: string,
  serviceId: IntegerInput,
  offset: IntegerInput,
  limit: IntegerInput,
  options: ProcessOptions & { mode: "simulate" }
): Promise<ProcessResult>;
function processSubscriptions(
  merchantSecret: string,
  serviceId: IntegerInput,
  offset: IntegerInput,
  limit: IntegerInput,
  options?: ProcessOptions & { mode?: "submit" }
): Promise<ProcessSubmitResult>;
// For a mode held in a variable typed ProcessMode.
function processSubscriptions(
  merchantSecret: string,
  serviceId: IntegerInput,
  offset: IntegerInput,
  limit: IntegerInput,
  options?: ProcessOptions
): Promise<ProcessResult | ProcessSubmitResult>;
async function processSubscriptions(
  merchantSecret: string,
  serviceId: IntegerInput,
  offset: IntegerInput,
  limit: IntegerInput,
  options: ProcessOptions = {}
): Promise<ProcessResult | ProcessSubmitResult> {
  warnIfProxyIgnored();
  if (typeof merchantSecret !== "string" || !StellarSdk.StrKey.isValidEd25519SecretSeed(merchantSecret)) {
    throw new PiSubscriptionError("invalid_merchant_secret");
  }
  const serviceIdValue = toU64(serviceId, "invalid_service_id");
  const offsetValue = toU32(offset, "invalid_offset");
  const limitValue = toU32(limit, "invalid_limit");
  // From JavaScript, a mode passed as the 5th argument ("simulate") would otherwise be ignored and submit.
  if (!isObject(options)) throw new PiSubscriptionError("invalid_options");
  let mode, retryEnabled, footprintGuardEnabled, timeoutSecs, rpcUrlInput, networkPassphrase, contractAddress;
  let maxFeeInput;
  try {
    // Read once, inherited and getter-provided values included.
    ({
      mode = "submit",
      retry: retryEnabled = true,
      footprintGuard: footprintGuardEnabled = true,
      maxFee: maxFeeInput,
      timeoutSecs = DEFAULT_TIMEOUT_SECS,
      rpcUrl: rpcUrlInput = DEFAULT_RPC_URL,
      networkPassphrase = DEFAULT_NETWORK_PASSPHRASE,
      contractAddress = DEFAULT_CONTRACT_ADDRESS,
    } = options);
  } catch {
    // A getter or proxy that throws.
    throw new PiSubscriptionError("invalid_options");
  }
  if (mode !== "simulate" && mode !== "submit") throw new PiSubscriptionError("invalid_mode");
  if (typeof retryEnabled !== "boolean") {
    throw new PiSubscriptionError("invalid_options", { data: { detail: "retry must be true or false" } });
  }
  if (typeof footprintGuardEnabled !== "boolean") {
    throw new PiSubscriptionError("invalid_options", { data: { detail: "footprintGuard must be true or false" } });
  }
  // Per attempt, in stroops. Below the inclusion fee every attempt would be refused.
  const maxFee = maxFeeInput === undefined ? undefined : toBigInt(maxFeeInput);
  if (maxFee === null || (maxFee !== undefined && maxFee < BigInt(INCLUSION_FEE))) {
    throw new PiSubscriptionError("invalid_options", {
      data: { detail: `maxFee must be an integer number of stroops, at least the inclusion fee (${INCLUSION_FEE})` },
    });
  }
  // Bounded so the transaction's time bounds (u64) can't wrap around.
  if (typeof timeoutSecs !== "number" || !Number.isInteger(timeoutSecs) || timeoutSecs <= 0 || timeoutSecs > U32_MAX) {
    throw new PiSubscriptionError("invalid_timeout");
  }
  const firstSendMarginSecs = timeoutSecs > 2 * FIRST_SEND_MARGIN_SECS ? FIRST_SEND_MARGIN_SECS : 0;

  const rpcUrlWithCredentials = toHttpUrl(rpcUrlInput);
  if (!rpcUrlWithCredentials) throw new PiSubscriptionError("invalid_rpc_url");
  const rpcEndpoint = splitCredentials(rpcUrlWithCredentials);
  if (!rpcEndpoint) {
    throw new PiSubscriptionError("invalid_options", {
      data: { detail: "The credentials in rpcUrl are not valid percent-encoding." },
    });
  }
  const rpcUrl = rpcEndpoint.url;
  // Credentials over plain http would cross the network in clear text: only to this machine.
  if (rpcEndpoint.headers && rpcUrl.protocol === "http:" && !/^(localhost|127(\.\d{1,3}){3}|\[::1\])$/.test(rpcUrl.hostname)) {
    throw new PiSubscriptionError("invalid_rpc_url", {
      data: { detail: "Credentials in rpcUrl need https (http only to localhost, 127.0.0.0/8 or [::1])." },
    });
  }
  if (typeof networkPassphrase !== "string" || networkPassphrase === "") {
    throw new PiSubscriptionError("invalid_network_passphrase");
  }
  if (typeof contractAddress !== "string" || !StellarSdk.StrKey.isValidContract(contractAddress)) {
    throw new PiSubscriptionError("invalid_contract_address");
  }

  const keypair = StellarSdk.Keypair.fromSecret(merchantSecret);
  const server = new StellarSdk.rpc.Server(rpcUrl.href, {
    allowHttp: rpcUrl.protocol === "http:",
    headers: rpcEndpoint.headers,
  });
  // A request that reaches the timeout is aborted, so its connection is closed and its body no longer read.
  // (withTimeout only stops waiting for it.)
  server.httpClient.defaults.timeout = REQUEST_TIMEOUT_MS;
  // With credentials, a redirect is an error, not followed: the Authorization header must only reach rpcUrl's server.
  if (rpcEndpoint.headers) server.httpClient.defaults.maxRedirects = 0;
  const operation = new StellarSdk.Contract(contractAddress).call(
    "process",
    new StellarSdk.Address(keypair.publicKey()).toScVal(),
    StellarSdk.nativeToScVal(serviceIdValue, { type: "u64" }),
    StellarSdk.nativeToScVal(offsetValue, { type: "u32" }),
    StellarSdk.nativeToScVal(limitValue, { type: "u32" })
  );

  // Loads the account, builds the call and simulates it. A retry builds on what the failed first attempt left:
  // - its sequence number: an RPC server that hasn't caught up still reports the older one (txBadSeq);
  // - its ledger: the retry waits until the server has reached it, or it would simulate the same stale state;
  // - its validity window (maxTime), so the retry shares the first attempt's inclusion deadline.
  const buildAndSimulate = async (retry?: RetryBasis) => {
    const waitUntil = Date.now() + RETRY_LEDGER_WAIT_MS;
    let seenLedger: number | undefined;
    // The timeout for a retry's next request: what is left of the wait, capped at the usual request timeout.
    // Throws once nothing is left. The first attempt's requests get the usual timeout.
    const requestTimeoutMs = () => {
      if (!retry) return REQUEST_TIMEOUT_MS;
      const left = waitUntil - Date.now();
      if (left <= 0) {
        const seen = seenLedger === undefined ? "" : ` (still at ledger ${seenLedger})`;
        throw new PiSubscriptionError("rpc_error", {
          data: {
            detail: `The RPC server did not reach ledger ${retry.afterLedger} within ${RETRY_LEDGER_WAIT_MS / 1000} s${seen}`,
          },
        });
      }
      return Math.min(REQUEST_TIMEOUT_MS, left);
    };
    for (;;) {
      let account = await loadAccount(server, keypair.publicKey(), requestTimeoutMs());
      if (retry && BigInt(account.sequenceNumber()) < BigInt(retry.afterSequence)) {
        account = new StellarSdk.Account(keypair.publicKey(), retry.afterSequence);
      }
      const builder = new StellarSdk.TransactionBuilder(account, {
        fee: INCLUSION_FEE,
        networkPassphrase,
      }).addOperation(operation);
      const transaction = (retry ? builder.setTimebounds(0, retry.maxTime) : builder.setTimeout(timeoutSecs)).build();

      const simulation = await simulate(server, transaction, requestTimeoutMs());
      const { latestLedger } = simulation;
      if (retry) {
        if (latestLedger === undefined) {
          throw new PiSubscriptionError("unexpected_response", {
            data: {
              detail:
                "The retry simulation did not report a readable latestLedger." +
                (simulation.kind === "error" ? ` It reported: ${errorText(simulation.error).slice(0, 300)}` : ""),
            },
          });
        }
        if (latestLedger < retry.afterLedger) {
          seenLedger = latestLedger;
          // Not past the end of the wait; the next request's requestTimeoutMs() then gives up.
          await sleep(Math.max(0, Math.min(POLL_INTERVAL_MS, waitUntil - Date.now())));
          continue;
        }
        if (Date.now() >= waitUntil) {
          throw new PiSubscriptionError("rpc_error", {
            data: { detail: `The retry simulation did not complete within ${RETRY_LEDGER_WAIT_MS / 1000} s` },
          });
        }
      }
      if (simulation.kind === "error") {
        throw new PiSubscriptionError("simulation_failed", {
          data: { detail: simulation.error, ...parseContractError(simulation.error) },
        });
      }
      if (simulation.kind === "restore") throw new PiSubscriptionError("state_archived");
      return { transaction, simulation, result: toProcessResult(simulation.retval) };
    }
  };

  if (mode === "simulate") {
    return (await buildAndSimulate()).result;
  }

  // The network's ConfigSetting values, read at most once per call (null: the network doesn't have them all).
  let networkCosts: NetworkCosts | null | undefined;

  // The footprint guard (see footprintGuard.ts): plans the widening of a simulated transaction for failedCharges
  // charges that the network may allow. Without a widening it gives the reason ("fallback: ...") when there was
  // something to widen but the guard can't (the network lacks the fee settings, or the widened transaction would
  // exceed a per-transaction limit). events are the simulation's, which name the subscribers whose charge failed.
  const planGuard = async (
    data: StellarSdk.SorobanDataBuilder,
    events: StellarSdk.xdr.DiagnosticEvent[],
    failedCharges: number,
    maxTime: number
  ): Promise<WideningPlan> => {
    const candidates = keysToPromote(data);
    const additions = keysToAdd(data, { merchant: keypair.publicKey(), contractAddress, networkPassphrase, events });
    if (candidates.length === 0 && additions.length === 0) return { widening: null };
    if (networkCosts === null) return { widening: null, fallback: MISSING_NETWORK_COSTS_FALLBACK };
    const keys = [...candidates, ...additions, ...data.getReadWrite()];
    const entries = await fetchLedgerEntries(
      server,
      networkCosts === undefined ? [...keys, ...NETWORK_COST_KEYS] : keys,
      maxTime
    );
    if (networkCosts === undefined) {
      try {
        networkCosts = readNetworkCosts(entries);
      } catch (err) {
        throw new PiSubscriptionError("unexpected_response", {
          data: { detail: `Network settings: ${errorText(err)}` },
        });
      }
    }
    if (networkCosts === null) return { widening: null, fallback: MISSING_NETWORK_COSTS_FALLBACK };
    return planWideningWithReason(data, candidates, entries, networkCosts, failedCharges, additions);
  };

  // Set when the footprint guard didn't prepare an attempt, which was then sent as simulated: its error
  // ("<code>: <detail>", first attempt only: a retry reports the error instead) or the reason it fell back
  // ("fallback: ..."). The result and any error carry the one of the attempt sent last as footprintGuardError, and
  // firstAttempt carries the first attempt's.
  let firstGuardError: string | undefined;
  let retryGuardError: string | undefined;
  // Whether the retry was sent (its send request was made).
  let retrySent = false;

  // Simulates, signs, sends and waits for one transaction.
  const submitOnce = async (feeMarginPercent: bigint, retry?: RetryBasis) => {
    const { transaction, simulation, result } = await buildAndSimulate(retry);

    // checkRawSimulation has made sure the fee is a non-negative integer.
    let minResourceFee = simulation.minResourceFee;
    let widened = false;
    // Why the guard, tried for this attempt, didn't widen it although there was something to widen. The reasons
    // (the network lacks the fee settings, a per-transaction limit, a fee over u32) recur for the same batch.
    let guardFallback: string | undefined;
    // A charge the simulation counted as failed may go through on chain, and a retry after an access outside the
    // footprint may meet changed state: prepare the transaction so such a charge can be written. The added
    // resources' fee goes in before the margin. If the widened fee can't be carried, it is sent as simulated.
    if (footprintGuardEnabled && (result.failed > 0 || retry?.footprintError)) {
      let widening: Widening | null = null;
      try {
        const plan = await planGuard(
          simulation.response.transactionData,
          simulation.response.events,
          result.failed,
          Number(transaction.timeBounds?.maxTime)
        );
        widening = plan.widening;
        guardFallback = plan.fallback;
      } catch (err) {
        // On the first attempt a failed preparation must not stop the batch: send it as simulated, as without the
        // guard. A retry has a first transaction behind it, so there the failure is reported.
        // A retry's window can run out while the guard reads: report it like the other retry that wasn't sent.
        if (retry && err instanceof PiSubscriptionError && err.detail === WINDOW_ENDED_DETAIL) {
          throw new RetryNotSent();
        }
        if (retry || !(err instanceof PiSubscriptionError)) throw err;
        firstGuardError = `${err.code}: ${err.detail ?? err.message}`;
      }
      // Network settings that price the widening above any plausible value (a misconfigured or lying RPC server)
      // stop the call before anything is signed, rather than spend the merchant's balance on them.
      if (widening && widening.addedFee > MAX_GUARD_ADDED_FEE) {
        throw new PiSubscriptionError("fee_too_high", {
          data: {
            detail:
              `The footprint guard would add ${String(widening.addedFee).slice(0, 40)} stroops to the fee, more than ` +
              `its ${MAX_GUARD_ADDED_FEE} stroop bound: the network settings the RPC server reported are implausible. Nothing was sent.`,
          },
        });
      }
      if (widening) {
        if (
          BigInt(INCLUSION_FEE) + resourceFeeFor(minResourceFee + widening.addedFee, feeMarginPercent) <=
          U32_MAX_BIGINT
        ) {
          widening.apply();
          minResourceFee += widening.addedFee;
          widened = true;
        } else {
          guardFallback = "fallback: the widened transaction's fee would exceed what a transaction can carry (u32)";
        }
      }
      if (guardFallback !== undefined) {
        // A retry after an access outside the footprint that can't be widened would be sent as the first one was
        // (or as with the guard off, which doesn't retry then) and fail the same way for a second fee.
        if (retry?.footprintError) throw new RetryNotSent();
        if (retry) retryGuardError = guardFallback;
        else firstGuardError = guardFallback;
      }
    }
    const resourceFee = resourceFeeFor(minResourceFee, feeMarginPercent);
    const fee = BigInt(INCLUSION_FEE) + resourceFee;
    if (fee > U32_MAX_BIGINT)
      throw new PiSubscriptionError("fee_too_high", { data: { detail: `${String(fee).slice(0, 40)} stroops` } });
    simulation.response.transactionData.setResourceFee(resourceFee);
    const resources = simulation.response.transactionData.build().resources();
    const reservation: Reservation = {
      instructions: resources.instructions(),
      diskReadBytes: resources.diskReadBytes(),
      writeBytes: resources.writeBytes(),
    };
    // A retry after the first attempt ran out of resources is sent only if it reserves more of at least one of them
    // (the state changed, e.g. a renewal fell due). The same reservation would fail the same way for a second fee.
    const exceeded = retry?.exceeded;
    if (
      exceeded &&
      reservation.instructions <= exceeded.instructions &&
      reservation.diskReadBytes <= exceeded.diskReadBytes &&
      reservation.writeBytes <= exceeded.writeBytes
    ) {
      throw new RetryNotSent();
    }
    // The merchant's cap on one attempt's fee: refused before signing (a retry's refusal carries firstAttempt).
    if (maxFee !== undefined && fee > maxFee) {
      throw new PiSubscriptionError("fee_too_high", {
        data: {
          detail: `The transaction's fee, ${fee} stroops, exceeds maxFee (${maxFee} stroops). Nothing was sent.`,
        },
      });
    }
    const prepared = StellarSdk.rpc.assembleTransaction(transaction, simulation.response).build();
    // The fee checks above assume that the envelope's fee is the inclusion fee plus the declared resource fee, which
    // depends on how the installed Stellar SDK assembles the transaction. Never sign anything else.
    const envelopeFee = BigInt(prepared.fee);
    const declaredResourceFee = prepared.toEnvelope().v1().tx().ext().sorobanData().resourceFee().toBigInt();
    if (envelopeFee !== fee || declaredResourceFee !== resourceFee) {
      throw new PiSubscriptionError("unexpected_response", {
        data: {
          detail:
            `The assembled transaction's fee (${envelopeFee}, resource fee ${declaredResourceFee}) is not the ` +
            `expected ${fee} (resource fee ${resourceFee}); the installed @stellar/stellar-sdk assembles ` +
            "transactions differently. Nothing was sent.",
        },
      });
    }
    prepared.sign(keypair);
    const txid = prepared.hash().toString("hex");
    // The wait for the RPC server and the requests above take time: send a retry only if it still has time to land.
    if (retry && windowLeftSecs(retry.maxTime) < MIN_RETRY_WINDOW_SECS) throw new RetryNotSent();
    // The first attempt's validity window can run out while the requests above are slow. A transaction sent after
    // its maxTime is refused (txTooLate), and one sent in its last seconds can miss the last ledger that may include
    // it, so say so now (about one ledger close before the end): nothing was sent and the batch can be run again.
    if (!retry && windowLeftSecs(Number(prepared.timeBounds?.maxTime)) < firstSendMarginSecs) {
      throw new PiSubscriptionError("rpc_error", {
        data: { detail: WINDOW_ENDED_DETAIL },
      });
    }
    if (retry) retrySent = true;
    await send(server, prepared, txid);
    // Poll past the transaction's validity window to give the RPC server time to ingest the result.
    // A lookup that still can't find the transaction leaves its outcome unknown.
    const maxTime = Number(prepared.timeBounds?.maxTime);
    const outcome = await waitForTransaction(server, txid, (maxTime + 10) * 1000, networkPassphrase);
    return { txid, sequence: prepared.sequence, maxTime, outcome, widened, guardFallback, reservation };
  };

  const submitWithRetry = async (): Promise<ProcessSubmitResult> => {
    const first = await submitOnce(RESOURCE_FEE_MARGIN_PERCENT);
    if (first.outcome.kind === "success") return first.outcome.result;

    const { invokeCode, ledger: failedLedger, footprintError, diagnostics } = first.outcome;
    const firstAttempt: FirstAttempt = {
      txid: first.txid,
      detail: first.outcome.detail,
      ...(firstGuardError === undefined ? {} : { footprintGuardError: firstGuardError }),
    };
    // The first attempt wasn't widened although it may have needed it: the guard is off, it fell back, or its
    // preparation failed (an error sends the first attempt as simulated too).
    const unwidenedByGuard =
      !footprintGuardEnabled || first.guardFallback !== undefined || (firstGuardError !== undefined && !first.widened);
    const resourceLimit = invokeCode === "invokeHostFunctionResourceLimitExceeded";
    const canRetry =
      retryEnabled &&
      invokeCode !== undefined &&
      RETRYABLE_INVOKE_FAILURES.has(invokeCode) &&
      failedLedger !== undefined &&
      BigInt(first.sequence) <= SEQUENCE_MAX &&
      windowLeftSecs(first.maxTime) >= MIN_RETRY_WINDOW_SECS &&
      // Without the guard the retry can't widen its footprint, so an access outside the footprint would repeat.
      !(footprintError && !footprintGuardEnabled) &&
      // Likewise when the guard was tried for the first attempt and fell back (it wasn't widened although there was
      // something to widen): the retry's guard would fall back for the same reason. (A first attempt the guard
      // wasn't needed for, e.g. with no failed charge, can still be widened on the retry.)
      !(footprintError && first.guardFallback !== undefined) &&
      // Both rules depend on the diagnostic events: a trap whose reply has none may have been a footprint error, so
      // an unwidened first attempt isn't retried then (fail closed rather than risk a second fee).
      !(invokeCode === "invokeHostFunctionTrapped" && !diagnostics && unwidenedByGuard) &&
      // The guard's reservation wasn't enough, and a retry would reserve by the same formula.
      !(resourceLimit && first.widened);
    if (!canRetry) throw new PiSubscriptionError("transaction_failed", { data: firstAttempt });

    const feeMargin =
      invokeCode === "invokeHostFunctionInsufficientRefundableFee"
        ? RETRY_RESOURCE_FEE_MARGIN_PERCENT
        : RESOURCE_FEE_MARGIN_PERCENT;
    let retry: Awaited<ReturnType<typeof submitOnce>>;
    try {
      retry = await submitOnce(feeMargin, {
        afterSequence: first.sequence,
        afterLedger: failedLedger,
        maxTime: first.maxTime,
        footprintError,
        exceeded: resourceLimit ? first.reservation : undefined,
      });
    } catch (err) {
      // Nothing was sent: report the first attempt as if there had been no retry.
      if (err instanceof RetryNotSent) throw new PiSubscriptionError("transaction_failed", { data: firstAttempt });
      throw withFirstAttempt(err, firstAttempt);
    }
    // The first attempt's fee was paid too, so the result names it.
    if (retry.outcome.kind === "success") return { ...retry.outcome.result, firstAttempt };
    throw withFirstAttempt(
      new PiSubscriptionError("transaction_failed", { data: { txid: retry.txid, detail: retry.outcome.detail } }),
      firstAttempt
    );
  };

  // footprintGuardError belongs to the attempt sent last: the retry once it was sent, else the first attempt.
  try {
    const submitted = await submitWithRetry();
    const guardError = retrySent ? retryGuardError : firstGuardError;
    return guardError === undefined ? submitted : { ...submitted, footprintGuardError: guardError };
  } catch (err) {
    const guardError = retrySent ? retryGuardError : firstGuardError;
    if (guardError !== undefined && err instanceof PiSubscriptionError) err.footprintGuardError = guardError;
    throw err;
  }
}

const Subscription = { process: processSubscriptions };
export const SmartContract = { Subscription };
