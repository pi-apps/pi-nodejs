import { before, describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import * as StellarSdk from "@stellar/stellar-sdk";
import type * as Pi from "../../src/index.js";
import type { ProcessResult as SdkProcessResult, ProcessSubmitResult } from "../../src/types/subscription.js";

// End-to-end failure matrix for SmartContract.Subscription.process(), run against the BUILT package
// (dist/index.js, and dist/index.cjs through createRequire) and a REAL local HTTP server that speaks Soroban
// JSON-RPC (getLedgerEntries, simulateTransaction, sendTransaction, getTransaction) over a small stateful ledger.
//
// Run:   yarn build && PI_ENV=production node --import tsx --test test/e2e/process.e2e.test.ts
// Slow real-time group (30 s timeouts, not time-warped):  PI_E2E_SLOW=1 (same command)
//
// Time: the SDK waits in real seconds (1 s polls, a 30 s per-request timeout, 15 s RPC catch-up wait, a validity
// window of up to 180 s). node:test mock timers can't drive real sockets, so each scenario runs under a TIME WARP:
// Date.now() runs WARP times faster and setTimeout(fn, ms) fires after ms / WARP real milliseconds, for the SDK, the
// RPC emulator and the test alike. Durations below are therefore VIRTUAL seconds. The slow group runs without it.
//
// Every scenario also checks the invariants the owner requires, whatever it asserts itself:
//   - process() returns (no hang), only throws PiSubscriptionError, and leaks no secret or URL credential;
//   - a success matches a transaction that really succeeded on the emulated chain (same txid, ledger and result);
//   - every transaction that was sent is named by the error (txid, or firstAttempt.txid): no lost txid;
//   - a second transaction is only sent once the first is known to have failed on chain (no double send);
//   - nobody is charged twice; at most two transactions are ever sent; no unhandled rejection.
// A scenario that exposes wrong behaviour is registered with todo "BUG: ..." (it still runs and reports).

const require = createRequire(import.meta.url);
// The ESM build is loaded in a root before() hook rather than with a top-level await, which the tsconfig's module
// setting doesn't allow (the suite is type-checked by `yarn type-check`). The specifier is a computed URL so that
// type-checking doesn't need dist/ to exist.
let esm: typeof Pi;
before(async () => {
  esm = await import(new URL("../../dist/index.js", import.meta.url).href);
});
const cjs: typeof Pi = require("../../dist/index.cjs");

const { xdr } = StellarSdk;
const PASSPHRASE = "Pi Testnet";
const CONTRACT = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 9));
const TOKEN = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 7));
const WARP = Number(process.env.PI_E2E_WARP ?? 10);
const U32_MAX = 4294967295;

// ---------------------------------------------------------------------------------------------------------------
// Time warp
// ---------------------------------------------------------------------------------------------------------------

const realSetTimeout = globalThis.setTimeout.bind(globalThis);
const realDateNow = Date.now.bind(Date);
let scale = 1;
const warpOn = () => {
  const t0 = realDateNow();
  scale = WARP;
  Date.now = () => t0 + (realDateNow() - t0) * WARP;
  const warped = (fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => realSetTimeout(fn, (ms ?? 0) / WARP, ...args);
  Object.assign(globalThis, { setTimeout: warped });
};
const warpOff = () => {
  scale = 1;
  Date.now = realDateNow;
  Object.assign(globalThis, { setTimeout: realSetTimeout });
};
const vsleep = (ms: number) => new Promise<void>((resolve) => realSetTimeout(resolve, ms / scale));

// Stray failures anywhere in the process.
const stray: string[] = [];
process.on("unhandledRejection", (reason) => stray.push(`unhandledRejection: ${String(reason instanceof Error ? reason.stack : reason)}`));
process.on("uncaughtExceptionMonitor", (err) => stray.push(`uncaughtException: ${String(err?.stack ?? err)}`));

// ---------------------------------------------------------------------------------------------------------------
// XDR builders
// ---------------------------------------------------------------------------------------------------------------

type ProcessResult = { charged: number; failed: number; skipped: number; total: number };
const resultScVal = (r: ProcessResult) =>
  StellarSdk.nativeToScVal(r, {
    type: { charged: ["symbol", "u32"], failed: ["symbol", "u32"], skipped: ["symbol", "u32"], total: ["symbol", "u32"] },
  });

const accountData = (kp: StellarSdk.Keypair, sequence: bigint | string, balance = "1000000000") =>
  xdr.LedgerEntryData.account(
    new xdr.AccountEntry({
      accountId: kp.xdrAccountId(),
      balance: xdr.Int64.fromString(balance),
      seqNum: xdr.Int64.fromString(String(sequence)),
      numSubEntries: 0,
      inflationDest: null,
      flags: 0,
      homeDomain: "",
      thresholds: Buffer.from([1, 0, 0, 0]),
      signers: [],
      ext: new xdr.AccountEntryExt(0),
    })
  );

// A TransactionResult for a result code ("txSuccess", "txFailed", "txBadSeq", ...), with, for txFailed, the one
// contract call's result code ("Trapped", "ResourceLimitExceeded", "InsufficientRefundableFee", "EntryArchived", ...).
const txResultXdr = (code: string, invoke = "Trapped") => {
  let result: StellarSdk.xdr.TransactionResultResult;
  // The XDR unions' factories, by name.
  const invokeResults = xdr.InvokeHostFunctionResult as unknown as Record<string, () => StellarSdk.xdr.InvokeHostFunctionResult>;
  const txResults = xdr.TransactionResultResult as unknown as Record<string, () => StellarSdk.xdr.TransactionResultResult>;
  if (code === "txSuccess") {
    result = xdr.TransactionResultResult.txSuccess([
      xdr.OperationResult.opInner(
        xdr.OperationResultTr.invokeHostFunction(xdr.InvokeHostFunctionResult.invokeHostFunctionSuccess(Buffer.alloc(32)))
      ),
    ]);
  } else if (code === "txFailed") {
    result = xdr.TransactionResultResult.txFailed([
      xdr.OperationResult.opInner(
        xdr.OperationResultTr.invokeHostFunction(invokeResults[`invokeHostFunction${invoke}`]())
      ),
    ]);
  } else {
    result = txResults[code]();
  }
  return new xdr.TransactionResult({ feeCharged: xdr.Int64.fromString("100"), result, ext: new xdr.TransactionResultExt(0) }).toXDR(
    "base64"
  );
};

const metaXdr = (returnValue: StellarSdk.xdr.ScVal | null, events: StellarSdk.xdr.DiagnosticEvent[] = []) =>
  new xdr.TransactionMeta(
    3,
    new xdr.TransactionMetaV3({
      ext: new xdr.ExtensionPoint(0),
      txChangesBefore: [],
      operations: [],
      txChangesAfter: [],
      sorobanMeta: new xdr.SorobanTransactionMeta({
        ext: new xdr.SorobanTransactionMetaExt(0),
        events: [],
        returnValue: returnValue ?? xdr.ScVal.scvVoid(),
        diagnosticEvents: events,
      }),
    })
  ).toXDR("base64");

const FOOTPRINT_MESSAGE = "trying to access account outside of the footprint";
const diagnosticError = (message: string) =>
  new xdr.DiagnosticEvent({
    inSuccessfulContractCall: false,
    event: new xdr.ContractEvent({
      ext: new xdr.ExtensionPoint(0),
      contractId: null,
      type: xdr.ContractEventType.diagnostic(),
      body: new xdr.ContractEventBody(
        0,
        new xdr.ContractEventV0({
          topics: [xdr.ScVal.scvSymbol("error"), xdr.ScVal.scvError(xdr.ScError.sceStorage(xdr.ScErrorCode.scecExceededLimit()))],
          data: xdr.ScVal.scvVec([xdr.ScVal.scvString(message)]),
        })
      ),
    }),
  });

const subscriber = StellarSdk.Keypair.random();
const accountKey = (kp: StellarSdk.Keypair) => xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: kp.xdrAccountId() }));
const dataKey = (name: string, id: number, contract = CONTRACT, durability = xdr.ContractDataDurability.persistent()) =>
  xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new StellarSdk.Address(contract).toScAddress(),
      key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(name), xdr.ScVal.scvU64(xdr.Uint64.fromString(String(id)))]),
      durability,
    })
  );
const instanceKey = (contract = CONTRACT) =>
  xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new StellarSdk.Address(contract).toScAddress(),
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent(),
    })
  );

// The native Pi asset contract (SAC) the subscription contract pays through, and its allowance entry:
// Vec[Symbol("Allowance"), Map{from, spender}], temporary.
const NATIVE_SAC = StellarSdk.Asset.native().contractId(PASSPHRASE);
const sacAllowanceKey = (from: StellarSdk.Keypair) =>
  xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new StellarSdk.Address(NATIVE_SAC).toScAddress(),
      key: xdr.ScVal.scvVec([
        xdr.ScVal.scvSymbol("Allowance"),
        xdr.ScVal.scvMap([
          new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("from"), val: new StellarSdk.Address(from.publicKey()).toScVal() }),
          new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("spender"), val: new StellarSdk.Address(CONTRACT).toScVal() }),
        ]),
      ]),
      durability: xdr.ContractDataDurability.temporary(),
    })
  );
// The subscription contract's charge-failure event: topics [Symbol("chg_fail")], data (subscriber, service_id, sub_id).
const chargeFailedEvent = (who: StellarSdk.Keypair) =>
  new xdr.DiagnosticEvent({
    inSuccessfulContractCall: true,
    event: new xdr.ContractEvent({
      ext: new xdr.ExtensionPoint(0),
      contractId: StellarSdk.StrKey.decodeContract(CONTRACT) as unknown as StellarSdk.xdr.Hash,
      type: xdr.ContractEventType.contract(),
      body: new xdr.ContractEventBody(
        0,
        new xdr.ContractEventV0({
          topics: [xdr.ScVal.scvSymbol("chg_fail")],
          data: xdr.ScVal.scvVec([
            new StellarSdk.Address(who.publicKey()).toScVal(),
            xdr.ScVal.scvU64(xdr.Uint64.fromString("7")),
            xdr.ScVal.scvU64(xdr.Uint64.fromString("290")),
          ]),
        })
      ),
    }),
  });

const COSTS = {
  txMaxInstructions: 400_000_000,
  txMaxWriteEntries: 200,
  txMaxWriteBytes: 132_096,
  feeRatePerInstructionsIncrement: 7,
  feeWriteEntry: 2500,
  feeWrite1Kb: 875,
  txMaxDiskReadEntries: 200,
  txMaxDiskReadBytes: 200_000,
  txMaxFootprintEntries: 400,
  feeDiskReadEntry: 1563,
  feeDiskRead1Kb: 447,
  feeTxSize1Kb: 406,
  feeHistorical1Kb: 4059,
};
type Costs = typeof COSTS;
const costEntries = (c: Costs): StellarSdk.xdr.LedgerEntryData[] => [
  xdr.LedgerEntryData.configSetting(
    xdr.ConfigSettingEntry.configSettingContractComputeV0(
      new xdr.ConfigSettingContractComputeV0({
        ledgerMaxInstructions: xdr.Int64.fromString("580000000"),
        txMaxInstructions: xdr.Int64.fromString(String(c.txMaxInstructions)),
        feeRatePerInstructionsIncrement: xdr.Int64.fromString(String(c.feeRatePerInstructionsIncrement)),
        txMemoryLimit: 41943040,
      })
    )
  ),
  xdr.LedgerEntryData.configSetting(
    xdr.ConfigSettingEntry.configSettingContractLedgerCostV0(
      new xdr.ConfigSettingContractLedgerCostV0({
        ledgerMaxDiskReadEntries: 1000,
        ledgerMaxDiskReadBytes: 400000,
        ledgerMaxWriteLedgerEntries: 1000,
        ledgerMaxWriteBytes: 286720,
        txMaxDiskReadEntries: c.txMaxDiskReadEntries,
        txMaxDiskReadBytes: c.txMaxDiskReadBytes,
        txMaxWriteLedgerEntries: c.txMaxWriteEntries,
        txMaxWriteBytes: c.txMaxWriteBytes,
        feeDiskReadLedgerEntry: xdr.Int64.fromString(String(c.feeDiskReadEntry)),
        feeWriteLedgerEntry: xdr.Int64.fromString(String(c.feeWriteEntry)),
        feeDiskRead1Kb: xdr.Int64.fromString(String(c.feeDiskRead1Kb)),
        sorobanStateTargetSizeBytes: xdr.Int64.fromString("3000000000"),
        rentFee1KbSorobanStateSizeLow: xdr.Int64.fromString("-17000"),
        rentFee1KbSorobanStateSizeHigh: xdr.Int64.fromString("10000"),
        sorobanStateRentFeeGrowthFactor: 5000,
      })
    )
  ),
  xdr.LedgerEntryData.configSetting(
    xdr.ConfigSettingEntry.configSettingContractLedgerCostExtV0(
      new xdr.ConfigSettingContractLedgerCostExtV0({ txMaxFootprintEntries: c.txMaxFootprintEntries, feeWrite1Kb: xdr.Int64.fromString(String(c.feeWrite1Kb)) })
    )
  ),
  xdr.LedgerEntryData.configSetting(
    xdr.ConfigSettingEntry.configSettingContractBandwidthV0(
      new xdr.ConfigSettingContractBandwidthV0({ ledgerMaxTxsSizeBytes: 133_120, txMaxSizeBytes: 132_096, feeTxSize1Kb: xdr.Int64.fromString(String(c.feeTxSize1Kb)) })
    )
  ),
  xdr.LedgerEntryData.configSetting(
    xdr.ConfigSettingEntry.configSettingContractHistoricalDataV0(
      new xdr.ConfigSettingContractHistoricalDataV0({ feeHistorical1Kb: xdr.Int64.fromString(String(c.feeHistorical1Kb)) })
    )
  ),
];

// ---------------------------------------------------------------------------------------------------------------
// The emulated chain and the RPC server
// ---------------------------------------------------------------------------------------------------------------

// What happens to the n-th transaction the RPC server accepts.
type Outcome =
  | {
      kind: "success";
      delay?: number; // virtual ms until it lands in a ledger
      visibleDelay?: number; // virtual ms after landing until getTransaction can see it (RPC ingestion lag)
    }
  | {
      kind: "fail";
      invoke?: string; // contract call result code, default "Trapped"
      code?: string; // transaction result code, default "txFailed"
      footprint?: boolean; // diagnostics say: accessed an entry outside the footprint
      diagnostic?: string; // a diagnostic error event with this other message (by default a plain failure has none)
      delay?: number;
      resultXdr?: "garbage" | "missing";
      metaMap?: boolean; // failure metadata that holds a ProcessResult map (contradiction)
      noLedger?: boolean;
    }
  | { kind: "drop" }; // accepted by the RPC server, never included, never visible

type Rec = {
  hash: string;
  tx: StellarSdk.Transaction;
  seq: bigint;
  maxTime: number;
  outcome: Outcome;
  landAt: number;
  visibleAt: number;
  state: "pending" | "success" | "failed" | "dropped";
  ledger?: number;
  result?: ProcessResult;
};

type Action =
  | { kind: "result"; result: unknown }
  | { kind: "rpcError"; error: unknown }
  | { kind: "status"; code: number; body?: string; contentType?: string; headers?: Record<string, string> }
  | { kind: "raw"; body: string; contentType?: string; status?: number }
  | { kind: "reset" }
  | { kind: "midBody" }
  | { kind: "hangBody" }
  | { kind: "silent" }
  | { kind: "big"; bytes: number; valid: boolean }
  | { kind: "delay"; ms: number; then?: Action };

// A JSON object as the emulator sends or receives it; fields are read by name.
type Fields = Record<string, unknown>;
// The params of the JSON-RPC requests the SDK sends.
type RpcParams = { transaction?: string; hash?: string; keys?: string[] };
type RpcRequest = { id?: unknown; method: string; params: RpcParams };
// A getLedgerEntries entry.
type Entry = { key: string; xdr: string; lastModifiedLedgerSeq?: number };
// A copy of a reply without these fields.
const without = (reply: Fields, ...fields: string[]): Fields =>
  Object.fromEntries(Object.entries(reply).filter(([name]) => !fields.includes(name)));

type Ctx = { method: string; n: number; params: RpcParams; headers: http.IncomingHttpHeaders; chain: Chain; next: () => Fields };
type Hook = (ctx: Ctx) => Action | void | Promise<Action | void>;

class Chain {
  ledger = 1000;
  seq = 41n;
  balance = 100_000_000_000n;
  total = 6;
  dueIds = new Set<number>([1, 2]);
  chargedIds = new Set<number>();
  doubleCharges = 0;
  simFailed = 0; // charges that simulation counts as failed (the chain lets them through)
  minResourceFee: string | ((n: number) => string) = "1000";
  accountMissing: false | "null" | "empty" = false;
  staleSeq?: bigint | (() => bigint | undefined);
  simLedger?: (n: number, chain: Chain) => unknown;
  simError?: string;
  simRestore = false;
  simRo: StellarSdk.xdr.LedgerKey[] = [];
  simRw: StellarSdk.xdr.LedgerKey[] = [];
  // Contract events the simulation reports (e.g. chg_fail for a charge it saw fail).
  simEvents: StellarSdk.xdr.DiagnosticEvent[] = [];
  // The entries a charge that the chain lets through writes. When set, a transaction that charges anyone without
  // all of them in its read-write footprint traps on an access outside the footprint, as the network does.
  chargeWrites?: StellarSdk.xdr.LedgerKey[];
  // The resources a transaction must declare in total for the charges the chain lets through (those the simulation
  // counted as failed). When set, a transaction that lets them through with less fails with ResourceLimitExceeded,
  // as the network does, so a reservation smaller than what the charges use fails a test.
  chargeNeeds?: { instructions: number; writeBytes: number };
  // CPU instructions the n-th simulation reserves (e.g. more once a renewal fell due); default 2,000,000 with a
  // footprint (simRo/simRw), none without.
  simInstructions?: (n: number) => number;
  config: Costs | null = COSTS;
  plan: Outcome[] = [];
  txs = new Map<string, Rec>();
  order: Rec[] = [];
  sendRequests: { hash: string; at: number }[] = [];
  violations: string[] = [];
  multiCaller = false;
  hook?: Hook;
  counts: Record<string, number> = {};
  log: { method: string; params: RpcParams; headers: http.IncomingHttpHeaders; url: string; at: number }[] = [];

  constructor(public merchant: StellarSdk.Keypair) {}

  sentHashes = () => this.sendRequests.map((s) => s.hash);
  hashOf = (params: RpcParams) => new StellarSdk.Transaction(String(params.transaction), PASSPHRASE).hash().toString("hex");
  methods = () => this.log.map((l) => l.method);
  count = (m: string) => this.log.filter((l) => l.method === m).length;
  simulated = () => this.simFailed;

  private chargeable = () => this.dueIds.size;
  simResult = (): ProcessResult => ({
    charged: this.chargeable() - this.simFailed,
    failed: this.simFailed,
    skipped: this.total - this.chargeable(),
    total: this.total,
  });

  // Includes every transaction whose landing time has come, in order.
  tick() {
    const now = Date.now();
    const due = this.order.filter((r) => r.state === "pending" && r.landAt <= now).sort((a, b) => a.landAt - b.landAt);
    for (const r of due) this.apply(r, now);
  }
  // Lands everything still pending as if all the time had passed (used to check the chain after process() returned).
  flush() {
    for (const r of this.order.filter((x) => x.state === "pending")) r.landAt = 0;
    this.tick();
  }
  private apply(r: Rec, now: number) {
    if (r.seq !== this.seq + 1n || (r.maxTime !== 0 && r.landAt / 1000 > r.maxTime)) {
      r.state = "dropped";
      return;
    }
    this.seq = r.seq;
    this.ledger += 1;
    r.ledger = this.ledger;
    this.balance -= BigInt(r.tx.fee);
    if (r.outcome.kind === "success" && this.chargeWrites && this.dueIds.size > 0) {
      const readWrite = new Set(
        r.tx.toEnvelope().v1().tx().ext().sorobanData().resources().footprint().readWrite().map((k) => k.toXDR("base64"))
      );
      if (this.chargeWrites.some((k) => !readWrite.has(k.toXDR("base64")))) r.outcome = { kind: "fail", footprint: true };
    }
    if (r.outcome.kind === "success" && this.chargeNeeds && this.simFailed > 0 && this.dueIds.size > 0) {
      const declared = r.tx.toEnvelope().v1().tx().ext().sorobanData().resources();
      if (declared.instructions() < this.chargeNeeds.instructions || declared.writeBytes() < this.chargeNeeds.writeBytes) {
        r.outcome = { kind: "fail", invoke: "ResourceLimitExceeded" };
      }
    }
    r.visibleAt = now + (r.outcome.kind === "success" ? r.outcome.visibleDelay ?? 0 : 0);
    if (r.outcome.kind === "success") {
      for (const id of this.dueIds) {
        if (this.chargedIds.has(id)) this.doubleCharges += 1;
        this.chargedIds.add(id);
      }
      r.result = { charged: this.dueIds.size, failed: 0, skipped: this.total - this.dueIds.size, total: this.total };
      this.dueIds.clear();
      r.state = "success";
    } else {
      r.state = "failed";
    }
  }

  private latest = () => ({ latestLedger: this.ledger, latestLedgerCloseTime: String(Math.floor(Date.now() / 1000)) });

  entryFor(key: StellarSdk.xdr.LedgerKey): StellarSdk.xdr.LedgerEntryData | undefined {
    switch (key.switch().name) {
      case "account": {
        const kp = StellarSdk.Keypair.fromPublicKey(StellarSdk.StrKey.encodeEd25519PublicKey(key.account().accountId().ed25519()));
        if (kp.publicKey() !== this.merchant.publicKey()) return accountData(kp, "41");
        if (this.accountMissing) return undefined;
        const stale = typeof this.staleSeq === "function" ? this.staleSeq() : this.staleSeq;
        return accountData(kp, stale ?? this.seq);
      }
      case "configSetting": {
        if (!this.config) return undefined;
        const entries = costEntries(this.config);
        const name = key.configSetting().configSettingId().name;
        const order = [
          "configSettingContractComputeV0",
          "configSettingContractLedgerCostV0",
          "configSettingContractLedgerCostExtV0",
          "configSettingContractBandwidthV0",
          "configSettingContractHistoricalDataV0",
        ];
        return entries[order.indexOf(name)];
      }
      case "trustline":
        return xdr.LedgerEntryData.trustline(
          new xdr.TrustLineEntry({
            accountId: key.trustLine().accountId(),
            asset: key.trustLine().asset(),
            balance: xdr.Int64.fromString("5"),
            limit: xdr.Int64.fromString("100"),
            flags: 1,
            ext: new xdr.TrustLineEntryExt(0),
          })
        );
      case "contractData": {
        const k = key.contractData();
        return xdr.LedgerEntryData.contractData(
          new xdr.ContractDataEntry({
            ext: new xdr.ExtensionPoint(0),
            contract: k.contract(),
            key: k.key(),
            durability: k.durability(),
            val: xdr.ScVal.scvI128(new xdr.Int128Parts({ hi: xdr.Int64.fromString("0"), lo: xdr.Uint64.fromString("7") })),
          })
        );
      }
      default:
        return undefined;
    }
  }

  dispatch(method: string, params: RpcParams, n: number): Fields {
    this.tick();
    switch (method) {
      case "getLedgerEntries": {
        const entries: unknown[] = [];
        for (const k of params.keys ?? []) {
          const data = this.entryFor(xdr.LedgerKey.fromXDR(k, "base64"));
          if (data) entries.push({ key: k, xdr: data.toXDR("base64"), lastModifiedLedgerSeq: this.ledger });
        }
        return { latestLedger: this.ledger, entries: entries.length ? entries : this.accountMissing === "empty" ? [] : null };
      }
      case "simulateTransaction": {
        const latest = this.simLedger ? this.simLedger(n, this) : this.ledger;
        const base: Fields = { latestLedger: latest };
        if (latest === "omit") delete base.latestLedger;
        if (this.simError !== undefined) return { ...base, error: this.simError };
        const data = new StellarSdk.SorobanDataBuilder();
        if (this.simRestore) {
          return { ...base, restorePreamble: { transactionData: data.build().toXDR("base64"), minResourceFee: "100" } };
        }
        const instructions = this.simInstructions?.(n);
        if (this.simRo.length || this.simRw.length) data.setFootprint(this.simRo, this.simRw).setResources(instructions ?? 2_000_000, 432, 1000);
        else if (instructions !== undefined) data.setResources(instructions, 0, 0);
        const fee = typeof this.minResourceFee === "function" ? this.minResourceFee(n) : this.minResourceFee;
        return {
          ...base,
          ...(this.simEvents.length ? { events: this.simEvents.map((e) => e.toXDR("base64")) } : {}),
          minResourceFee: fee,
          transactionData: data.build().toXDR("base64"),
          results: [{ auth: [], xdr: resultScVal(this.simResult()).toXDR("base64") }],
        };
      }
      case "sendTransaction":
        return this.send(params);
      case "getTransaction":
        return this.getTransaction(String(params.hash));
      default:
        throw new Error(`method not found: ${method}`);
    }
  }

  private errorReply(hash: string, code: string) {
    return { status: "ERROR", hash, ...this.latest(), errorResultXdr: txResultXdr(code) };
  }

  private send(params: RpcParams) {
    const tx = new StellarSdk.Transaction(String(params.transaction), PASSPHRASE);
    const hash = tx.hash().toString("hex");
    if (!this.multiCaller) {
      for (const r of this.order) {
        if (r.hash !== hash && r.state !== "failed") {
          this.violations.push(`a second transaction ${hash.slice(0, 8)} was sent while ${r.hash.slice(0, 8)} was ${r.state} (not known to have failed)`);
        }
      }
    }
    if (this.txs.has(hash)) return { status: "DUPLICATE", hash, ...this.latest() };
    const maxTime = Number(tx.timeBounds?.maxTime ?? 0);
    if (maxTime !== 0 && maxTime < Date.now() / 1000) return this.errorReply(hash, "txTooLate");
    const sequence = BigInt(tx.sequence);
    if (sequence !== this.seq + 1n) return this.errorReply(hash, "txBadSeq");
    if (BigInt(tx.fee) > this.balance) return this.errorReply(hash, "txInsufficientBalance");
    const outcome: Outcome = this.plan.shift() ?? { kind: "success" };
    const delay = outcome.kind === "drop" ? 0 : outcome.delay ?? 0;
    const rec: Rec = {
      hash,
      tx,
      seq: sequence,
      maxTime,
      outcome,
      landAt: outcome.kind === "drop" ? Number.POSITIVE_INFINITY : Date.now() + delay,
      visibleAt: 0,
      state: outcome.kind === "drop" ? "dropped" : "pending",
    };
    this.txs.set(hash, rec);
    this.order.push(rec);
    return { status: "PENDING", hash, ...this.latest() };
  }

  private getTransaction(hash: string) {
    const rec = this.txs.get(hash);
    const notFound = { status: "NOT_FOUND", ...this.latest(), oldestLedger: 1, oldestLedgerCloseTime: "1" };
    if (!rec || rec.state === "pending" || rec.state === "dropped" || Date.now() < rec.visibleAt) return notFound;
    const base: Fields = {
      txHash: hash,
      ...this.latest(),
      createdAt: String(Math.floor(Date.now() / 1000)),
      applicationOrder: 1,
      feeBump: false,
      envelopeXdr: rec.tx.toXDR(),
    };
    if (rec.state === "success") {
      return {
        ...base,
        status: "SUCCESS",
        ledger: rec.ledger,
        resultXdr: txResultXdr("txSuccess"),
        resultMetaXdr: metaXdr(resultScVal(rec.result!)),
      };
    }
    const o = rec.outcome as Extract<Outcome, { kind: "fail" }>;
    const reply: Fields = {
      ...base,
      status: "FAILED",
      ledger: rec.ledger,
      resultMetaXdr: metaXdr(o.metaMap ? resultScVal(this.simResult()) : null),
      diagnosticEventsXdr: [
        ...(o.footprint ? [diagnosticError(FOOTPRINT_MESSAGE).toXDR("base64")] : []),
        ...(o.diagnostic !== undefined ? [diagnosticError(o.diagnostic).toXDR("base64")] : []),
      ],
    };
    if (o.noLedger) delete reply.ledger;
    if (o.resultXdr === "garbage") reply.resultXdr = "not xdr";
    else if (o.resultXdr !== "missing") reply.resultXdr = txResultXdr(o.code ?? "txFailed", o.invoke ?? "Trapped");
    return reply;
  }
}

type Rpc = {
  url: string;
  port: number;
  server: http.Server;
  close: () => Promise<void>;
};

const readBody = (req: http.IncomingMessage) =>
  new Promise<string>((resolve) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => resolve(body));
    req.on("error", () => resolve(body));
  });

async function startRpc(chain: Chain, opts: { auth?: string; path?: string; onOther?: http.RequestListener } = {}): Promise<Rpc> {
  const server = http.createServer(async (req, res) => {
    if (opts.onOther && req.url !== (opts.path ?? "/")) return opts.onOther(req, res);
    // No keep-alive: on this platform a reused idle connection can stall a request for ~2 s (plain fetch shows it
    // too), which would only make the last poll before a deadline time out and hide the real error.
    res.setHeader("Connection", "close");
    const body = await readBody(req);
    let rpc: RpcRequest;
    try {
      rpc = JSON.parse(body);
    } catch {
      res.writeHead(400, { "Content-Type": "text/plain" });
      res.end(`bad request (${req.method})`);
      return;
    }
    chain.counts[rpc.method] = (chain.counts[rpc.method] ?? 0) + 1;
    chain.log.push({ method: rpc.method, params: rpc.params, headers: req.headers, url: req.url ?? "", at: Date.now() });
    if (rpc.method === "sendTransaction") chain.sendRequests.push({ hash: chain.hashOf(rpc.params), at: Date.now() });
    if (opts.auth !== undefined && req.headers.authorization !== opts.auth) {
      res.writeHead(401, { "Content-Type": "text/plain", "WWW-Authenticate": 'Basic realm="rpc"' });
      res.end("unauthorized");
      return;
    }
    let memo: Fields | undefined;
    const next = () => (memo ??= chain.dispatch(rpc.method, rpc.params, chain.counts[rpc.method]));
    let action: Action | void;
    try {
      action = await chain.hook?.({ method: rpc.method, n: chain.counts[rpc.method], params: rpc.params, headers: req.headers, chain, next });
      if (!action) action = { kind: "result", result: next() };
    } catch (err) {
      action = { kind: "rpcError", error: { code: -32603, message: String((err as Error).message) } };
    }
    await perform(action, rpc, req, res);
  });
  server.on("clientError", (_err, socket) => socket.destroy());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    server,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

async function perform(action: Action, rpc: RpcRequest, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const json = (obj: unknown) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, ...(obj as object) }));
  };
  switch (action.kind) {
    case "result":
      return json({ result: action.result });
    case "rpcError":
      return json({ error: action.error });
    case "status":
      res.writeHead(action.code, { "Content-Type": action.contentType ?? "text/plain", ...action.headers });
      res.end(action.body ?? `upstream says ${action.code}`);
      return;
    case "raw":
      res.writeHead(action.status ?? 200, { "Content-Type": action.contentType ?? "application/json" });
      res.end(action.body);
      return;
    case "reset":
      req.socket.destroy();
      return;
    case "midBody":
      res.writeHead(200, { "Content-Type": "application/json", "Content-Length": "5000" });
      res.write('{"jsonrpc":"2.0","id":1,"result":{"latestLed');
      realSetTimeout(() => req.socket.destroy(), 5);
      return;
    case "hangBody":
      res.writeHead(200, { "Content-Type": "application/json", "Content-Length": "5000" });
      res.write('{"jsonrpc":"2.0","id":1,"result":{"latestLed');
      return;
    case "silent":
      return;
    case "big": {
      res.writeHead(200, { "Content-Type": "application/json" });
      const chunk = Buffer.alloc(1024 * 1024, 0x61);
      if (action.valid) res.write('{"jsonrpc":"2.0","id":1,"result":{"junk":"');
      for (let sent = 0; sent < action.bytes; sent += chunk.length) {
        if (!res.write(chunk)) await new Promise((r) => res.once("drain", r));
        if (res.destroyed) return;
      }
      res.end(action.valid ? '"}}' : "");
      return;
    }
    case "delay":
      await vsleep(action.ms);
      if (action.then) return perform(action.then, rpc, req, res);
      return;
  }
}

// A port nothing listens on.
const closedPort = async () => {
  const s = net.createServer();
  await new Promise<void>((resolve) => s.listen(0, "127.0.0.1", resolve));
  const port = (s.address() as AddressInfo).port;
  await new Promise<void>((resolve) => s.close(() => resolve()));
  return port;
};

// ---------------------------------------------------------------------------------------------------------------
// Scenario harness
// ---------------------------------------------------------------------------------------------------------------

// What process() resolved with (either shape), or what it threw (checked to be a PiSubscriptionError by the
// invariants).
type Value = ProcessSubmitResult | SdkProcessResult;
type Failure = Partial<Pick<Pi.PiSubscriptionError, "code" | "txid" | "detail" | "firstAttempt" | "footprintGuardError" | "contractErrorCode" | "contractErrorName">> & {
  message?: string;
  stack?: string;
};
type Settled = { ok: true; value: Value; ms: number } | { ok: false; err: Failure; ms: number };
type Api = { name: string; mod: typeof Pi };

const SECRET_SEED_RE = /\bS[A-Z2-7]{55}\b/;
const VERSIONS = ["esm", "cjs"] as const;

// process() arguments that replace the usual ones (invalid ones too).
type CallArgs = { secret?: unknown; serviceId?: unknown; offset?: unknown; limit?: unknown; options?: unknown };

class Env {
  rpc!: Rpc;
  chain: Chain;
  merchant = StellarSdk.Keypair.random();
  secrets: string[] = [];
  strayAtStart = stray.length;
  constructor(public api: Api) {
    this.chain = new Chain(this.merchant);
    this.secrets.push(this.merchant.secret());
  }
  get url() {
    return this.rpc.url;
  }
  opts(extra: Record<string, unknown> = {}) {
    return { rpcUrl: this.url, networkPassphrase: PASSPHRASE, contractAddress: CONTRACT, ...extra };
  }
  // Calls process() and applies the invariants. Never throws for a process() failure: returns it.
  async call(extra: Record<string, unknown> = {}, args: CallArgs = {}): Promise<Settled> {
    const t0 = Date.now();
    const options = "options" in args ? args.options : this.opts(extra);
    let capTimer: ReturnType<typeof realSetTimeout> | undefined;
    const cap = new Promise<never>((_, reject) => {
      capTimer = realSetTimeout(() => reject(new Error("HANG: process() did not return")), scale === 1 ? 90_000 : CAP_MS);
    });
    let settled: Settled;
    try {
      // Called with arguments of any type: invalid ones are part of the matrix.
      const run = this.api.mod.SmartContract.Subscription.process as unknown as (...args: unknown[]) => Promise<Value>;
      const p = run(
        "secret" in args ? args.secret : this.merchant.secret(),
        "serviceId" in args ? args.serviceId : 7,
        "offset" in args ? args.offset : 0,
        "limit" in args ? args.limit : 20,
        options
      );
      const value = await Promise.race([p, cap]);
      settled = { ok: true, value, ms: Date.now() - t0 };
    } catch (err) {
      if ((err as Error)?.message === "HANG: process() did not return") assert.fail("process() did not return (hang)");
      settled = { ok: false, err: err as Failure, ms: Date.now() - t0 };
    } finally {
      clearTimeout(capTimer);
    }
    this.invariants(settled);
    return settled;
  }

  invariants(s: Settled) {
    const c = this.chain;
    assert.deepEqual(c.violations, [], "second send while the first may still land");
    assert.equal(c.doubleCharges, 0, "a subscriber was charged twice");
    const sent = c.sentHashes();
    assert.ok(new Set(sent).size <= 2, `more than two transactions were sent: ${sent.length}`);
    if (s.ok) {
      const v = s.value;
      if (v && typeof v === "object" && "txid" in v) {
        const rec = c.txs.get(v.txid);
        c.tick();
        assert.ok(rec, `BUG-CHECK: resolved with txid ${v.txid} that the chain never saw`);
        assert.equal(rec.state, "success", `resolved with txid ${v.txid} but that transaction is ${rec.state} on chain (wrong success)`);
        assert.equal(v.ledger, rec.ledger, "ledger differs from the chain's");
        assert.deepEqual(v.result, rec.result, "result differs from what the chain produced");
        if (v.firstAttempt) {
          const first = c.txs.get(v.firstAttempt.txid);
          assert.ok(first && first.state === "failed", "firstAttempt does not name a failed transaction");
        }
        if (!c.multiCaller) assert.equal(sent.at(-1), v.txid, "resolved txid is not the last transaction sent");
      } else {
        // An answer without a txid is only a preview (simulate): a call that sent a transaction must name it.
        assert.equal(sent.length, 0, `resolved without a txid after sending ${sent.length} transaction(s)`);
      }
      return;
    }
    const err = s.err;
    assert.ok(
      err instanceof this.api.mod.PiSubscriptionError,
      `thrown value is not a PiSubscriptionError: ${err?.constructor?.name}: ${err?.message}\n${err?.stack}`
    );
    // No secret, no credential.
    const text = [err.message, err.detail ?? "", JSON.stringify(err), String(err.stack), JSON.stringify(err.firstAttempt ?? "")].join("\n");
    assert.ok(!SECRET_SEED_RE.test(text), `error leaks a secret seed: ${text.slice(0, 300)}`);
    for (const secret of this.secrets) assert.ok(!text.includes(secret), `error leaks ${secret.slice(0, 6)}...: ${text.slice(0, 300)}`);
    // No lost or fabricated txid.
    const named = new Set([err.txid, err.firstAttempt?.txid].filter(Boolean));
    for (const t of named) assert.ok(sent.includes(t as string), `error names txid ${t}, which was never sent`);
    if (!c.multiCaller) {
      for (const h of sent) assert.ok(named.has(h), `LOST TXID: transaction ${h} was sent but the ${err.code} error names none of: ${[...named].join(",") || "(nothing)"}`);
    }
  }

  expect(s: Settled, spec: { code: string; txid?: "last" | "first" | "none" | string; detail?: RegExp | string; first?: "none" | "first"; sends?: number; ms?: [number, number]; contract?: [number, string] }) {
    assert.ok(!s.ok, `expected ${spec.code}, but process() resolved: ${s.ok ? JSON.stringify(s.value).slice(0, 300) : ""}`);
    const err = s.err;
    assert.ok(err?.code !== undefined, `not a PiSubscriptionError: ${err}`);
    assert.equal(err.code, spec.code, `code (message: ${err.message}; detail: ${err.detail})`);
    const sent = this.chain.sentHashes();
    const txid = spec.txid ?? "none";
    if (txid === "last") assert.equal(err.txid, sent.at(-1), "txid is not the last transaction sent");
    else if (txid === "first") assert.equal(err.txid, sent[0], "txid is not the first transaction sent");
    else if (txid === "none") assert.equal(err.txid, undefined, `unexpected txid ${err.txid}`);
    else assert.equal(err.txid, txid);
    if (spec.first === "first") {
      assert.ok(err.firstAttempt, "firstAttempt is missing");
      assert.equal(err.firstAttempt.txid, sent[0]);
      assert.match(String(err.message), new RegExp(sent[0]), "message does not name the first attempt");
    } else if ((spec.first ?? "none") === "none") assert.equal(err.firstAttempt, undefined, "unexpected firstAttempt");
    if (spec.detail instanceof RegExp) assert.match(String(err.detail), spec.detail);
    else if (spec.detail !== undefined) assert.equal(err.detail, spec.detail);
    if (spec.sends !== undefined) assert.equal(sent.length, spec.sends, `sendTransaction requests: ${sent.length}`);
    if (spec.ms) assert.ok(s.ms >= spec.ms[0] && s.ms <= spec.ms[1], `returned after ${Math.round(s.ms)} virtual ms, expected ${spec.ms[0]}..${spec.ms[1]}`);
    if (spec.contract) {
      assert.equal(err.contractErrorCode, spec.contract[0]);
      assert.equal(err.contractErrorName, spec.contract[1]);
    }
    return err;
  }

  value(s: Settled) {
    if (!s.ok) assert.fail(`expected success, got ${s.err?.code}: ${s.err?.message} | detail: ${s.err?.detail}`);
    assert.ok("txid" in s.value, "expected a submit result (with a txid)");
    return s.value;
  }

  // The result of a simulate-mode call.
  preview(s: Settled): SdkProcessResult {
    if (!s.ok) assert.fail(`expected success, got ${s.err?.code}: ${s.err?.message} | detail: ${s.err?.detail}`);
    assert.ok(!("txid" in s.value), "expected a simulate result (no txid)");
    return s.value;
  }
}

// Credentials in rpcUrl are handled by a separate change; their scenarios only run when the source has it.
const HAS_RPC_CREDENTIALS = readFileSync(new URL("../../src/subscription.ts", import.meta.url), "utf8").includes("url.username");
const NEEDS_RPC_CREDENTIALS = /(?<!no )credentials|username only/;

const CAP_MS = 30_000; // real ms; a call that has not returned by then is a hang (the warp makes this ~20 virtual min)

type ScenarioOpts = { todo?: string; warp?: boolean; skip?: string | boolean };
const makeScenario = (api: Api) => {
  const scenario = (title: string, body: (env: Env) => Promise<void>, o: ScenarioOpts = {}) => {
    const name = o.todo ? `BUG: ${title}` : title;
    const testOpts: { todo?: string; skip?: string | boolean } = {};
    if (o.todo) testOpts.todo = o.todo;
    if (o.skip) testOpts.skip = o.skip;
    if (!HAS_RPC_CREDENTIALS && NEEDS_RPC_CREDENTIALS.test(title)) testOpts.skip = "rpcUrl credentials are not in this branch";
    it(name, testOpts, async () => {
      const env = new Env(api);
      const useWarp = o.warp !== false;
      const before = stray.length;
      if (useWarp) warpOn();
      try {
        env.rpc = await startRpc(env.chain);
        await body(env);
      } finally {
        if (useWarp) warpOff();
        await env.rpc?.close();
      }
      await new Promise((r) => setImmediate(r));
      assert.deepEqual(stray.slice(before), [], "unhandled rejection or uncaught exception");
    });
  };
  return scenario;
};

// ---------------------------------------------------------------------------------------------------------------
// The matrix
// ---------------------------------------------------------------------------------------------------------------

const STATUSES = [400, 401, 403, 404, 408, 413, 429, 500, 502, 503, 504];
const METHODS = ["getLedgerEntries", "simulateTransaction", "sendTransaction", "getTransaction"] as const;
const SHORT = { timeoutSecs: 5 }; // validity window 5 s, so the poll deadline (window + 10 s) is 15 s

// The transport-level and body-level faults one RPC answer can have.
const FAULTS: Record<string, Action> = {
  "connection reset before any response": { kind: "reset" },
  "connection reset mid-body": { kind: "midBody" },
  "headers sent then the body hangs": { kind: "hangBody" },
  "server never answers": { kind: "silent" },
  "invalid JSON body": { kind: "raw", body: "{not json" },
  "HTML body with status 200": { kind: "raw", body: "<html><body>502 Bad Gateway</body></html>", contentType: "text/html" },
  "empty body with status 200": { kind: "raw", body: "" },
  "JSON null body": { kind: "raw", body: "null" },
  "JSON array body": { kind: "raw", body: "[]" },
  "JSON-RPC error object": { kind: "rpcError", error: { code: -32603, message: "internal error" } },
  "JSON-RPC error that is a string": { kind: "rpcError", error: "just text" },
  "JSON-RPC error that is null": { kind: "rpcError", error: null },
  "huge garbage body (8 MB)": { kind: "big", bytes: 8 * 1024 * 1024, valid: false },
  "huge valid JSON body (8 MB)": { kind: "big", bytes: 8 * 1024 * 1024, valid: true },
};
const HANGS = new Set(["headers sent then the body hangs", "server never answers"]);

for (const version of VERSIONS) {
  const api: Api = {
    name: version,
    get mod() {
      return version === "esm" ? esm : cjs;
    },
  };
  const scenario = makeScenario(api);

  describe(`process() failure matrix, built package (${version})`, () => {
    // -------------------------------------------------------------------------------------------------------------
    describe("simulate mode and the happy path", () => {
      scenario("[simulate] resolves with the ProcessResult and sends nothing", async (env) => {
        const s = await env.call({ mode: "simulate" });
        assert.deepEqual(env.preview(s), { charged: 2, failed: 0, skipped: 4, total: 6 });
        assert.deepEqual(env.chain.methods(), ["getLedgerEntries", "simulateTransaction"]);
        assert.equal(env.chain.sendRequests.length, 0);
      });

      scenario("[simulate] the contract's own error becomes simulation_failed with its name, no txid", async (env) => {
        env.chain.simError = "HostError: Error(Contract, #9)\n Event log";
        const s = await env.call({ mode: "simulate" });
        env.expect(s, { code: "simulation_failed", detail: /Error\(Contract, #9\)/, contract: [9, "NotServiceOwner"], sends: 0 });
      });

      scenario("[simulate] an unknown contract error number is UnknownError", async (env) => {
        env.chain.simError = "Error(Contract, #99)";
        env.expect(await env.call({ mode: "simulate" }), { code: "simulation_failed", contract: [99, "UnknownError"] });
      });

      scenario("[simulate] an error with no contract code is simulation_failed without a contract name", async (env) => {
        env.chain.simError = "HostError: Error(WasmVm, InvalidAction)";
        const err = env.expect(await env.call({ mode: "simulate" }), { code: "simulation_failed", detail: /WasmVm/ });
        assert.equal(err.contractErrorName, undefined);
      });

      scenario("[submit] happy path: txid, ledger and result are the chain's; one send; fee = 0.01 Pi + 1.5x resource fee", async (env) => {
        const v = env.value(await env.call());
        assert.deepEqual(env.chain.methods(), ["getLedgerEntries", "simulateTransaction", "sendTransaction", "getTransaction"]);
        assert.equal(v.firstAttempt, undefined);
        assert.deepEqual(v.result, { charged: 2, failed: 0, skipped: 4, total: 6 });
        const rec = env.chain.txs.get(v.txid)!;
        assert.equal(rec.tx.fee, String(100000 + 1500));
        assert.equal(rec.seq, 42n);
        assert.equal(rec.tx.source, env.merchant.publicKey());
        assert.ok(env.merchant.verify(rec.tx.hash(), rec.tx.signatures[0].signature()));
        assert.equal(env.chain.chargedIds.size, 2);
      });

      scenario("[submit] numeric string, bigint and number arguments are all accepted", async (env) => {
        const v = env.value(await env.call({}, { serviceId: "18446744073709551615", offset: "0", limit: BigInt(20) }));
        assert.equal(typeof v.txid, "string", "a submit must resolve with its txid, not a preview");
        assert.equal(env.chain.sentHashes().length, 1);
      });

      scenario("[submit] a batch with nothing due still succeeds (limit 0, offset at the u32 maximum)", async (env) => {
        env.chain.dueIds.clear();
        const v = env.value(await env.call({}, { offset: U32_MAX, limit: 0 }));
        assert.equal(v.result.charged, 0);
      });

      scenario("[submit] an upper-case transaction hash in getTransaction is accepted", async (env) => {
        env.chain.hook = ({ method, next }) => {
          if (method === "getTransaction") {
            const r = next();
            return { kind: "result", result: { ...r, txHash: String(r.txHash).toUpperCase() } };
          }
        };
        env.value(await env.call());
      });
    });

    // -------------------------------------------------------------------------------------------------------------
    describe("every HTTP status on each RPC method", () => {
      for (const status of STATUSES) {
        scenario(`[http ${status} on getLedgerEntries] rpc_error, nothing sent`, async (env) => {
          env.chain.hook = ({ method }) => (method === "getLedgerEntries" ? { kind: "status", code: status } : undefined);
          const s = await env.call();
          env.expect(s, { code: "rpc_error", detail: new RegExp(`getLedgerEntries: .*${status}`), sends: 0 });
          assert.equal(env.chain.count("simulateTransaction"), 0);
        });
        scenario(`[http ${status} on simulateTransaction] rpc_error, nothing sent`, async (env) => {
          env.chain.hook = ({ method }) => (method === "simulateTransaction" ? { kind: "status", code: status } : undefined);
          env.expect(await env.call(), { code: "rpc_error", detail: new RegExp(`simulateTransaction: .*${status}`), sends: 0 });
        });
        scenario(`[http ${status} on sendTransaction, though the node accepted it] transaction_not_confirmed with the txid, never re-sent`, async (env) => {
          env.chain.hook = ({ method, next }) => {
            if (method !== "sendTransaction") return;
            next(); // the node took the transaction; only the answer is lost
            return { kind: "status", code: status };
          };
          const s = await env.call(SHORT);
          const err = env.expect(s, { code: "transaction_not_confirmed", txid: "last", detail: new RegExp(String(status)), sends: 1 });
          // The txid is a real, includable transaction: the caller can look it up, and it is the one that landed.
          env.chain.tick();
          assert.equal(env.chain.txs.get(String(err.txid))?.state, "success");
          assert.equal(env.chain.count("getTransaction"), 0, "polled although the send's outcome was a transport failure");
        });
        scenario(`[http ${status} on every getTransaction poll] transaction_not_confirmed with the txid after the deadline`, async (env) => {
          env.chain.hook = ({ method }) => (method === "getTransaction" ? { kind: "status", code: status } : undefined);
          const s = await env.call(SHORT);
          if (process.env.PI_E2E_DEBUG) console.error(env.chain.log.map((l) => `${l.method}@${l.at % 100000}`).join(" "), s.ms);
          env.expect(s, { code: "transaction_not_confirmed", txid: "last", detail: new RegExp(String(status)), sends: 1, ms: [14_000, 30_000] });
          assert.ok(env.chain.count("getTransaction") >= 2, "should keep polling until the deadline");
        });
        scenario(`[http ${status} on two getTransaction polls, then fine] one blip does not end the wait`, async (env) => {
          env.chain.hook = ({ method, n }) => (method === "getTransaction" && n <= 2 ? { kind: "status", code: status } : undefined);
          const v = env.value(await env.call());
          assert.equal(v.txid, env.chain.sentHashes()[0]);
          assert.equal(env.chain.sendRequests.length, 1);
        });
      }
    });

    // -------------------------------------------------------------------------------------------------------------
    describe("transport and body faults on each RPC method", () => {
      for (const [fault, action] of Object.entries(FAULTS)) {
        const slow = HANGS.has(fault);
        scenario(`[${fault} on getLedgerEntries] rpc_error, nothing sent${slow ? " (returns after the 30 s request timeout)" : ""}`, async (env) => {
          env.chain.hook = ({ method }) => (method === "getLedgerEntries" ? action : undefined);
          const err = env.expect(await env.call(), { code: "rpc_error", sends: 0, ms: slow ? [29_000, 36_000] : [0, 20_000] });
          assert.ok(String(err.detail).length < 2000, "detail is not bounded");
        });
        scenario(`[${fault} on simulateTransaction] rpc_error, nothing sent${slow ? " (returns after the 30 s request timeout)" : ""}`, async (env) => {
          env.chain.hook = ({ method }) => (method === "simulateTransaction" ? action : undefined);
          const err = env.expect(await env.call(), { code: fault.startsWith("huge valid") ? "unexpected_response" : "rpc_error", sends: 0, ms: slow ? [29_000, 36_000] : [0, 20_000] });
          assert.ok(String(err.detail).length < 2000, "detail is not bounded");
        });
        scenario(`[${fault} on sendTransaction, though the node accepted it] transaction_not_confirmed with the txid, never re-sent`, async (env) => {
          env.chain.hook = ({ method, next }) => {
            if (method !== "sendTransaction") return;
            next();
            return action;
          };
          const s = await env.call(SHORT);
          if (fault.startsWith("huge valid")) {
            // A well-formed reply with no status is ambiguous, so the SDK polls and reports what the chain did.
            env.value(s);
            return;
          }
          const err = env.expect(s, { code: "transaction_not_confirmed", txid: "last", sends: 1, ms: slow ? [29_000, 36_000] : [0, 20_000] });
          assert.ok(String(err.detail).length < 2000, "detail is not bounded");
        });
        scenario(`[${fault} on every getTransaction poll] transaction_not_confirmed with the txid, returns by the deadline`, async (env) => {
          env.chain.hook = ({ method }) => (method === "getTransaction" ? action : undefined);
          const s = await env.call(SHORT);
          // A hang is cut at the deadline (15 s), not at 30 s; the deadline has already passed after the answer otherwise.
          const err = env.expect(s, { code: "transaction_not_confirmed", txid: "last", sends: 1, ms: [0, slow ? 20_000 : 40_000] });
          assert.ok(String(err.detail).length < 2000, "detail is not bounded");
        });
      }

      scenario("[connection refused from the start] rpc_error, nothing sent", async (env) => {
        const port = await closedPort();
        const s = await env.call({ rpcUrl: `http://127.0.0.1:${port}` });
        env.expect(s, { code: "rpc_error", sends: 0 });
      });

      scenario("[connection refused after the transaction was sent] transaction_not_confirmed with the txid until the deadline", async (env) => {
        env.chain.hook = ({ method, next }) => {
          if (method === "sendTransaction") {
            const r = next();
            env.rpc.server.close(); // nothing listens from now on (this answer is still delivered)
            return { kind: "result", result: r };
          }
        };
        const s = await env.call(SHORT);
        env.expect(s, { code: "transaction_not_confirmed", txid: "last", sends: 1 });
      });

      scenario("[connection refused on the retry's reload] rpc_error with firstAttempt, retry not sent", async (env) => {
        env.chain.plan = [{ kind: "fail" }, { kind: "success" }];
        env.chain.hook = ({ method, n }) => {
          if (method === "getTransaction" && n === 1) env.rpc.server.close(); // the failure is delivered, then nothing listens
        };
        // The first failure is seen by the first poll; afterwards the server stops listening.
        const s = await env.call();
        env.expect(s, { code: "rpc_error", first: "first", txid: "none", sends: 1 });
      });
    });

    // -------------------------------------------------------------------------------------------------------------
    describe("JSON-RPC errors", () => {
      for (const method of METHODS) {
        scenario(`[JSON-RPC error with URL credentials in its message, on ${method}] detail keeps the text, drops the credentials`, async (env) => {
          env.secrets.push("hunter2pw");
          env.chain.hook = ({ method: m, next }) => {
            if (m !== method) return;
            if (m === "sendTransaction") next();
            return { kind: "rpcError", error: { code: -32000, message: "upstream http://rpcuser:hunter2pw@node.internal/rpc refused" } };
          };
          const s = await env.call(SHORT);
          const code = method === "sendTransaction" || method === "getTransaction" ? "transaction_not_confirmed" : "rpc_error";
          const err = env.expect(s, { code, txid: code === "rpc_error" ? "none" : "last", detail: /node\.internal\/rpc refused/ });
          assert.ok(!String(err.detail).includes("hunter2pw"));
        });
      }
    });

    // -------------------------------------------------------------------------------------------------------------
    describe("sendTransaction statuses", () => {
      const withSend = (env: Env, patch: (reply: Fields, hash: string) => Fields, process = true) => {
        env.chain.hook = ({ method, next, params }) => {
          if (method !== "sendTransaction") return;
          const hash = env.chain.hashOf(params);
          const reply = process ? next() : { hash, latestLedger: env.chain.ledger };
          return { kind: "result", result: patch({ ...reply }, hash) };
        };
      };

      scenario("[send status PENDING] polls and resolves", async (env) => {
        withSend(env, (r) => ({ ...r, status: "PENDING" }));
        env.value(await env.call());
      });

      scenario("[send status DUPLICATE] polls and resolves with the same txid", async (env) => {
        withSend(env, (r) => ({ ...r, status: "DUPLICATE" }));
        const v = env.value(await env.call());
        assert.equal(env.chain.sendRequests.length, 1);
        assert.equal(v.txid, env.chain.sentHashes()[0]);
      });

      scenario("[send status TRY_AGAIN_LATER with the matching hash] transaction_rejected, no poll, one send", async (env) => {
        withSend(env, (r, hash) => ({ status: "TRY_AGAIN_LATER", hash, latestLedger: 1 }), false);
        const s = await env.call();
        env.expect(s, { code: "transaction_rejected", txid: "last", detail: "TRY_AGAIN_LATER", sends: 1 });
        assert.equal(env.chain.count("getTransaction"), 0);
      });

      scenario("[send status TRY_AGAIN_LATER without a hash] ambiguous: polls to the deadline, transaction_not_confirmed with the txid", async (env) => {
        withSend(env, () => ({ status: "TRY_AGAIN_LATER", latestLedger: 1 }), false);
        env.expect(await env.call(SHORT), { code: "transaction_not_confirmed", txid: "last", detail: "NOT_FOUND", sends: 1 });
        assert.ok(env.chain.count("getTransaction") >= 1);
      });

      for (const code of ["txBadSeq", "txInsufficientBalance", "txTooLate", "txBadAuth", "txInsufficientFee"]) {
        scenario(`[send ERROR with readable result ${code}] transaction_rejected with that code and the txid, no poll`, async (env) => {
          withSend(env, (r, hash) => ({ status: "ERROR", hash, latestLedger: 1, errorResultXdr: txResultXdr(code) }), false);
          env.expect(await env.call(), { code: "transaction_rejected", txid: "last", detail: code, sends: 1 });
          assert.equal(env.chain.count("getTransaction"), 0);
        });
      }

      scenario("[send ERROR with unreadable result XDR, matching hash] transaction_rejected detail ERROR", async (env) => {
        withSend(env, (r, hash) => ({ status: "ERROR", hash, errorResultXdr: "!!notxdr!!" }), false);
        env.expect(await env.call(), { code: "transaction_rejected", txid: "last", detail: "ERROR", sends: 1 });
      });

      scenario("[send ERROR without result XDR, matching hash] transaction_rejected detail ERROR", async (env) => {
        withSend(env, (r, hash) => ({ status: "ERROR", hash }), false);
        env.expect(await env.call(), { code: "transaction_rejected", txid: "last", detail: "ERROR", sends: 1 });
      });

      scenario("[send ERROR for a different hash] not a definitive rejection of this transaction: polls, transaction_not_confirmed", async (env) => {
        withSend(env, () => ({ status: "ERROR", hash: "ab".repeat(32), errorResultXdr: txResultXdr("txBadSeq") }), false);
        env.expect(await env.call(SHORT), { code: "transaction_not_confirmed", txid: "last", detail: "NOT_FOUND", sends: 1 });
      });

      scenario("[send ERROR without a hash] polls, transaction_not_confirmed", async (env) => {
        withSend(env, () => ({ status: "ERROR", errorResultXdr: txResultXdr("txBadSeq") }), false);
        env.expect(await env.call(SHORT), { code: "transaction_not_confirmed", txid: "last", detail: "NOT_FOUND", sends: 1 });
      });

      scenario("[send ERROR that carries a success result, node did accept] polls and resolves with the real success", async (env) => {
        withSend(env, (r, hash) => ({ ...r, status: "ERROR", hash, errorResultXdr: txResultXdr("txSuccess") }));
        env.value(await env.call());
        assert.equal(env.chain.sendRequests.length, 1);
      });

      scenario("[send ERROR that carries a success result, node did not accept] transaction_not_confirmed, no resend", async (env) => {
        withSend(env, (r, hash) => ({ status: "ERROR", hash, errorResultXdr: txResultXdr("txSuccess") }), false);
        env.expect(await env.call(SHORT), { code: "transaction_not_confirmed", txid: "last", sends: 1 });
      });

      for (const status of ["WAT", 7, null, undefined]) {
        scenario(`[send with unknown status ${JSON.stringify(status) ?? "missing"}] polls; resolves with what the chain did`, async (env) => {
          withSend(env, (r) => ({ ...r, status }));
          env.value(await env.call());
          assert.equal(env.chain.sendRequests.length, 1);
        });
      }

      scenario("[send reply is a result with no fields] polls; transaction_not_confirmed when the node never had it", async (env) => {
        withSend(env, () => ({}), false);
        env.expect(await env.call(SHORT), { code: "transaction_not_confirmed", txid: "last", sends: 1 });
      });

      scenario("[send reply result is null] transaction_not_confirmed with the txid", async (env) => {
        env.chain.hook = ({ method, next }) => {
          if (method === "sendTransaction") {
            next();
            return { kind: "result", result: null };
          }
        };
        env.expect(await env.call(SHORT), { code: "transaction_not_confirmed", txid: "last", sends: 1 });
      });
    });

    // -------------------------------------------------------------------------------------------------------------
    describe("getTransaction answers", () => {
      const patchPoll = (env: Env, patch: (reply: Fields, n: number) => Fields) => {
        env.chain.hook = ({ method, next, n }) => {
          if (method !== "getTransaction") return;
          return { kind: "result", result: patch(next(), n) };
        };
      };

      scenario("[getTransaction NOT_FOUND for 3 polls, then SUCCESS] resolves", async (env) => {
        patchPoll(env, (r, n) => (n <= 3 ? { status: "NOT_FOUND", latestLedger: r.latestLedger } : r));
        const v = env.value(await env.call());
        assert.ok(env.chain.count("getTransaction") >= 4);
        assert.ok(v.txid);
      });

      scenario("[getTransaction NOT_FOUND until 20 s after sending, inside the 180 s window] still resolves", async (env) => {
        env.chain.plan = [{ kind: "success", delay: 20_000 }];
        env.value(await env.call());
      });

      scenario("[getTransaction NOT_FOUND until after the window] transaction_not_confirmed NOT_FOUND with the txid, ~maxTime+10 s, one send", async (env) => {
        env.chain.plan = [{ kind: "drop" }];
        const s = await env.call(SHORT);
        env.expect(s, { code: "transaction_not_confirmed", txid: "last", detail: "NOT_FOUND", sends: 1, ms: [14_000, 19_000] });
        assert.equal(env.chain.count("sendTransaction"), 1);
      });

      scenario("[transaction lands inside its window but the RPC indexes it only after the poll deadline] transaction_not_confirmed, txid IS the landed transaction", async (env) => {
        env.chain.plan = [{ kind: "success", delay: 1000, visibleDelay: 60_000 }];
        const s = await env.call(SHORT);
        const err = env.expect(s, { code: "transaction_not_confirmed", txid: "last", detail: "NOT_FOUND", sends: 1 });
        env.chain.tick();
        assert.equal(env.chain.txs.get(String(err.txid))?.state, "success", "the txid names a transaction that did land (verify by txid, as documented)");
        assert.equal(env.chain.chargedIds.size, 2);
      });

      scenario("[getTransaction SUCCESS with an unreadable resultXdr but a valid ProcessResult in the meta] resolves (a success needs a return value)", async (env) => {
        patchPoll(env, (r) => ({ ...r, resultXdr: "garbage!" }));
        env.value(await env.call());
      });

      scenario("[getTransaction SUCCESS without resultMetaXdr] unexpected_response with the txid", async (env) => {
        patchPoll(env, (r) => without(r, "resultMetaXdr"));
        env.expect(await env.call(), { code: "unexpected_response", txid: "last", detail: /metadata/, sends: 1 });
      });

      scenario("[getTransaction SUCCESS with unreadable meta] unexpected_response with the txid", async (env) => {
        patchPoll(env, (r) => ({ ...r, resultMetaXdr: "AAAA" }));
        env.expect(await env.call(), { code: "unexpected_response", txid: "last", sends: 1 });
      });

      scenario("[getTransaction SUCCESS whose return value is void] unexpected_response with the txid", async (env) => {
        patchPoll(env, (r) => ({ ...r, resultMetaXdr: metaXdr(null) }));
        env.expect(await env.call(), { code: "unexpected_response", txid: "last", sends: 1 });
      });

      scenario("[getTransaction SUCCESS whose return value is a map of i32 instead of u32] unexpected_response with the txid", async (env) => {
        patchPoll(env, (r) => ({
          ...r,
          resultMetaXdr: metaXdr(
            StellarSdk.nativeToScVal({ charged: 1, failed: 0, skipped: 0, total: 1 }, { type: { charged: ["symbol", "i32"], failed: ["symbol", "u32"], skipped: ["symbol", "u32"], total: ["symbol", "u32"] } })
          ),
        }));
        env.expect(await env.call(), { code: "unexpected_response", txid: "last", sends: 1 });
      });

      scenario("[getTransaction SUCCESS whose map misses a field] unexpected_response with the txid", async (env) => {
        patchPoll(env, (r) => ({
          ...r,
          resultMetaXdr: metaXdr(StellarSdk.nativeToScVal({ charged: 1 }, { type: { charged: ["symbol", "u32"] } })),
        }));
        env.expect(await env.call(), { code: "unexpected_response", txid: "last", sends: 1 });
      });

      for (const ledger of [undefined, 0, -3, "101", 4294967296, 1.5]) {
        scenario(`[getTransaction SUCCESS with ledger ${JSON.stringify(ledger) ?? "missing"}] unexpected_response with the txid`, async (env) => {
          patchPoll(env, (r) => ({ ...r, ledger }));
          env.expect(await env.call(), { code: "unexpected_response", txid: "last", detail: /ledger/i, sends: 1 });
        });
      }

      scenario("[getTransaction SUCCESS status but the result XDR says txFailed] contradiction: transaction_not_confirmed, not a success, not retried", async (env) => {
        patchPoll(env, (r) => ({ ...r, resultXdr: txResultXdr("txFailed", "Trapped") }));
        env.expect(await env.call(SHORT), { code: "transaction_not_confirmed", txid: "last", detail: /SUCCESS status with a failed transaction result/, sends: 1 });
      });

      scenario("[getTransaction FAILED status but the result XDR says txSuccess] contradiction: transaction_not_confirmed, not retried", async (env) => {
        env.chain.plan = [{ kind: "fail" }];
        patchPoll(env, (r) => ({ ...r, resultXdr: txResultXdr("txSuccess") }));
        env.expect(await env.call(SHORT), { code: "transaction_not_confirmed", txid: "last", detail: /FAILED status with a successful transaction result/, sends: 1 });
      });

      scenario("[getTransaction FAILED but its metadata holds a ProcessResult map] contradiction: transaction_not_confirmed, not retried", async (env) => {
        env.chain.plan = [{ kind: "fail", metaMap: true }];
        env.expect(await env.call(SHORT), { code: "transaction_not_confirmed", txid: "last", detail: /FAILED status with a contract return value/, sends: 1 });
      });

      scenario("[getTransaction answers for a different transaction hash] never taken as the outcome: transaction_not_confirmed", async (env) => {
        patchPoll(env, (r) => ({ ...r, txHash: "cd".repeat(32) }));
        env.expect(await env.call(SHORT), { code: "transaction_not_confirmed", txid: "last", detail: /did not match/, sends: 1 });
      });

      scenario("[getTransaction answers without any hash or envelope] never taken as the outcome: transaction_not_confirmed", async (env) => {
        patchPoll(env, (r) => without(r, "txHash", "envelopeXdr"));
        env.expect(await env.call(SHORT), { code: "transaction_not_confirmed", txid: "last", detail: /did not match/, sends: 1 });
      });

      scenario("[getTransaction answers without a hash but with the sent envelope] taken as the outcome", async (env) => {
        patchPoll(env, (r) => without(r, "txHash"));
        const v = env.value(await env.call(SHORT));
        assert.equal(typeof v.txid, "string");
      });

      scenario("[getTransaction result is null on every poll] transaction_not_confirmed with the txid", async (env) => {
        env.chain.hook = ({ method, next }) => {
          if (method === "getTransaction") {
            next();
            return { kind: "result", result: null };
          }
        };
        env.expect(await env.call(SHORT), { code: "transaction_not_confirmed", txid: "last", detail: /no result/, sends: 1 });
      });

      scenario("[getTransaction status PENDING-like garbage] keeps polling until the deadline", async (env) => {
        patchPoll(env, (r) => ({ ...r, status: "PENDING" }));
        env.expect(await env.call(SHORT), { code: "transaction_not_confirmed", txid: "last", detail: "PENDING", sends: 1 });
      });

      scenario("[getTransaction FAILED with a readable trapped result, retry:false] transaction_failed with the txid, one send", async (env) => {
        env.chain.plan = [{ kind: "fail" }];
        const s = await env.call({ retry: false });
        env.expect(s, { code: "transaction_failed", txid: "last", detail: "txFailed: invokeHostFunctionTrapped", sends: 1 });
      });

      scenario("[getTransaction FAILED with an unreadable result] transaction_failed 'unreadable transaction result', no retry", async (env) => {
        env.chain.plan = [{ kind: "fail", resultXdr: "garbage" }];
        env.expect(await env.call(), { code: "transaction_failed", txid: "last", detail: "unreadable transaction result", sends: 1 });
      });

      scenario("[getTransaction FAILED without a result] transaction_failed 'unreadable transaction result', no retry", async (env) => {
        env.chain.plan = [{ kind: "fail", resultXdr: "missing" }];
        env.expect(await env.call(), { code: "transaction_failed", txid: "last", detail: "unreadable transaction result", sends: 1 });
      });

      scenario("[getTransaction FAILED with txBadSeq (not a contract failure)] transaction_failed txBadSeq, no retry", async (env) => {
        env.chain.plan = [{ kind: "fail", code: "txBadSeq" }];
        env.expect(await env.call(), { code: "transaction_failed", txid: "last", detail: "txBadSeq", sends: 1 });
      });

      for (const invoke of ["Malformed", "EntryArchived"]) {
        scenario(`[contract call fails with invokeHostFunction${invoke}] not retryable: transaction_failed, one send`, async (env) => {
          env.chain.plan = [{ kind: "fail", invoke }];
          env.expect(await env.call(), { code: "transaction_failed", txid: "last", detail: `txFailed: invokeHostFunction${invoke}`, sends: 1 });
        });
      }
    });

    // -------------------------------------------------------------------------------------------------------------
    describe("on-chain failure and the single retry", () => {
      for (const invoke of ["Trapped", "ResourceLimitExceeded", "InsufficientRefundableFee"]) {
        scenario(`[invokeHostFunction${invoke} on chain, then the retry succeeds] result with firstAttempt; second tx = next sequence, same window; charged once`, async (env) => {
          env.chain.plan = [{ kind: "fail", invoke }, { kind: "success" }];
          // A renewal fell due in between: the retry's simulation reserves more (after a resource limit failure, a
          // retry that reserves no more isn't sent).
          env.chain.simInstructions = (n) => (n >= 2 ? 2_500_000 : 2_000_000);
          const v = env.value(await env.call());
          const [first, second] = env.chain.order;
          assert.equal(env.chain.sendRequests.length, 2);
          assert.deepEqual(v.firstAttempt, { txid: first.hash, detail: `txFailed: invokeHostFunction${invoke}` });
          assert.equal(v.txid, second.hash);
          assert.equal(second.seq, first.seq + 1n);
          assert.equal(second.maxTime, first.maxTime, "the retry shares the first attempt's validity window");
          assert.equal(env.chain.chargedIds.size, 2);
          assert.equal(env.chain.doubleCharges, 0);
          // fee: first 1.5x; the retry 1.5x, or 3x after InsufficientRefundableFee
          assert.equal(first.tx.fee, "101500");
          assert.equal(second.tx.fee, invoke === "InsufficientRefundableFee" ? "103000" : "101500");
          assert.equal(env.chain.count("simulateTransaction"), 2, "the retry re-simulates");
        });
      }

      scenario("[on-chain failure twice] transaction_failed for the retry's txid with firstAttempt; exactly two sends, never a third", async (env) => {
        env.chain.plan = [{ kind: "fail" }, { kind: "fail", invoke: "ResourceLimitExceeded" }];
        const s = await env.call();
        const err = env.expect(s, { code: "transaction_failed", txid: "last", first: "first", detail: "txFailed: invokeHostFunctionResourceLimitExceeded", sends: 2 });
        assert.notEqual(err.txid, err.firstAttempt?.txid);
        assert.equal(err.firstAttempt?.detail, "txFailed: invokeHostFunctionTrapped");
        assert.equal(env.chain.chargedIds.size, 0, "nobody is charged");
      });

      scenario("[invokeHostFunctionResourceLimitExceeded, the retry's simulation reserves the same] transaction_failed for the first txid, retry prepared but not sent", async (env) => {
        env.chain.plan = [{ kind: "fail", invoke: "ResourceLimitExceeded" }, { kind: "success" }];
        env.chain.simInstructions = () => 2_000_000;
        env.expect(await env.call(), { code: "transaction_failed", txid: "first", detail: "txFailed: invokeHostFunctionResourceLimitExceeded", sends: 1 });
        assert.equal(env.chain.count("simulateTransaction"), 2, "the retry was simulated");
        assert.equal(env.chain.chargedIds.size, 0);
      });

      scenario("[on-chain failure with retry:false] transaction_failed for the first txid, no firstAttempt, one send", async (env) => {
        env.chain.plan = [{ kind: "fail" }, { kind: "success" }];
        env.expect(await env.call({ retry: false }), { code: "transaction_failed", txid: "first", sends: 1 });
        assert.equal(env.chain.count("simulateTransaction"), 1);
      });

      scenario("[on-chain failure, validity window too short for a retry (60 s)] transaction_failed for the first txid, no retry sent", async (env) => {
        env.chain.plan = [{ kind: "fail" }, { kind: "success" }];
        env.expect(await env.call({ timeoutSecs: 60 }), { code: "transaction_failed", txid: "first", sends: 1 });
      });

      scenario("[first failure lands 80 s into a 180 s window: 100 s left] the retry still runs and succeeds", async (env) => {
        env.chain.plan = [{ kind: "fail", delay: 80_000 }, { kind: "success" }];
        const v = env.value(await env.call());
        assert.equal(v.firstAttempt?.txid, env.chain.order[0].hash);
      });

      scenario("[first failure lands 100 s into a 180 s window: 80 s left] no retry is sent; transaction_failed for the first txid", async (env) => {
        env.chain.plan = [{ kind: "fail", delay: 100_000 }, { kind: "success" }];
        env.expect(await env.call(), { code: "transaction_failed", txid: "first", sends: 1 });
      });

      scenario("[first transaction is late (lands as failed 60 s in), retry sent only after that] one retry, charged once", async (env) => {
        env.chain.plan = [{ kind: "fail", delay: 60_000 }, { kind: "success" }];
        const v = env.value(await env.call());
        const [first, second] = env.chain.order;
        assert.ok(second.landAt >= first.landAt, "the retry was sent only after the first had landed");
        assert.equal(v.txid, second.hash);
      });

      scenario("[window runs out while the retry is being prepared (retry sim is slow)] transaction_failed for the first txid; retry not sent", async (env) => {
        env.chain.plan = [{ kind: "fail", delay: 70_000 }, { kind: "success" }];
        env.chain.hook = ({ method, n, next }) => (method === "simulateTransaction" && n === 2 ? { kind: "delay", ms: 12_000, then: { kind: "result", result: next() } } : undefined);
        // 70 s + 12 s into the 180 s window: 98 s left at the check before the retry (>= 90) but < 90 right before sending would need more;
        // the check is just before sending, so slow it enough: use the account reload as well.
        const s = await env.call({ timeoutSecs: 170 });
        // 170 - 70 = 100 s left after the failure; the 12 s delay leaves 88 s: below the 90 s minimum.
        env.expect(s, { code: "transaction_failed", txid: "first", sends: 1 });
      });

      scenario("[retry simulation fails with a contract error] simulation_failed with firstAttempt, retry not sent", async (env) => {
        env.chain.plan = [{ kind: "fail" }];
        env.chain.hook = ({ method, n, chain }) => {
          if (method === "simulateTransaction" && n === 2) chain.simError = "Error(Contract, #12)";
        };
        env.expect(await env.call(), { code: "simulation_failed", txid: "none", first: "first", contract: [12, "ServiceNotActive"], sends: 1 });
      });

      scenario("[retry finds contract state archived] state_archived with firstAttempt, retry not sent", async (env) => {
        env.chain.plan = [{ kind: "fail" }];
        env.chain.hook = ({ method, n, chain }) => {
          if (method === "simulateTransaction" && n === 2) chain.simRestore = true;
        };
        env.expect(await env.call(), { code: "state_archived", txid: "none", first: "first", sends: 1 });
      });

      scenario("[merchant account vanished before the retry] account_not_found with firstAttempt", async (env) => {
        env.chain.plan = [{ kind: "fail" }];
        env.chain.hook = ({ method, n, chain }) => {
          if (method === "getLedgerEntries" && n === 2) chain.accountMissing = "null";
        };
        env.expect(await env.call(), { code: "account_not_found", txid: "none", first: "first", sends: 1 });
      });

      for (const method of ["getLedgerEntries", "simulateTransaction"] as const) {
        scenario(`[HTTP 503 on the retry's ${method}] rpc_error with firstAttempt, no txid, retry not sent`, async (env) => {
          env.chain.plan = [{ kind: "fail" }];
          let seen = 0;
          env.chain.hook = ({ method: m, chain }) => {
            if (m === "getLedgerEntries" || m === "simulateTransaction") {
              if (chain.sendRequests.length >= 1 && m === method && ++seen >= 1) return { kind: "status", code: 503 };
            }
          };
          env.expect(await env.call(), { code: "rpc_error", txid: "none", first: "first", detail: new RegExp(`${method}: .*503`), sends: 1 });
        });
      }

      scenario("[retry fee over the transaction maximum] fee_too_high with firstAttempt, retry not sent", async (env) => {
        env.chain.plan = [{ kind: "fail" }];
        env.chain.minResourceFee = (n) => (n === 1 ? "1000" : "2863244864");
        env.expect(await env.call(), { code: "fee_too_high", txid: "none", first: "first", sends: 1 });
      });

      scenario("[retry after InsufficientRefundableFee: 3x margin is cut to the maximum a transaction can carry]", async (env) => {
        env.chain.plan = [{ kind: "fail", invoke: "InsufficientRefundableFee" }, { kind: "success" }];
        env.chain.minResourceFee = "2000000000"; // 1.5x = 3.0e9 fits, 3x = 6.0e9 does not
        const v = env.value(await env.call());
        assert.equal(env.chain.txs.get(v.txid)!.tx.fee, String(U32_MAX));
        assert.equal(env.chain.order[0].tx.fee, String(100000 + 3_000_000_000));
      });

      scenario("[retry send gets HTTP 503, though the node accepted it] transaction_not_confirmed for the RETRY's txid with firstAttempt", async (env) => {
        env.chain.plan = [{ kind: "fail" }, { kind: "success" }];
        env.chain.hook = ({ method, next, chain }) => {
          if (method === "sendTransaction" && chain.sendRequests.length === 2) {
            next();
            return { kind: "status", code: 503 };
          }
        };
        const err = env.expect(await env.call(), { code: "transaction_not_confirmed", txid: "last", first: "first", sends: 2 });
        assert.notEqual(err.txid, err.firstAttempt?.txid);
        env.chain.tick();
        assert.equal(env.chain.txs.get(String(err.txid))?.state, "success", "the named retry txid is the one that landed");
      });

      scenario("[retry send is rejected: ERROR txInsufficientBalance] transaction_rejected for the retry's txid with firstAttempt", async (env) => {
        env.chain.plan = [{ kind: "fail" }];
        env.chain.hook = ({ method, chain }) => {
          if (method === "sendTransaction" && chain.sendRequests.length === 2) chain.balance = 0n;
        };
        env.expect(await env.call(), { code: "transaction_rejected", txid: "last", first: "first", detail: "txInsufficientBalance", sends: 2 });
      });

      scenario("[retry is NOT_FOUND until the deadline] transaction_not_confirmed for the retry's txid with firstAttempt", async (env) => {
        env.chain.plan = [{ kind: "fail" }, { kind: "drop" }];
        const s = await env.call();
        env.expect(s, { code: "transaction_not_confirmed", txid: "last", first: "first", detail: "NOT_FOUND", sends: 2 });
      });

      scenario("[retry's getTransaction contradicts itself] transaction_not_confirmed for the retry's txid with firstAttempt", async (env) => {
        env.chain.plan = [{ kind: "fail" }, { kind: "success" }];
        env.chain.hook = ({ method, next, chain }) => {
          if (method === "getTransaction" && chain.sendRequests.length === 2) {
            return { kind: "result", result: { ...next(), resultXdr: txResultXdr("txFailed") } };
          }
        };
        env.expect(await env.call(), { code: "transaction_not_confirmed", txid: "last", first: "first", sends: 2 });
      });

      scenario("[retry succeeds but its result is unreadable] unexpected_response with the retry's txid and firstAttempt", async (env) => {
        env.chain.plan = [{ kind: "fail" }, { kind: "success" }];
        env.chain.hook = ({ method, next, chain }) => {
          if (method === "getTransaction" && chain.sendRequests.length === 2) {
            return { kind: "result", result: { ...next(), resultMetaXdr: metaXdr(null) } };
          }
        };
        env.expect(await env.call(), { code: "unexpected_response", txid: "last", first: "first", sends: 2 });
      });

      scenario("[RPC still reports the old account sequence after the failure (stale)] the retry builds on first+1 and lands", async (env) => {
        env.chain.plan = [{ kind: "fail" }, { kind: "success" }];
        env.chain.staleSeq = 41n; // never advances in the RPC's account view
        const v = env.value(await env.call());
        const [first, second] = env.chain.order;
        assert.equal(second.seq, first.seq + 1n);
        assert.equal(v.txid, second.hash);
      });

      scenario("[another transaction used the next sequence in between and the RPC's account view is stale] retry is rejected txBadSeq with firstAttempt, one retry only", async (env) => {
        env.chain.plan = [{ kind: "fail" }, { kind: "success" }];
        env.chain.staleSeq = 41n;
        env.chain.hook = ({ method, n, chain }) => {
          // An A2U payment from the same wallet lands right after the first transaction (before the retry's reload).
          if (method === "getLedgerEntries" && n === 2) chain.seq = 43n;
        };
        env.expect(await env.call(), { code: "transaction_rejected", txid: "last", first: "first", detail: "txBadSeq", sends: 2 });
      });

      scenario("[another transaction used the next sequence in between, RPC account view fresh] the retry uses the fresh sequence and lands", async (env) => {
        env.chain.plan = [{ kind: "fail" }, { kind: "success" }];
        env.chain.hook = ({ method, n, chain }) => {
          if (method === "getLedgerEntries" && n === 2) chain.seq = 43n;
        };
        const v = env.value(await env.call());
        assert.equal(env.chain.txs.get(v.txid)!.seq, 44n);
      });

      scenario("[RPC behind the failed ledger for 2 simulations, then catches up] the retry waits, then lands", async (env) => {
        env.chain.plan = [{ kind: "fail" }, { kind: "success" }];
        env.chain.simLedger = (n, chain) => (n === 2 || n === 3 ? chain.ledger - 5 : chain.ledger);
        const v = env.value(await env.call());
        assert.equal(env.chain.count("simulateTransaction"), 4);
        assert.equal(v.firstAttempt?.txid, env.chain.order[0].hash);
      });

      scenario("[RPC stays behind the failed ledger] rpc_error 'did not reach ledger' with firstAttempt after ~15 s, retry not sent", async (env) => {
        env.chain.plan = [{ kind: "fail" }, { kind: "success" }];
        env.chain.simLedger = (n, chain) => (n >= 2 ? chain.ledger - 5 : chain.ledger);
        const s = await env.call();
        env.expect(s, { code: "rpc_error", txid: "none", first: "first", detail: /did not reach ledger/, sends: 1 });
        const failureAt = env.chain.log.find((l) => l.method === "getTransaction")!.at;
        assert.ok(s.ms < 40_000 + (Date.now() - failureAt) * 0, "bounded");
        const retrySimAt = env.chain.log.filter((l) => l.method === "simulateTransaction")[1].at;
        const last = env.chain.log.at(-1)!.at;
        assert.ok(last - retrySimAt <= 16_500, `the wait for the ledger took ${last - retrySimAt} virtual ms, expected <= 15 s`);
      });

      scenario("[retry simulation hangs] bounded by the 15 s ledger wait, not the 30 s request timeout: rpc_error with firstAttempt", async (env) => {
        env.chain.plan = [{ kind: "fail" }, { kind: "success" }];
        env.chain.hook = ({ method, n }) => (method === "simulateTransaction" && n >= 2 ? { kind: "silent" } : undefined);
        const s = await env.call();
        env.expect(s, { code: "rpc_error", txid: "none", first: "first", sends: 1 });
        const retrySimAt = env.chain.log.filter((l) => l.method === "simulateTransaction")[1].at;
        assert.ok(Date.now() - retrySimAt <= 17_000, `returned ${Date.now() - retrySimAt} virtual ms after the retry started`);
      });

      scenario("[retry simulation reports no readable latestLedger] unexpected_response with firstAttempt", async (env) => {
        env.chain.plan = [{ kind: "fail" }];
        env.chain.simLedger = (n, chain) => (n >= 2 ? "omit" : chain.ledger);
        env.expect(await env.call(), { code: "unexpected_response", txid: "none", first: "first", sends: 1 });
      });

      scenario("[failed transaction has no readable ledger] not retried (the retry could not wait for that ledger): transaction_failed", async (env) => {
        env.chain.plan = [{ kind: "fail", noLedger: true }, { kind: "success" }];
        env.expect(await env.call(), { code: "transaction_failed", txid: "first", sends: 1 });
      });

      scenario("[first fails by trap, retry fails by txBadSeq-style on-chain result code] transaction_failed with the retry txid", async (env) => {
        env.chain.plan = [{ kind: "fail" }, { kind: "fail", code: "txBadSeq" }];
        env.expect(await env.call(), { code: "transaction_failed", txid: "last", first: "first", detail: "txBadSeq", sends: 2 });
      });
    });

    // -------------------------------------------------------------------------------------------------------------
    describe("the footprint guard", () => {
      const guardSetup = (env: Env) => {
        const c = env.chain;
        c.dueIds = new Set([1, 2]);
        c.simFailed = 1;
        c.simRo = [accountKey(subscriber), dataKey("SubReservedAmount", 290), dataKey("Service", 557), instanceKey(), instanceKey(TOKEN)];
        c.simRw = [accountKey(env.merchant), dataKey("Sub", 290), dataKey("Allowance", 1, TOKEN, xdr.ContractDataDurability.temporary())];
      };
      const footprintOf = (rec: Rec) => {
        const data = rec.tx.toEnvelope().v1().tx().ext().sorobanData();
        return { ro: data.resources().footprint().readOnly(), rw: data.resources().footprint().readWrite(), resources: data.resources() };
      };

      scenario("[footprintGuard on, simulation counts a failed charge] the first transaction is widened and lands", async (env) => {
        guardSetup(env);
        const v = env.value(await env.call());
        const fp = footprintOf(env.chain.txs.get(v.txid)!);
        assert.equal(fp.rw.length, 3 + 3, "account, SubReservedAmount and Service promoted to read-write");
        assert.equal(fp.ro.length, 2, "contract instances stay read-only");
        assert.ok(env.chain.count("getLedgerEntries") >= 2, "guard read the entries and the network settings");
        assert.ok(Number(env.chain.txs.get(v.txid)!.tx.fee) > 100000 + 1500);
      });

      scenario("[footprintGuard off] no extra getLedgerEntries, footprint sent as simulated", async (env) => {
        guardSetup(env);
        const v = env.value(await env.call({ footprintGuard: false }));
        assert.equal(env.chain.count("getLedgerEntries"), 1);
        assert.equal(footprintOf(env.chain.txs.get(v.txid)!).rw.length, 3);
      });

      scenario("[footprintGuard on but no failed charge simulated] no extra requests", async (env) => {
        guardSetup(env);
        env.chain.simFailed = 0;
        env.value(await env.call());
        assert.equal(env.chain.count("getLedgerEntries"), 1);
      });

      for (const [fault, action] of Object.entries({ ...FAULTS, "HTTP 500": { kind: "status", code: 500 } as Action })) {
        if (fault === "huge valid JSON body (8 MB)") continue;
        const slow = HANGS.has(fault);
        scenario(`[guard's getLedgerEntries: ${fault}] first attempt is sent as simulated and succeeds${slow ? " (after the 30 s request timeout)" : ""}`, async (env) => {
          guardSetup(env);
          env.chain.hook = ({ method, n }) => (method === "getLedgerEntries" && n >= 2 ? action : undefined);
          const v = env.value(await env.call());
          assert.equal(footprintOf(env.chain.txs.get(v.txid)!).rw.length, 3, "sent as simulated");
          assert.match(String(v.footprintGuardError), /^(rpc_error|unexpected_response): /, "the result says the guard failed");
        });
      }

      scenario("[guard gets an entry for a key it did not ask for] sent as simulated, still succeeds", async (env) => {
        guardSetup(env);
        env.chain.hook = ({ method, n, next }) => {
          if (method === "getLedgerEntries" && n >= 2) {
            const r = next();
            const stray = dataKey("Stray", 1);
            return { kind: "result", result: { ...r, entries: [...(r.entries as Entry[]), { key: stray.toXDR("base64"), xdr: env.chain.entryFor(stray)!.toXDR("base64") }] } };
          }
        };
        const v = env.value(await env.call());
        assert.equal(footprintOf(env.chain.txs.get(v.txid)!).rw.length, 3);
      });

      scenario("[guard reply: entries is not a list] sent as simulated, still succeeds", async (env) => {
        guardSetup(env);
        env.chain.hook = ({ method, n, next }) => (method === "getLedgerEntries" && n >= 2 ? { kind: "result", result: { ...next(), entries: "nope" } } : undefined);
        env.value(await env.call());
      });

      const hostile: Record<string, (c: Chain) => void> = {
        "network settings missing": (c) => (c.config = null),
        "per-transaction instruction limit below the need": (c) => (c.config = { ...COSTS, txMaxInstructions: 1_000_000 }),
        "per-transaction write-byte limit below the need": (c) => (c.config = { ...COSTS, txMaxWriteBytes: 100 }),
        "per-transaction written-entry limit below the need": (c) => (c.config = { ...COSTS, txMaxWriteEntries: 3 }),
        "negative write fee": (c) => (c.config = { ...COSTS, feeWriteEntry: -5 }),
        "zero fees and limits": (c) =>
          (c.config = Object.fromEntries(Object.keys(COSTS).map((name) => [name, 0])) as Costs),
      };
      for (const [name, set] of Object.entries(hostile)) {
        scenario(`[hostile network settings: ${name}] the transaction is sent as simulated and lands`, async (env) => {
          guardSetup(env);
          set(env.chain);
          const v = env.value(await env.call());
          assert.equal(footprintOf(env.chain.txs.get(v.txid)!).rw.length, 3, "not widened");
          assert.match(String(v.footprintGuardError), /^fallback: /, "the result says the guard fell back");
        });
      }

      for (const [name, config] of Object.entries({
        "a write fee so large the fee overflows a transaction": { ...COSTS, feeWriteEntry: Number.MAX_SAFE_INTEGER },
        "an instruction fee that prices the widening above 1 Pi": { ...COSTS, feeRatePerInstructionsIncrement: 1_000_000 },
      })) {
        scenario(`[hostile network settings: ${name}] fee_too_high before signing, nothing sent`, async (env) => {
          guardSetup(env);
          env.chain.config = config;
          env.expect(await env.call(), { code: "fee_too_high", detail: /footprint guard would add .* Nothing was sent/, sends: 0 });
        });
      }

      scenario("[widened first attempt fails with invokeHostFunctionResourceLimitExceeded] not retried: the retry would reserve by the same formula", async (env) => {
        guardSetup(env);
        env.chain.plan = [{ kind: "fail", invoke: "ResourceLimitExceeded" }, { kind: "success" }];
        env.expect(await env.call(), { code: "transaction_failed", txid: "first", detail: "txFailed: invokeHostFunctionResourceLimitExceeded", sends: 1 });
        assert.equal(footprintOf(env.chain.order[0]).rw.length, 6, "the first attempt was widened");
        assert.equal(env.chain.count("simulateTransaction"), 1, "no retry was prepared");
      });

      scenario("[hostile network settings: a setting entry of the wrong type] sent as simulated (first attempt), still succeeds", async (env) => {
        guardSetup(env);
        env.chain.hook = ({ method, n, next }) => {
          if (method === "getLedgerEntries" && n >= 2) {
            const r = next();
            // return the compute setting's slot with a ledger-cost entry
            const entries = (r.entries as Entry[]).map((e) => {
              const key = xdr.LedgerKey.fromXDR(e.key, "base64");
              if (key.switch().name === "configSetting" && key.configSetting().configSettingId().name === "configSettingContractComputeV0") {
                return { ...e, xdr: costEntries(COSTS)[1].toXDR("base64") };
              }
              return e;
            });
            return { kind: "result", result: { ...r, entries } };
          }
        };
        env.value(await env.call());
      });

      scenario("[guard on the retry: its getLedgerEntries answers HTTP 500] rpc_error with firstAttempt, retry not sent", async (env) => {
        guardSetup(env);
        env.chain.plan = [{ kind: "fail" }, { kind: "success" }];
        env.chain.hook = ({ method, n }) => (method === "getLedgerEntries" && n >= 3 ? { kind: "status", code: 500 } : undefined);
        // getLedgerEntries: #1 account, #2 guard (first attempt), #3 retry account reload -> fails there
        env.expect(await env.call(), { code: "rpc_error", txid: "none", first: "first", sends: 1 });
      });

      scenario("[guard on the retry: its settings read answers garbage] unexpected_response with firstAttempt, retry not sent", async (env) => {
        guardSetup(env);
        env.chain.plan = [{ kind: "fail" }, { kind: "success" }];
        env.chain.hook = ({ method, n, next }) => {
          if (method === "getLedgerEntries" && n === 4) return { kind: "result", result: { ...next(), entries: "nope" } };
        };
        env.expect(await env.call(), { code: "unexpected_response", txid: "none", first: "first", sends: 1 });
      });

      scenario("[first attempt touched an entry outside its footprint, retry simulates no failed charge] the retry is widened anyway", async (env) => {
        guardSetup(env);
        env.chain.simFailed = 0;
        env.chain.plan = [{ kind: "fail", footprint: true }, { kind: "success" }];
        const v = env.value(await env.call());
        assert.equal(footprintOf(env.chain.order[0]).rw.length, 3, "first sent as simulated (no failed charge)");
        assert.equal(footprintOf(env.chain.txs.get(v.txid)!).rw.length, 6, "retry widened");
      });

      scenario("[first attempt trapped without a footprint diagnostic, no failed charge simulated] the retry is not widened", async (env) => {
        guardSetup(env);
        env.chain.simFailed = 0;
        env.chain.plan = [{ kind: "fail" }, { kind: "success" }];
        const v = env.value(await env.call());
        assert.equal(footprintOf(env.chain.txs.get(v.txid)!).rw.length, 3);
      });

      scenario("[footprintGuard off, first attempt trapped on a footprint error] not retried: an unwidened retry would trap the same way", async (env) => {
        guardSetup(env);
        env.chain.simFailed = 0;
        env.chain.plan = [{ kind: "fail", footprint: true }, { kind: "success" }];
        env.expect(await env.call({ footprintGuard: false }), { code: "transaction_failed", txid: "first", detail: "txFailed: invokeHostFunctionTrapped", sends: 1 });
        assert.equal(env.chain.count("simulateTransaction"), 1, "no retry was prepared");
        assert.equal(env.chain.count("getLedgerEntries"), 1);
      });

      // A one-subscriber batch whose only due charge fails in simulation (Pi RPC's stricter minimum balance) while
      // the chain lets it through. The SAC then also writes the merchant's account, which the simulation never read,
      // and, when the simulated failure was at the allowance step, the subscriber's account too.
      const oneFailedCharge = (env: Env, step: "balance" | "allowance") => {
        const c = env.chain;
        c.total = 1;
        c.dueIds = new Set([1]);
        c.simFailed = 1;
        const shared = [dataKey("SubReservedAmount", 290), dataKey("Service", 557), instanceKey(), instanceKey(NATIVE_SAC)];
        if (step === "balance") {
          c.simRo = [accountKey(subscriber), ...shared];
          c.simRw = [dataKey("Sub", 290), sacAllowanceKey(subscriber)];
        } else {
          c.simRo = [...shared, sacAllowanceKey(subscriber)];
          c.simRw = [dataKey("Sub", 290)];
          c.simEvents = [chargeFailedEvent(subscriber)];
        }
        c.chargeWrites = [accountKey(env.merchant), accountKey(subscriber), sacAllowanceKey(subscriber), dataKey("Sub", 290)];
      };
      const hasKey = (keys: StellarSdk.xdr.LedgerKey[], key: StellarSdk.xdr.LedgerKey) =>
        keys.some((k) => k.toXDR("base64") === key.toXDR("base64"));

      for (const step of ["balance", "allowance"] as const) {
        scenario(`[one subscriber, its only charge failed in simulation at the ${step} step, the chain lets it through] the guard adds the accounts and the first attempt lands`, async (env) => {
          oneFailedCharge(env, step);
          const v = env.value(await env.call());
          assert.equal(env.chain.sentHashes().length, 1, "no retry");
          assert.equal(v.firstAttempt, undefined);
          assert.deepEqual(v.result, { charged: 1, failed: 0, skipped: 0, total: 1 });
          const fp = footprintOf(env.chain.txs.get(v.txid)!);
          assert.ok(hasKey(fp.rw, accountKey(env.merchant)), "merchant's account read-write");
          assert.ok(hasKey(fp.rw, accountKey(subscriber)), "subscriber's account read-write");
          assert.equal(fp.resources.diskReadBytes() > 432, true, "the added accounts' reads are reserved");
        });
      }

      scenario("[footprintGuard off, one subscriber, its only charge failed in simulation, the chain lets it through] traps on the footprint and isn't retried", async (env) => {
        oneFailedCharge(env, "balance");
        env.expect(await env.call({ footprintGuard: false }), { code: "transaction_failed", txid: "first", detail: "txFailed: invokeHostFunctionTrapped", sends: 1 });
        assert.equal(env.chain.count("simulateTransaction"), 1, "no retry was prepared");
        assert.equal(env.chain.chargedIds.size, 0, "nobody was charged");
      });

      // What the charge that the chain lets through uses on top of the simulation: on Pi Testnet a failed charge
      // simulated 288,000 instructions below a successful one, and a widened batch used 59,000 more than its
      // simulation; it writes every entry in chargeWrites at its current size.
      const realisticNeeds = (env: Env) => ({
        instructions: 2_000_000 + 288_000 + 59_000,
        writeBytes: 1000 + (env.chain.chargeWrites ?? []).reduce((sum, key) => sum + env.chain.entryFor(key)!.toXDR().length + 8, 0),
      });

      for (const step of ["balance", "allowance"] as const) {
        scenario(`[emulator enforces the resources the let-through charge uses (${step} step)] the guard's reservation is enough and the first attempt lands`, async (env) => {
          oneFailedCharge(env, step);
          env.chain.chargeNeeds = realisticNeeds(env);
          const v = env.value(await env.call());
          assert.equal(env.chain.sentHashes().length, 1);
          assert.deepEqual(v.result, { charged: 1, failed: 0, skipped: 0, total: 1 });
        });
      }

      scenario("[emulator: the let-through charge needs more instructions than the guard reserves] ResourceLimitExceeded, one fee, not retried", async (env) => {
        oneFailedCharge(env, "balance");
        // More than the simulation plus 600,000 per failed charge and 50,000 per added account.
        env.chain.chargeNeeds = { ...realisticNeeds(env), instructions: 2_000_000 + 600_000 + 50_000 + 1 };
        env.expect(await env.call(), { code: "transaction_failed", txid: "first", detail: "txFailed: invokeHostFunctionResourceLimitExceeded", sends: 1 });
        assert.equal(env.chain.count("simulateTransaction"), 1, "no retry was prepared");
        assert.equal(env.chain.chargedIds.size, 0, "nobody was charged");
      });

      scenario("[guard falls back (write-byte limit), the unwidened first attempt traps on the footprint] not retried, footprintGuardError names the fallback", async (env) => {
        oneFailedCharge(env, "balance");
        env.chain.config = { ...COSTS, txMaxWriteBytes: 100 };
        const err = env.expect(await env.call(), { code: "transaction_failed", txid: "first", detail: "txFailed: invokeHostFunctionTrapped", sends: 1 });
        assert.equal(err.footprintGuardError, "fallback: widened transaction exceeds txMaxWriteBytes");
        assert.equal(env.chain.count("simulateTransaction"), 1, "no retry was prepared");
        assert.equal(env.chain.chargedIds.size, 0, "nobody was charged");
      });

      scenario("[footprintGuard off, first attempt trapped with a diagnostic that isn't a footprint error] the retry is sent as simulated", async (env) => {
        guardSetup(env);
        env.chain.simFailed = 0;
        env.chain.plan = [{ kind: "fail", diagnostic: "escalating error to panic" }, { kind: "success" }];
        const v = env.value(await env.call({ footprintGuard: false }));
        assert.equal(footprintOf(env.chain.txs.get(v.txid)!).rw.length, 3);
        assert.equal(env.chain.count("getLedgerEntries"), 2);
      });

      scenario("[footprintGuard off, first attempt trapped and the RPC returns no diagnostic events] not retried: it may have been a footprint error", async (env) => {
        guardSetup(env);
        env.chain.simFailed = 0;
        env.chain.plan = [{ kind: "fail" }, { kind: "success" }];
        env.expect(await env.call({ footprintGuard: false }), { code: "transaction_failed", txid: "first", detail: "txFailed: invokeHostFunctionTrapped", sends: 1 });
        assert.equal(env.chain.count("simulateTransaction"), 1, "no retry was prepared");
      });

      scenario("[guard fell back on the first attempt, which trapped with no diagnostic events] not retried, footprintGuardError names the fallback", async (env) => {
        guardSetup(env);
        env.chain.config = { ...COSTS, txMaxWriteBytes: 100 };
        env.chain.plan = [{ kind: "fail" }, { kind: "success" }];
        const err = env.expect(await env.call(), { code: "transaction_failed", txid: "first", detail: "txFailed: invokeHostFunctionTrapped", sends: 1 });
        assert.equal(err.footprintGuardError, "fallback: widened transaction exceeds txMaxWriteBytes");
        assert.equal(env.chain.count("simulateTransaction"), 1, "no retry was prepared");
      });

      scenario("[guard on but not needed on the first attempt, trapped with no diagnostic events] still retried (the retry re-simulates)", async (env) => {
        guardSetup(env);
        env.chain.simFailed = 0;
        env.chain.plan = [{ kind: "fail" }, { kind: "success" }];
        const v = env.value(await env.call());
        assert.equal(v.firstAttempt?.detail, "txFailed: invokeHostFunctionTrapped");
      });

      scenario("[the retry's own guard falls back (written-entry limit)] the retry is sent as simulated and footprintGuardError names its fallback", async (env) => {
        guardSetup(env);
        env.chain.config = { ...COSTS, txMaxWriteEntries: 3 };
        // The first simulation counts no failed charge (no guard); the retry's counts one.
        env.chain.simFailed = 0;
        env.chain.plan = [{ kind: "fail", diagnostic: "escalating error to panic" }, { kind: "success" }];
        env.chain.hook = ({ method, chain }) => {
          if (method === "sendTransaction") chain.simFailed = 1;
        };
        const v = env.value(await env.call());
        assert.equal(env.chain.sentHashes().length, 2);
        assert.equal(footprintOf(env.chain.txs.get(v.txid)!).rw.length, 3, "the retry wasn't widened");
        assert.equal(v.footprintGuardError, "fallback: widened transaction exceeds txMaxWriteLedgerEntries");
        assert.equal(v.firstAttempt?.footprintGuardError, undefined, "the first attempt needed no guard");
      });
    });

    // -------------------------------------------------------------------------------------------------------------
    describe("late transactions, overlapping runs", () => {
      scenario("[first transaction never visible (dropped), window passes] transaction_not_confirmed, no retry, no second send, nobody charged twice", async (env) => {
        env.chain.plan = [{ kind: "drop" }, { kind: "success" }];
        env.expect(await env.call(SHORT), { code: "transaction_not_confirmed", txid: "first", detail: "NOT_FOUND", sends: 1 });
        env.chain.flush();
        assert.equal(env.chain.chargedIds.size, 0);
      });

      scenario("[first lands as FAILED after a long delay (RPC reported NOT_FOUND until then), retry then lands] never two sends in flight", async (env) => {
        env.chain.plan = [{ kind: "fail", delay: 50_000 }, { kind: "success" }];
        const v = env.value(await env.call());
        assert.equal(env.chain.sendRequests.length, 2);
        assert.equal(env.chain.order[0].state, "failed");
        assert.equal(v.txid, env.chain.order[1].hash);
        assert.equal(env.chain.chargedIds.size, 2);
      });

      scenario("[two overlapping process() calls, same wallet, same sequence] one wins; the other ends transaction_not_confirmed NOT_FOUND with its txid; charged once", async (env) => {
        env.chain.multiCaller = true;
        // Both are accepted into the queue before either lands (a ledger takes 500 ms), so both used sequence 42.
        env.chain.plan = [{ kind: "success", delay: 3000 }, { kind: "success", delay: 3000 }];
        // (Two identical calls in the same second would sign the identical transaction: one hash, DUPLICATE; so the limits differ.)
        const [a, b] = await Promise.all([env.call(SHORT, { limit: 20 }), env.call(SHORT, { limit: 21 })]);
        if (process.env.PI_E2E_DEBUG) console.error(env.chain.log.map((l) => l.method + "@" + (l.at % 100000)).join(" "), env.chain.order.map((r) => `${r.seq}:${r.state}`), [a, b].map((r) => (r.ok ? "ok" : r.err.code)));
        const results = [a, b];
        const won = results.filter((r) => r.ok);
        const lost = results.filter((r) => !r.ok);
        assert.equal(won.length, 1, `exactly one call may succeed, got ${won.length}`);
        assert.equal(env.chain.sendRequests.length, 2);
        const [loser] = lost;
        const [winner] = won;
        assert.ok(loser && !loser.ok && winner?.ok);
        const err = loser.err;
        assert.equal(err.code, "transaction_not_confirmed", `${err.code}: ${err.detail}`);
        assert.equal(err.detail, "NOT_FOUND");
        assert.ok(env.chain.sentHashes().includes(String(err.txid)));
        assert.notEqual(err.txid, env.value(winner).txid);
        assert.equal(env.chain.chargedIds.size, 2);
        assert.equal(env.chain.doubleCharges, 0);
      });

      scenario("[second process() call starts after the first landed but its RPC account view is stale] transaction_rejected txBadSeq with its txid", async (env) => {
        env.chain.multiCaller = true;
        env.value(await env.call());
        env.chain.staleSeq = 41n;
        env.chain.dueIds = new Set([3]);
        const s = await env.call(SHORT);
        env.expect(s, { code: "transaction_rejected", txid: env.chain.sentHashes()[1], detail: "txBadSeq" });
        assert.equal(env.chain.sendRequests.length, 2);
      });

      scenario("[two overlapping calls, first fails on chain, retry:false on both] both finish with specific errors, no second send per call", async (env) => {
        env.chain.multiCaller = true;
        env.chain.plan = [{ kind: "fail" }, { kind: "success" }];
        const [a, b] = await Promise.all([env.call({ retry: false, ...SHORT }), env.call({ retry: false, ...SHORT })]);
        for (const r of [a, b]) {
          if (!r.ok) assert.ok(["transaction_failed", "transaction_not_confirmed", "transaction_rejected"].includes(String(r.err.code)), r.err.code);
        }
        assert.equal(env.chain.sendRequests.length, 2);
      });
    });

    // -------------------------------------------------------------------------------------------------------------
    describe("invalid options and arguments (nothing is sent)", () => {
      const bad: [string, CallArgs & { extra?: Record<string, unknown> }, string][] = [
        ["merchant secret: a public key", { secret: StellarSdk.Keypair.random().publicKey() }, "invalid_merchant_secret"],
        ["merchant secret: empty string", { secret: "" }, "invalid_merchant_secret"],
        ["merchant secret: not a string", { secret: 12 }, "invalid_merchant_secret"],
        ["merchant secret: undefined", { secret: undefined }, "invalid_merchant_secret"],
        ["merchant secret: bad checksum", { secret: "S" + "A".repeat(55) }, "invalid_merchant_secret"],
        ["serviceId: negative", { serviceId: -1 }, "invalid_service_id"],
        ["serviceId: 2^64", { serviceId: "18446744073709551616" }, "invalid_service_id"],
        ["serviceId: 1.5", { serviceId: 1.5 }, "invalid_service_id"],
        ["serviceId: NaN", { serviceId: NaN }, "invalid_service_id"],
        ["serviceId: unsafe number 2^53", { serviceId: 2 ** 53 }, "invalid_service_id"],
        ["serviceId: text", { serviceId: "abc" }, "invalid_service_id"],
        ["serviceId: with sign", { serviceId: "+7" }, "invalid_service_id"],
        ["serviceId: null", { serviceId: null }, "invalid_service_id"],
        ["serviceId: object", { serviceId: {} }, "invalid_service_id"],
        ["offset: 2^32", { offset: 4294967296 }, "invalid_offset"],
        ["offset: negative", { offset: -1 }, "invalid_offset"],
        ["offset: undefined", { offset: undefined }, "invalid_offset"],
        ["limit: 2^32", { limit: "4294967296" }, "invalid_limit"],
        ["limit: 0.5", { limit: 0.5 }, "invalid_limit"],
        ["limit: -0n-like string", { limit: "-0" }, "invalid_limit"],
        ["options: a string (mode passed as the 5th argument)", { options: "simulate" }, "invalid_options"],
        ["options: null", { options: null }, "invalid_options"],
        ["options: an array", { options: [] }, "invalid_options"],
        ["mode: misspelt", { extra: { mode: "simulates" } }, "invalid_mode"],
        ["mode: null", { extra: { mode: null } }, "invalid_mode"],
        ["mode: a number", { extra: { mode: 1 } }, "invalid_mode"],
        ["retry: 'yes'", { extra: { retry: "yes" } }, "invalid_options"],
        ["retry: null", { extra: { retry: null } }, "invalid_options"],
        ["footprintGuard: 1", { extra: { footprintGuard: 1 } }, "invalid_options"],
        ["footprintGuard: null", { extra: { footprintGuard: null } }, "invalid_options"],
        ["timeoutSecs: 0", { extra: { timeoutSecs: 0 } }, "invalid_timeout"],
        ["timeoutSecs: -1", { extra: { timeoutSecs: -1 } }, "invalid_timeout"],
        ["timeoutSecs: 1.5", { extra: { timeoutSecs: 1.5 } }, "invalid_timeout"],
        ["timeoutSecs: NaN", { extra: { timeoutSecs: NaN } }, "invalid_timeout"],
        ["timeoutSecs: Infinity", { extra: { timeoutSecs: Infinity } }, "invalid_timeout"],
        ["timeoutSecs: 2^32 (one above the maximum)", { extra: { timeoutSecs: 4294967296 } }, "invalid_timeout"],
        ["timeoutSecs: a numeric string", { extra: { timeoutSecs: "30" } }, "invalid_timeout"],
        ["timeoutSecs: null", { extra: { timeoutSecs: null } }, "invalid_timeout"],
        ["rpcUrl: ftp scheme", { extra: { rpcUrl: "ftp://rpc.example/" } }, "invalid_rpc_url"],
        ["rpcUrl: not a URL", { extra: { rpcUrl: "not a url" } }, "invalid_rpc_url"],
        ["rpcUrl: empty", { extra: { rpcUrl: "" } }, "invalid_rpc_url"],
        ["rpcUrl: a number", { extra: { rpcUrl: 5 } }, "invalid_rpc_url"],
        ["rpcUrl: null", { extra: { rpcUrl: null } }, "invalid_rpc_url"],
        ["rpcUrl: credentials that are not valid percent-encoding", { extra: { rpcUrl: "http://user:bad%zzpw@127.0.0.1:1/" } }, "invalid_options"],
        ["networkPassphrase: empty", { extra: { networkPassphrase: "" } }, "invalid_network_passphrase"],
        ["networkPassphrase: a number", { extra: { networkPassphrase: 5 } }, "invalid_network_passphrase"],
        ["networkPassphrase: null", { extra: { networkPassphrase: null } }, "invalid_network_passphrase"],
        ["contractAddress: an account address", { extra: { contractAddress: StellarSdk.Keypair.random().publicKey() } }, "invalid_contract_address"],
        ["contractAddress: garbage", { extra: { contractAddress: "C123" } }, "invalid_contract_address"],
        ["contractAddress: null", { extra: { contractAddress: null } }, "invalid_contract_address"],
      ];
      for (const [name, spec, code] of bad) {
        scenario(`[invalid ${name}] ${code}, nothing sent`, async (env) => {
          const { extra, ...args } = spec;
          const s = await env.call(extra ?? {}, args);
          const err = env.expect(s, { code, sends: 0 });
          assert.equal(env.chain.log.length, 0, "an RPC request was made");
          assert.ok(!String(err.detail ?? "").includes("bad%zzpw"));
        });
      }

      scenario("[options whose getter throws] invalid_options, nothing sent", async (env) => {
        const options = { rpcUrl: env.url, get mode(): string { throw new Error("boom"); } };
        env.expect(await env.call({}, { options }), { code: "invalid_options", sends: 0 });
      });

      scenario("[options is a Proxy that throws] invalid_options, nothing sent", async (env) => {
        const options = new Proxy({}, { get() { throw new Error("boom"); }, has() { throw new Error("boom"); } });
        env.expect(await env.call({}, { options }), { code: "invalid_options", sends: 0 });
      });

      scenario("[options with inherited values] inherited mode is honoured (simulate)", async (env) => {
        const options = Object.create({ mode: "simulate" });
        Object.assign(options, env.opts());
        env.preview(await env.call({}, { options }));
        assert.equal(env.chain.sendRequests.length, 0);
      });

      scenario("[arguments checked before any request, even with an unreachable URL] invalid_service_id wins over rpc_error", async (env) => {
        const port = await closedPort();
        env.expect(await env.call({ rpcUrl: `http://127.0.0.1:${port}` }, { serviceId: -1 }), { code: "invalid_service_id" });
      });
    });

    // -------------------------------------------------------------------------------------------------------------
    describe("timeoutSecs boundaries", () => {
      scenario("[timeoutSecs: 1] the smallest valid window: transaction valid until now+1 s lands", async (env) => {
        const v = env.value(await env.call({ timeoutSecs: 1 }));
        const rec = env.chain.txs.get(v.txid)!;
        assert.ok(rec.maxTime - Date.now() / 1000 <= 1.5);
      }, { warp: false });

      scenario("[timeoutSecs: 4294967295] the largest valid window: valid, lands, maxTime does not wrap", async (env) => {
        const v = env.value(await env.call({ timeoutSecs: U32_MAX }));
        const rec = env.chain.txs.get(v.txid)!;
        assert.ok(rec.maxTime > Date.now() / 1000 + 4_000_000_000);
      });

      scenario("[timeoutSecs: 1, slow simulation outlasts the window] rpc_error 'validity window ended', nothing sent", async (env) => {
        env.chain.hook = ({ method, next }) => (method === "simulateTransaction" ? { kind: "delay", ms: 3_000, then: { kind: "result", result: next() } } : undefined);
        env.expect(await env.call({ timeoutSecs: 1 }), { code: "rpc_error", detail: /validity window ended/, sends: 0 });
      }, { warp: false });

      scenario("[timeoutSecs: 1, transaction dropped] polls past the window (+10 s) then transaction_not_confirmed", async (env) => {
        env.chain.plan = [{ kind: "drop" }];
        env.expect(await env.call({ timeoutSecs: 1 }), { code: "transaction_not_confirmed", txid: "last", detail: "NOT_FOUND", sends: 1, ms: [10_000, 14_000] });
      }, { warp: false });

      scenario("[timeoutSecs: 100, first fails on chain] 100 s window: retry runs (>= 90 s left)", async (env) => {
        env.chain.plan = [{ kind: "fail" }, { kind: "success" }];
        env.value(await env.call({ timeoutSecs: 100 }));
      });

      scenario("[timeoutSecs: 89, first fails on chain] 89 s window: below the 90 s minimum, no retry", async (env) => {
        env.chain.plan = [{ kind: "fail" }, { kind: "success" }];
        env.expect(await env.call({ timeoutSecs: 89 }), { code: "transaction_failed", txid: "first", sends: 1 });
      });
    });

    // -------------------------------------------------------------------------------------------------------------
    describe("credentials in rpcUrl", () => {
      const USER = "rpc-user";
      const PASSWORD = "s3cr:et@/pw";
      const AUTH = `Basic ${Buffer.from(`${USER}:${PASSWORD}`).toString("base64")}`;
      const withAuth = async (env: Env, fn: (urlWith: (u?: string, p?: string) => string) => Promise<void>) => {
        await env.rpc.close();
        env.rpc = await startRpc(env.chain, { auth: AUTH });
        env.secrets.push(PASSWORD, encodeURIComponent(PASSWORD), `${USER}:`);
        await fn((u = USER, p = PASSWORD) => `http://${encodeURIComponent(u)}:${encodeURIComponent(p)}@127.0.0.1:${env.rpc.port}/rpc`);
      };

      scenario("[credentials in rpcUrl] Basic auth on every request of a full submit, never in the URL", async (env) => {
        await withAuth(env, async (url) => {
          env.value(await env.call({ rpcUrl: url() }));
          assert.deepEqual(env.chain.methods(), ["getLedgerEntries", "simulateTransaction", "sendTransaction", "getTransaction"]);
          for (const l of env.chain.log) {
            assert.equal(l.headers.authorization, AUTH);
            assert.ok(!l.url.includes(USER) && !l.url.includes("@"));
          }
        });
      });

      scenario("[credentials in rpcUrl, retry path] Basic auth on the retry's requests too", async (env) => {
        await withAuth(env, async (url) => {
          env.chain.plan = [{ kind: "fail" }, { kind: "success" }];
          env.value(await env.call({ rpcUrl: url() }));
          assert.ok(env.chain.log.length >= 7);
          for (const l of env.chain.log) assert.equal(l.headers.authorization, AUTH);
        });
      });

      scenario("[credentials in rpcUrl, guard path] Basic auth on the guard's getLedgerEntries too", async (env) => {
        await withAuth(env, async (url) => {
          env.chain.simFailed = 1;
          env.chain.simRo = [accountKey(subscriber), dataKey("Sub", 1)];
          env.chain.simRw = [accountKey(env.merchant)];
          env.value(await env.call({ rpcUrl: url() }));
          assert.ok(env.chain.count("getLedgerEntries") >= 2);
          for (const l of env.chain.log) assert.equal(l.headers.authorization, AUTH);
        });
      });

      scenario("[wrong password] 401 on getLedgerEntries: rpc_error, credentials not in the error", async (env) => {
        await withAuth(env, async (url) => {
          env.expect(await env.call({ rpcUrl: url(USER, `${PASSWORD}x`) }), { code: "rpc_error", sends: 0, detail: /401/ });
        });
      });

      scenario("[no credentials against a server that wants them] 401: rpc_error", async (env) => {
        await withAuth(env, async () => {
          env.expect(await env.call({ rpcUrl: `http://127.0.0.1:${env.rpc.port}/rpc` }), { code: "rpc_error", sends: 0, detail: /401/ });
        });
      });

      for (const method of METHODS) {
        scenario(`[server echoes the credentialed URL in its ${method} error] the error does not contain the credentials`, async (env) => {
          await withAuth(env, async (url) => {
            const full = url();
            env.chain.hook = ({ method: m, next }) => {
              if (m !== method) return;
              if (m === "sendTransaction") next();
              return { kind: "rpcError", error: { code: -32000, message: `failed to reach ${full}` } };
            };
            const s = await env.call({ rpcUrl: full, ...SHORT });
            assert.ok(!s.ok);
            // the shared invariants already forbid the password and `rpc-user:`; the user name alone must go too
            const text = JSON.stringify(s.err) + s.err.detail;
            assert.ok(!text.includes(USER), `error contains the user name: ${text}`);
          });
        });
      }

      scenario("[credentials unreachable server] connection refused does not leak the credentials", async (env) => {
        env.secrets.push(PASSWORD, USER);
        const port = await closedPort();
        const s = await env.call({ rpcUrl: `http://${USER}:${encodeURIComponent(PASSWORD)}@127.0.0.1:${port}/` });
        env.expect(s, { code: "rpc_error", sends: 0 });
      });

      scenario("[username only in rpcUrl] sent as Basic user:", async (env) => {
        await env.rpc.close();
        const want = `Basic ${Buffer.from("tokenonly:").toString("base64")}`;
        env.rpc = await startRpc(env.chain, { auth: want });
        env.value(await env.call({ rpcUrl: `http://tokenonly@127.0.0.1:${env.rpc.port}/` }));
      });
    });

    // -------------------------------------------------------------------------------------------------------------
    describe("redirects", () => {
      const redirectTo = (env: Env, code: number, target: () => string) => {
        env.chain.hook = ({ method }) =>
          method === "getLedgerEntries" || method === "simulateTransaction" ? { kind: "status", code, headers: { Location: target() }, body: "" } : undefined;
      };

      scenario("[307 redirect to the same server's other path, on getLedgerEntries and simulateTransaction] followed with the POST body: resolves", async (env) => {
        // The chain's own server answers /moved normally: only requests to "/" are redirected.
        await env.rpc.close();
        env.rpc = await startRpc(env.chain, {});
        let first = true;
        env.chain.hook = ({ method }) => {
          if (method === "getLedgerEntries" && first) {
            first = false;
            return { kind: "status", code: 307, headers: { Location: `${env.rpc.url}/moved` }, body: "" };
          }
        };
        const s = await env.call();
        assert.ok(s.ok, `a 307 should be followed: ${s.ok ? "" : `${s.err.code} ${s.err.detail}`}`);
        assert.ok(env.chain.log.some((l) => l.url === "/moved"));
      });

      scenario("[302 redirect on sendTransaction (POST becomes GET, body dropped)] transaction_not_confirmed with the txid, not a success, never re-sent", async (env) => {
        env.chain.hook = ({ method }) => {
          if (method === "sendTransaction") {
            return { kind: "status", code: 302, headers: { Location: `${env.rpc.url}/elsewhere` }, body: "" };
          }
        };
        const s = await env.call(SHORT);
        env.expect(s, { code: "transaction_not_confirmed", txid: "last", sends: 1 });
      });

      scenario("[redirect loop on getLedgerEntries] rpc_error, returns", async (env) => {
        redirectTo(env, 307, () => `${env.rpc.url}/loop`);
        const s = await env.call();
        env.expect(s, { code: "rpc_error", sends: 0 });
      });

      scenario("[cross-origin 307 redirect with credentials in rpcUrl] not followed: rpc_error, the other origin is never contacted", async (env) => {
        const other = new Chain(env.merchant);
        const otherRpc = await startRpc(other);
        const USER = "redir-user";
        env.secrets.push("redirpw");
        await env.rpc.close();
        env.rpc = await startRpc(env.chain, { auth: `Basic ${Buffer.from(`${USER}:redirpw`).toString("base64")}` });
        try {
          let first = true;
          env.chain.hook = ({ method }) => {
            if (method === "getLedgerEntries" && first) {
              first = false;
              return { kind: "status", code: 307, headers: { Location: `http://localhost:${otherRpc.port}/` }, body: "" };
            }
          };
          const s = await env.call({ rpcUrl: `http://${USER}:redirpw@127.0.0.1:${env.rpc.port}/` });
          // With credentials the SDK follows no redirect, so the Authorization header can only reach rpcUrl's server.
          env.expect(s, { code: "rpc_error", sends: 0 });
          assert.equal(other.log.length, 0, "the redirect was followed to another origin");
        } finally {
          await otherRpc.close();
        }
      });
    });

    // -------------------------------------------------------------------------------------------------------------
    describe("account, state and fee problems", () => {
      scenario("[merchant account missing: entries null] account_not_found, nothing else requested", async (env) => {
        env.chain.accountMissing = "null";
        env.expect(await env.call(), { code: "account_not_found", sends: 0 });
        assert.deepEqual(env.chain.methods(), ["getLedgerEntries"]);
      });

      scenario("[merchant account missing: entries empty list] account_not_found", async (env) => {
        env.chain.accountMissing = "empty";
        env.expect(await env.call({ mode: "simulate" }), { code: "account_not_found", sends: 0 });
      });

      scenario("[account entry is for another account] unexpected_response, nothing signed", async (env) => {
        env.chain.hook = ({ method, next }) => {
          if (method !== "getLedgerEntries") return;
          const r = next();
          return { kind: "result", result: { ...r, entries: [{ key: (r.entries as Entry[])[0].key, xdr: accountData(StellarSdk.Keypair.random(), "5").toXDR("base64") }] } };
        };
        env.expect(await env.call(), { code: "unexpected_response", sends: 0, detail: /another account/ });
      });

      scenario("[account entry is garbage XDR] unexpected_response", async (env) => {
        env.chain.hook = ({ method, next }) => (method === "getLedgerEntries" ? { kind: "result", result: { ...next(), entries: [{ key: "AAAA", xdr: "!!!" }] } } : undefined);
        env.expect(await env.call(), { code: "unexpected_response", sends: 0 });
      });

      scenario("[account sequence at int64 max] unexpected_response, nothing signed", async (env) => {
        env.chain.seq = 9223372036854775807n;
        env.expect(await env.call(), { code: "unexpected_response", sends: 0, detail: /sequence out of range/i });
      });

      scenario("[getLedgerEntries has no latestLedger] rpc_error", async (env) => {
        env.chain.hook = ({ method, next }) => (method === "getLedgerEntries" ? { kind: "result", result: { entries: next().entries } } : undefined);
        env.expect(await env.call(), { code: "rpc_error", sends: 0 });
      });

      scenario("[contract state archived: simulation asks for a restore] state_archived, nothing sent", async (env) => {
        env.chain.simRestore = true;
        env.expect(await env.call(), { code: "state_archived", sends: 0 });
      });

      scenario("[simulation asks for a restore, simulate mode] state_archived", async (env) => {
        env.chain.simRestore = true;
        env.expect(await env.call({ mode: "simulate" }), { code: "state_archived", sends: 0 });
      });

      const simBad: Record<string, (r: Fields) => Fields> = {
        "no minResourceFee": (r) => without(r, "minResourceFee"),
        "negative minResourceFee": (r) => ({ ...r, minResourceFee: "-5" }),
        "non-numeric minResourceFee": (r) => ({ ...r, minResourceFee: "lots" }),
        "numeric (not string) minResourceFee": (r) => ({ ...r, minResourceFee: 1000 }),
        "no transactionData": (r) => without(r, "transactionData"),
        "garbage transactionData": (r) => ({ ...r, transactionData: "garbage" }),
        "no results": (r) => without(r, "results"),
        "two results": (r) => ({ ...r, results: [(r.results as unknown[])[0], (r.results as unknown[])[0]] }),
        "empty results": (r) => ({ ...r, results: [] }),
        "result xdr that is garbage": (r) => ({ ...r, results: [{ auth: [], xdr: "nope" }] }),
        "result that is a void value": (r) => ({ ...r, results: [{ auth: [], xdr: xdr.ScVal.scvVoid().toXDR("base64") }] }),
        "result whose map has i32 counts": (r) => ({
          ...r,
          results: [{ auth: [], xdr: StellarSdk.nativeToScVal({ charged: 1, failed: 0, skipped: 0, total: 1 }, { type: { charged: ["symbol", "i32"], failed: ["symbol", "u32"], skipped: ["symbol", "u32"], total: ["symbol", "u32"] } }).toXDR("base64") }],
        }),
        "no latestLedger": (r) => without(r, "latestLedger"),
        "latestLedger 0": (r) => ({ ...r, latestLedger: 0 }),
        "error together with transactionData": (r) => ({ ...r, error: "boom" }),
        "empty error text": (r) => ({ ...without(r, "minResourceFee", "transactionData", "results"), error: "" }),
        "non-text error": (r) => ({ ...without(r, "minResourceFee", "transactionData", "results"), error: { a: 1 } }),
        "events that are not XDR strings": (r) => ({ ...r, events: [1, 2] }),
        "reply marked _parsed": (r) => ({ ...r, _parsed: true }),
      };
      for (const [name, patch] of Object.entries(simBad)) {
        scenario(`[simulation reply with ${name}] unexpected_response (never signed from a half-readable reply)`, async (env) => {
          env.chain.hook = ({ method, next }) => (method === "simulateTransaction" ? { kind: "result", result: patch({ ...next() }) } : undefined);
          const s = await env.call();
          env.expect(s, { code: "unexpected_response", sends: 0 });
        });
      }

      scenario("[simulation reply is null] rpc_error, nothing sent", async (env) => {
        env.chain.hook = ({ method, next }) => {
          if (method === "simulateTransaction") {
            next();
            return { kind: "result", result: null };
          }
        };
        env.expect(await env.call(), { code: "rpc_error", sends: 0 });
      });

      scenario("[fee too high: 1.5x the simulated resource fee exceeds a transaction's maximum] fee_too_high, nothing sent", async (env) => {
        env.chain.minResourceFee = "2863244864";
        env.expect(await env.call(), { code: "fee_too_high", sends: 0 });
      });

      scenario("[maxFee below the attempt's fee] fee_too_high naming the cap, nothing sent", async (env) => {
        env.chain.minResourceFee = "1000"; // fee 101500
        env.expect(await env.call({ maxFee: "101499" }), { code: "fee_too_high", detail: /101500 stroops, exceeds maxFee \(101499 stroops\)/, sends: 0 });
      });

      scenario("[maxFee: the first attempt fits, the retry's 3x margin doesn't] fee_too_high with firstAttempt, retry not sent", async (env) => {
        env.chain.plan = [{ kind: "fail", invoke: "InsufficientRefundableFee" }];
        env.chain.minResourceFee = "1000"; // first 101500, retry 103000
        env.expect(await env.call({ maxFee: 101500n }), { code: "fee_too_high", txid: "none", first: "first", sends: 1 });
      });

      scenario("[fee exactly the transaction maximum] signed, sent and lands", async (env) => {
        env.chain.minResourceFee = "2863244863"; // 100000 + floor(1.5 x) = 4294967294
        const v = env.value(await env.call());
        assert.equal(env.chain.txs.get(v.txid)!.tx.fee, "4294967294");
      });

      scenario("[fee absurdly high (10^30 as a digit string)] fee_too_high, nothing sent, detail bounded", async (env) => {
        env.chain.minResourceFee = "1" + "0".repeat(30);
        const err = env.expect(await env.call(), { code: "fee_too_high", sends: 0 });
        assert.ok(String(err.detail).length < 100);
      });

      scenario("[merchant balance below the fee] transaction_rejected txInsufficientBalance with the txid", async (env) => {
        env.chain.balance = 5n;
        env.expect(await env.call(), { code: "transaction_rejected", txid: "last", detail: "txInsufficientBalance", sends: 1 });
      });

      scenario("[sendTransaction after the window already passed (clock skew: RPC clock ahead)] transaction_rejected txTooLate with the txid", async (env) => {
        env.chain.hook = ({ method, params }) => {
          if (method === "sendTransaction") {
            const hash = env.chain.hashOf(params);
            return { kind: "result", result: { status: "ERROR", hash, errorResultXdr: txResultXdr("txTooLate") } };
          }
        };
        env.expect(await env.call(), { code: "transaction_rejected", txid: "last", detail: "txTooLate", sends: 1 });
      });

      scenario("[hash case] a mixed-case hash in the send reply still counts as naming this transaction", async (env) => {
        env.chain.hook = ({ method, params }) => {
          if (method === "sendTransaction") {
            const hash = env.chain.hashOf(params);
            return { kind: "result", result: { status: "ERROR", hash: hash.toUpperCase(), errorResultXdr: txResultXdr("txBadSeq") } };
          }
        };
        env.expect(await env.call(), { code: "transaction_rejected", txid: "last", detail: "txBadSeq", sends: 1 });
      });
    });
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Real-time group: the 30 s request timeout with no time warp. Enabled with PI_E2E_SLOW=1.
// ---------------------------------------------------------------------------------------------------------------

describe("SLOW (real time, ~35 s each): request timeout without the time warp", { skip: process.env.PI_E2E_SLOW ? false : "set PI_E2E_SLOW=1 to run" }, () => {
  const scenario = makeScenario({
    name: "esm",
    get mod() {
      return esm;
    },
  });
  for (const [name, action] of [["headers sent then the body hangs", FAULTS["headers sent then the body hangs"]], ["server never answers", FAULTS["server never answers"]]] as const) {
    scenario(
      `[${name} on simulateTransaction, real time] rpc_error after the 30 s request timeout`,
      async (env) => {
        env.chain.hook = ({ method }) => (method === "simulateTransaction" ? action : undefined);
        const t0 = realDateNow();
        const s = await env.call();
        const real = realDateNow() - t0;
        env.expect(s, { code: "rpc_error", sends: 0 });
        assert.ok(real >= 29_000 && real <= 34_000, `returned after ${real} ms`);
      },
      { warp: false }
    );
  }
  scenario(
    "[headers sent then the body hangs on sendTransaction, real time] transaction_not_confirmed with the txid after ~30 s, one send",
    async (env) => {
      env.chain.hook = ({ method, next }) => {
        if (method === "sendTransaction") {
          next();
          return { kind: "hangBody" };
        }
      };
      const t0 = realDateNow();
      const s = await env.call({ timeoutSecs: 5 });
      env.expect(s, { code: "transaction_not_confirmed", txid: "last", sends: 1 });
      assert.ok(realDateNow() - t0 < 36_000);
    },
    { warp: false }
  );
});
