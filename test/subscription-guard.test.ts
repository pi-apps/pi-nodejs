import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import * as StellarSdk from "@stellar/stellar-sdk";
import { SmartContract } from "../src/subscription.js";
import { PiSubscriptionError } from "../src/PiSubscriptionError.js";
import { footprintAccess, retryTiming } from "../src/retry.js";
import {
  accountKeyOf,
  FetchedEntry,
  guardTargets,
  keyId,
  NetworkCosts,
  planWidening,
  type GuardTargets,
} from "../src/footprintGuard.js";

// The footprint guard (Ticket 2) against one Soroban RPC emulator that reproduces the reserve mismatch: the
// simulation counts a subscriber's charge as failed, while the chain lets it through and traps unless the signed
// footprint can write what the transfer writes.

const { xdr } = StellarSdk;
const PASSPHRASE = "Pi Testnet";
const merchant = StellarSdk.Keypair.random();
const subscriber = StellarSdk.Keypair.random();
const CONTRACT = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 2));
const NATIVE = StellarSdk.Asset.native().contractId(PASSPHRASE);
const SERVICE_ID = 7;
const SUB_ID = 290;

const dataKey = (name: string, id: number, contract = CONTRACT) =>
  xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new StellarSdk.Address(contract).toScAddress(),
      key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(name), xdr.ScVal.scvU64(xdr.Uint64.fromString(String(id)))]),
      durability: xdr.ContractDataDurability.persistent(),
    })
  );
const allowanceKey = (owner: string) =>
  xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new StellarSdk.Address(NATIVE).toScAddress(),
      key: xdr.ScVal.scvVec([
        xdr.ScVal.scvSymbol("Allowance"),
        xdr.ScVal.scvMap([
          new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("from"), val: new StellarSdk.Address(owner).toScVal() }),
          new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("spender"), val: new StellarSdk.Address(CONTRACT).toScVal() }),
        ]),
      ]),
      durability: xdr.ContractDataDurability.temporary(),
    })
  );
const instanceKey = () =>
  xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new StellarSdk.Address(CONTRACT).toScAddress(),
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent(),
    })
  );

const SUB = dataKey("Sub", SUB_ID);
const OTHER_SUB = dataKey("Sub", SUB_ID + 1);
const SERVICE = dataKey("Service", SERVICE_ID);
const ALLOWANCE = allowanceKey(subscriber.publicKey());
const SUBSCRIBER_ACCOUNT = accountKeyOf(subscriber.publicKey());
// A second affected subscriber in the same batch, and keys of other kinds that hold the first one's sub id.
const subscriber2 = StellarSdk.Keypair.random();
const SUB2 = dataKey("Sub", SUB_ID + 2);
const RESERVED = dataKey("SubReservedAmount", SUB_ID);
const RESERVED2 = dataKey("SubReservedAmount", SUB_ID + 2);
// The reservation of OTHER_SUB's subscription: what a renewal that falls due after the first simulation writes.
const RESERVED_B = dataKey("SubReservedAmount", SUB_ID + 1);
const ALLOWANCE2 = allowanceKey(subscriber2.publicKey());
const SUBSCRIBER2_ACCOUNT = accountKeyOf(subscriber2.publicKey());
const SAME_NUMBER_SERVICE = dataKey("Service", SUB_ID);
const MERCHANT_ACCOUNT = accountKeyOf(merchant.publicKey());

// What the simulation of a charge that fails at the balance step reads and writes.
const SIM_READ_ONLY = [SUBSCRIBER_ACCOUNT, SERVICE, OTHER_SUB, instanceKey()];
const SIM_READ_WRITE = [SUB, ALLOWANCE];
// What the charge writes when it goes through on chain.
const CHARGE_WRITES = [MERCHANT_ACCOUNT, SUBSCRIBER_ACCOUNT, ALLOWANCE, SUB];

const chargeFailedEvent = (owner = subscriber.publicKey(), subId = SUB_ID) =>
  new xdr.DiagnosticEvent({
    inSuccessfulContractCall: true,
    event: new xdr.ContractEvent({
      ext: new xdr.ExtensionPoint(0),
      contractId: StellarSdk.StrKey.decodeContract(CONTRACT) as unknown as StellarSdk.xdr.ContractId,
      type: xdr.ContractEventType.contract(),
      body: new xdr.ContractEventBody(
        0,
        new xdr.ContractEventV0({
          topics: [xdr.ScVal.scvSymbol("chg_fail")],
          data: xdr.ScVal.scvVec([
            new StellarSdk.Address(owner).toScVal(),
            xdr.ScVal.scvU64(xdr.Uint64.fromString(String(SERVICE_ID))),
            xdr.ScVal.scvU64(xdr.Uint64.fromString(String(subId))),
          ]),
        })
      ),
    }),
  });

const resultScVal = (charged: number, failed: number) =>
  StellarSdk.nativeToScVal(
    { charged, failed, skipped: 0, total: 1 },
    {
      type: {
        charged: ["symbol", "u32"],
        failed: ["symbol", "u32"],
        skipped: ["symbol", "u32"],
        total: ["symbol", "u32"],
      },
    }
  );

const trappedResultXdr = () =>
  new xdr.TransactionResult({
    feeCharged: xdr.Int64.fromString("100000"),
    result: xdr.TransactionResultResult.txFailed([
      xdr.OperationResult.opInner(
        xdr.OperationResultTr.invokeHostFunction(xdr.InvokeHostFunctionResult.invokeHostFunctionTrapped())
      ),
    ]),
    ext: new xdr.TransactionResultExt(0),
  }).toXDR("base64");

const footprintEvent = (
  message = "trying to access account outside of the footprint",
  named = [new StellarSdk.Address(subscriber.publicKey()).toScVal()]
) =>
  new xdr.DiagnosticEvent({
    inSuccessfulContractCall: false,
    event: new xdr.ContractEvent({
      ext: new xdr.ExtensionPoint(0),
      contractId: null,
      type: xdr.ContractEventType.diagnostic(),
      body: new xdr.ContractEventBody(
        0,
        new xdr.ContractEventV0({
          topics: [xdr.ScVal.scvSymbol("error")],
          data: xdr.ScVal.scvVec([xdr.ScVal.scvString(message), ...named]),
        })
      ),
    }),
  }).toXDR("base64");

const successMetaXdr = () =>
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
        returnValue: resultScVal(1, 0),
        diagnosticEvents: [],
      }),
    })
  ).toXDR("base64");

const i64 = (n: number | bigint) => xdr.Int64.fromString(String(n));

const settings = (over: Partial<Record<string, number>> = {}) => {
  const v = {
    txMaxInstructions: 100_000_000,
    txMaxWriteEntries: 50,
    txMaxWriteBytes: 130_000,
    txMaxDiskReadEntries: 100,
    txMaxDiskReadBytes: 200_000,
    txMaxFootprintEntries: 100,
    txMaxSizeBytes: 130_000,
    feeRatePerInstructionsIncrement: 25,
    feeWriteEntry: 10_000,
    feeWrite1Kb: 3_500,
    feeDiskReadEntry: 6_250,
    feeDiskRead1Kb: 1_786,
    feeTxSize1Kb: 1_624,
    feeHistorical1Kb: 16_235,
    ...over,
  };
  return [
    xdr.ConfigSettingEntry.configSettingContractComputeV0(
      new xdr.ConfigSettingContractComputeV0({
        ledgerMaxInstructions: i64(v.txMaxInstructions * 5),
        txMaxInstructions: i64(v.txMaxInstructions),
        feeRatePerInstructionsIncrement: i64(v.feeRatePerInstructionsIncrement),
        txMemoryLimit: 41943040,
      })
    ),
    xdr.ConfigSettingEntry.configSettingContractLedgerCostV0(
      new xdr.ConfigSettingContractLedgerCostV0({
        ledgerMaxDiskReadEntries: 1000,
        ledgerMaxDiskReadBytes: 1_000_000,
        ledgerMaxWriteLedgerEntries: 500,
        ledgerMaxWriteBytes: 500_000,
        txMaxDiskReadEntries: v.txMaxDiskReadEntries,
        txMaxDiskReadBytes: v.txMaxDiskReadBytes,
        txMaxWriteLedgerEntries: v.txMaxWriteEntries,
        txMaxWriteBytes: v.txMaxWriteBytes,
        feeDiskReadLedgerEntry: i64(v.feeDiskReadEntry),
        feeWriteLedgerEntry: i64(v.feeWriteEntry),
        feeDiskRead1Kb: i64(v.feeDiskRead1Kb),
        sorobanStateTargetSizeBytes: i64(1_000_000_000),
        rentFee1KbSorobanStateSizeLow: i64(1000),
        rentFee1KbSorobanStateSizeHigh: i64(10000),
        sorobanStateRentFeeGrowthFactor: 1,
      })
    ),
    xdr.ConfigSettingEntry.configSettingContractLedgerCostExtV0(
      new xdr.ConfigSettingContractLedgerCostExtV0({
        txMaxFootprintEntries: v.txMaxFootprintEntries,
        feeWrite1Kb: i64(v.feeWrite1Kb),
      })
    ),
    xdr.ConfigSettingEntry.configSettingContractBandwidthV0(
      new xdr.ConfigSettingContractBandwidthV0({
        ledgerMaxTxsSizeBytes: 1_000_000,
        txMaxSizeBytes: v.txMaxSizeBytes,
        feeTxSize1Kb: i64(v.feeTxSize1Kb),
      })
    ),
    xdr.ConfigSettingEntry.configSettingContractHistoricalDataV0(
      new xdr.ConfigSettingContractHistoricalDataV0({ feeHistorical1Kb: i64(v.feeHistorical1Kb) })
    ),
  ].map((entry) => xdr.LedgerEntryData.configSetting(entry));
};

const accountData = (keypair: StellarSdk.Keypair, seq: bigint, balance = "19900000") =>
  xdr.LedgerEntryData.account(
    new xdr.AccountEntry({
      accountId: keypair.xdrAccountId(),
      balance: xdr.Int64.fromString(balance),
      seqNum: xdr.Int64.fromString(seq.toString()),
      numSubEntries: 0,
      inflationDest: null,
      flags: 0,
      homeDomain: "",
      thresholds: Buffer.from([1, 0, 0, 0]),
      signers: [],
      ext: new xdr.AccountEntryExt(0),
    })
  );
const contractData = (key: StellarSdk.xdr.LedgerKey) =>
  xdr.LedgerEntryData.contractData(
    new xdr.ContractDataEntry({
      ext: new xdr.ExtensionPoint(0),
      contract: key.contractData().contract(),
      key: key.contractData().key(),
      durability: key.contractData().durability(),
      val: xdr.ScVal.scvU32(1),
    })
  );

let server: http.Server;
let rpcUrl: string;
let sequence: bigint;
let sent: StellarSdk.Transaction[];
let networkSettings: StellarSdk.xdr.LedgerEntryData[];
// When set, the guard's getLedgerEntries request fails with this message.
let entriesError: string | undefined;
// When set, getLedgerEntries doesn't return this entry.
let missingEntry: StellarSdk.xdr.LedgerKey | undefined;
// When set, the clock passes the validity window while the guard prepares the retry (its second settings request).
let windowEndsInRetryGuard: boolean;
let settingsRequests: number;
const realNow = Date.now;
// When set, a renewal falls due after the first simulation: the chain also needs RESERVED_B writable, and every
// later simulation writes it. The first transaction traps on it, and a retry can fix it.
let timingRace: boolean;
let simulations: number;
// When unset, the affected charge fails on chain too, so the transaction lands without the charge's writes.
let chargeGoesThrough: boolean;

const simulatedData = () => {
  const later = timingRace && simulations++ > 0;
  return new StellarSdk.SorobanDataBuilder()
    .setReadOnly(later ? [SUBSCRIBER_ACCOUNT, SERVICE, instanceKey()] : SIM_READ_ONLY)
    .setReadWrite(later ? [...SIM_READ_WRITE, OTHER_SUB, RESERVED_B] : SIM_READ_WRITE)
    .setResources(1_470_460, 1_000, 2_000)
    .build()
    .toXDR("base64");
};

const entryFor = (key: StellarSdk.xdr.LedgerKey): StellarSdk.xdr.LedgerEntryData | undefined => {
  const id = keyId(key);
  if (missingEntry && id === keyId(missingEntry)) return undefined;
  if (id === keyId(MERCHANT_ACCOUNT)) return accountData(merchant, sequence, "1000000000");
  if (id === keyId(SUBSCRIBER_ACCOUNT)) return accountData(subscriber, BigInt(1));
  if (id === keyId(SUBSCRIBER2_ACCOUNT)) return accountData(subscriber2, BigInt(1));
  if (
    [SUB, OTHER_SUB, SERVICE, ALLOWANCE, SUB2, RESERVED, RESERVED2, RESERVED_B, ALLOWANCE2, SAME_NUMBER_SERVICE].some(
      (k) => keyId(k) === id
    )
  ) {
    return contractData(key);
  }
  if (key.switch().name === "configSetting") {
    return networkSettings.find(
      (d) => d.configSetting().switch().value === key.configSetting().configSettingId().value
    );
  }
  return undefined;
};

const route = (method: string, params: Record<string, unknown>): unknown => {
  switch (method) {
    case "getLedgerEntries": {
      const keys = (params.keys as string[]).map((k) => xdr.LedgerKey.fromXDR(k, "base64"));
      if (keys.some((key) => key.switch().name === "configSetting")) {
        if (entriesError) return { error: { code: -32603, message: entriesError } };
        if (windowEndsInRetryGuard && ++settingsRequests === 2) Date.now = () => realNow() + 3_600_000;
      }
      const entries = keys.flatMap((key) => {
        const data = entryFor(key);
        return data ? [{ key: key.toXDR("base64"), xdr: data.toXDR("base64"), lastModifiedLedgerSeq: 100 }] : [];
      });
      return { result: { latestLedger: 110, entries } };
    }
    case "simulateTransaction":
      return {
        result: {
          latestLedger: 112,
          minResourceFee: "50000",
          transactionData: simulatedData(),
          events: [chargeFailedEvent().toXDR("base64")],
          results: [{ auth: [], xdr: resultScVal(0, 1).toXDR("base64") }],
        },
      };
    case "sendTransaction": {
      const tx = new StellarSdk.Transaction(params.transaction as string, PASSPHRASE);
      sent.push(tx);
      sequence = BigInt(tx.sequence);
      return { result: { status: "PENDING", hash: tx.hash().toString("hex"), latestLedger: 110 } };
    }
    case "getTransaction": {
      const tx = sent.find((t) => t.hash().toString("hex") === params.hash);
      if (!tx) return { result: { status: "NOT_FOUND", latestLedger: 111 } };
      // The chain lets the charge through: it traps unless the signed footprint can write what the charge writes.
      const writable = footprintAccess(tx.toEnvelope().v1().tx().ext().sorobanData());
      const lands =
        (!chargeGoesThrough || CHARGE_WRITES.every((key) => writable.get(keyId(key)) === "write")) &&
        (!timingRace || writable.get(keyId(RESERVED_B)) === "write");
      return lands
        ? {
            result: {
              status: "SUCCESS",
              txHash: params.hash,
              latestLedger: 112,
              ledger: 112,
              resultMetaXdr: successMetaXdr(),
            },
          }
        : {
            result: {
              status: "FAILED",
              txHash: params.hash,
              latestLedger: 112,
              ledger: 112,
              resultXdr: trappedResultXdr(),
              diagnosticEventsXdr: [
                timingRace
                  ? footprintEvent("trying to access contract data key outside of the footprint", [
                      new StellarSdk.Address(CONTRACT).toScVal(),
                      RESERVED_B.contractData().key(),
                    ])
                  : footprintEvent(),
              ],
            },
          };
    }
    default:
      return { error: { code: -32601, message: `method not found: ${method}` } };
  }
};

before(async () => {
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const request = JSON.parse(body) as { id: unknown; method: string; params: Record<string, unknown> };
      const reply = route(request.method, request.params) as Record<string, unknown>;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: request.id, ...reply }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  rpcUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const savedTiming = { ...retryTiming };
beforeEach(() => {
  sequence = BigInt(41);
  sent = [];
  networkSettings = settings();
  entriesError = undefined;
  missingEntry = undefined;
  windowEndsInRetryGuard = false;
  settingsRequests = 0;
  timingRace = false;
  simulations = 0;
  chargeGoesThrough = true;
  Object.assign(retryTiming, { catchUpMs: 2000, pollMs: 50 });
});
afterEach(() => {
  Object.assign(retryTiming, savedTiming);
  Date.now = realNow;
});

const run = (opts: { retry?: boolean; footprintGuard?: boolean }) =>
  SmartContract.Subscription.process(merchant.secret(), SERVICE_ID, 0, 20, {
    rpcUrl,
    networkPassphrase: PASSPHRASE,
    contractAddress: CONTRACT,
    ...opts,
  });

const rejection = async (promise: Promise<unknown>): Promise<PiSubscriptionError> => {
  let caught: unknown;
  await assert.rejects(promise, (err) => ((caught = err), true));
  assert.ok(caught instanceof PiSubscriptionError, String(caught));
  return caught;
};

const signedAccess = (tx: StellarSdk.Transaction) => footprintAccess(tx.toEnvelope().v1().tx().ext().sorobanData());

describe("Subscription.process with the footprint guard: all four option combinations", () => {
  it("guard off, retry off: sends once as simulated and the trap fails the call", async () => {
    const err = await rejection(run({}));
    assert.equal(err.code, "transaction_failed");
    assert.equal(sent.length, 1);
    assert.equal(err.guardFallback, undefined);
  });

  it("guard on, retry off: a charge that failed in simulation settles on the first send", async () => {
    const outcome = await run({ footprintGuard: true });
    assert.equal(sent.length, 1);
    assert.equal(outcome.result.charged, 1);
    assert.equal(outcome.guardFallback, undefined);
    const access = signedAccess(sent[0]);
    for (const key of CHARGE_WRITES) assert.equal(access.get(keyId(key)), "write");
    // Only what the affected transfer writes: other entries stay read-only.
    for (const key of [SERVICE, OTHER_SUB, instanceKey()]) assert.equal(access.get(keyId(key)), "read");
  });

  it("guard off, retry on: the fresh simulation is unchanged, so nothing more is sent", async () => {
    const err = await rejection(run({ retry: true }));
    assert.equal(err.code, "transaction_failed");
    assert.match(err.message, /not retried: a fresh simulation's footprint gains no access/);
    assert.equal(sent.length, 1);
  });

  it("guard on, retry on: lands on the first send, no retry needed", async () => {
    const outcome = await run({ footprintGuard: true, retry: true });
    assert.equal(sent.length, 1);
    assert.equal(outcome.firstAttempt, undefined);
  });
});

describe("Subscription.process with the footprint guard: fallbacks and bounds", () => {
  it("an unusable widening falls back, reports why, and produces no second send", async () => {
    networkSettings = settings({ txMaxWriteEntries: 3 });
    const err = await rejection(run({ footprintGuard: true, retry: true }));
    assert.equal(err.code, "transaction_failed");
    assert.equal(err.guardFallback, "fallback: the widened transaction exceeds txMaxWriteLedgerEntries");
    assert.match(err.message, /not retried/);
    assert.equal(sent.length, 1);
  });

  it("falls back when the widened envelope would exceed txMaxSizeBytes", async () => {
    networkSettings = settings({ txMaxSizeBytes: 400 });
    const err = await rejection(run({ footprintGuard: true }));
    assert.match(
      err.guardFallback ?? "",
      /^fallback: the widened transaction's envelope \(\d+ bytes\) exceeds txMaxSizeBytes$/
    );
    assert.equal(sent.length, 1);
  });

  it("falls back when the network lacks the settings it prices with", async () => {
    networkSettings = settings().slice(1);
    const err = await rejection(run({ footprintGuard: true }));
    assert.equal(err.guardFallback, "fallback: the network lacks the ConfigSetting entries the guard prices with");
    assert.equal(sent.length, 1);
  });

  it("bounds the signed fee increase, headroom included: over 1 Pi, nothing is sent", async () => {
    // Two written entries at 4,000,000 stroops each: 8,000,000 added before headroom, over 1 Pi only after it.
    networkSettings = settings({ feeWriteEntry: 4_000_000 });
    const err = await rejection(run({ footprintGuard: true }));
    assert.equal(err.code, "fee_too_high");
    assert.match(err.message + (err.detail ?? ""), /more than its 10000000 stroop bound/);
    assert.equal(sent.length, 0);
  });

  it("refuses a widened fee too large to sign, like one over the bound: nothing is sent", async () => {
    networkSettings = settings({ feeWriteEntry: 2_000_000_000 });
    const err = await rejection(run({ footprintGuard: true }));
    assert.equal(err.code, "fee_too_high");
    assert.match(err.message + (err.detail ?? ""), /doesn't fit a transaction .*Nothing was sent/);
    assert.equal(sent.length, 0);
  });

  it("reports a partial widening when the RPC server doesn't return every entry", async () => {
    missingEntry = SUBSCRIBER_ACCOUNT;
    const err = await rejection(run({ footprintGuard: true }));
    assert.equal(err.code, "transaction_failed");
    assert.match(err.guardFallback ?? "", /^partial: 1 of the 2 entries .* couldn't be read/);
    assert.equal(signedAccess(sent[0]).get(keyId(MERCHANT_ACCOUNT)), "write");
    assert.equal(sent.length, 1);
  });

  it("keeps an RPC error's URL out of the fallback reason", async () => {
    entriesError = "upstream https://user:pass@rpc.example/?apikey=SECRET timed out";
    const err = await rejection(run({ footprintGuard: true }));
    assert.equal(err.guardFallback, "fallback: getLedgerEntries: upstream <url> timed out");
    assert.equal(sent.length, 1);
  });

  it("keeps the signed fee increase to the widening's cost plus headroom", async () => {
    const outcome = await run({ footprintGuard: true });
    assert.ok(outcome);
    const fee = BigInt(sent[0].fee);
    const plain = BigInt(100000) + (BigInt(50000) * BigInt(150)) / BigInt(100);
    assert.ok(fee > plain, `${fee} <= ${plain}`);
    assert.ok(fee - plain <= BigInt(10_000_000));
  });
});

describe("Subscription.process with the footprint guard: a retry that is sent", () => {
  const TOO_MANY_WRITES = "fallback: the widened transaction exceeds txMaxWriteLedgerEntries";
  beforeEach(() => {
    timingRace = true;
  });

  it("guards the retry too, and names the first transaction", async () => {
    const outcome = await run({ footprintGuard: true, retry: true });
    assert.equal(sent.length, 2);
    const [first, second] = sent.map(signedAccess);
    // Both attempts are widened; only the retry can write the renewal that fell due.
    for (const key of CHARGE_WRITES) {
      assert.equal(first.get(keyId(key)), "write");
      assert.equal(second.get(keyId(key)), "write");
    }
    assert.equal(first.get(keyId(RESERVED_B)), undefined);
    assert.equal(second.get(keyId(RESERVED_B)), "write");
    assert.equal(outcome.txid, sent[1].hash().toString("hex"));
    assert.deepEqual(outcome.firstAttempt, { txid: sent[0].hash().toString("hex"), detail: "txFailed" });
    assert.equal(outcome.guardFallback, undefined);
  });

  it("sends no retry when the validity window ends while the guard prepares it", async () => {
    windowEndsInRetryGuard = true;
    const err = await rejection(run({ footprintGuard: true, retry: true }));
    assert.equal(err.code, "transaction_failed");
    assert.match(err.message, /not retried: the validity window ended/);
    assert.equal(sent.length, 1);
  });

  it("reports each attempt's fallback when the retry lands", async () => {
    networkSettings = settings({ txMaxWriteEntries: 3 });
    chargeGoesThrough = false;
    const outcome = await run({ footprintGuard: true, retry: true });
    assert.equal(sent.length, 2);
    assert.equal(outcome.guardFallback, TOO_MANY_WRITES);
    assert.deepEqual(outcome.firstAttempt, {
      txid: sent[0].hash().toString("hex"),
      detail: "txFailed",
      guardFallback: TOO_MANY_WRITES,
    });
  });

  it("reports each attempt's fallback when the retry fails too", async () => {
    networkSettings = settings({ txMaxWriteEntries: 3 });
    const err = await rejection(run({ footprintGuard: true, retry: true }));
    assert.equal(err.code, "transaction_failed");
    assert.equal(sent.length, 2);
    assert.equal(err.txid, sent[1].hash().toString("hex"));
    assert.equal(err.guardFallback, TOO_MANY_WRITES);
    assert.deepEqual(err.firstAttempt, {
      txid: sent[0].hash().toString("hex"),
      detail: "txFailed",
      guardFallback: TOO_MANY_WRITES,
    });
  });
});

describe("footprint guard units", () => {
  const simData = (readOnly = SIM_READ_ONLY, readWrite = SIM_READ_WRITE, archived: number[] = []) => {
    const built = new StellarSdk.SorobanDataBuilder()
      .setReadOnly(readOnly)
      .setReadWrite(readWrite)
      .setResources(1_000_000, 1_000, 2_000)
      .build();
    if (archived.length > 0) {
      built.ext(
        new xdr.SorobanTransactionDataExt(1, new xdr.SorobanResourcesExtV0({ archivedSorobanEntries: archived }))
      );
    }
    return new StellarSdk.SorobanDataBuilder(built);
  };
  const context = (events = [chargeFailedEvent()]) => ({
    merchant: merchant.publicKey(),
    contractAddress: CONTRACT,
    networkPassphrase: PASSPHRASE,
    events,
  });
  const costs = (over: Partial<NetworkCosts> = {}): NetworkCosts => ({
    txMaxInstructions: BigInt(100_000_000),
    txMaxWriteEntries: BigInt(50),
    txMaxWriteBytes: BigInt(130_000),
    txMaxDiskReadEntries: BigInt(100),
    txMaxDiskReadBytes: BigInt(200_000),
    txMaxFootprintEntries: BigInt(100),
    txMaxSizeBytes: BigInt(130_000),
    feeRatePerInstructionsIncrement: BigInt(25),
    feeWriteEntry: BigInt(10_000),
    feeWrite1Kb: BigInt(3_500),
    feeDiskReadEntry: BigInt(6_250),
    feeDiskRead1Kb: BigInt(1_786),
    feeTxSize1Kb: BigInt(1_624),
    feeHistorical1Kb: BigInt(16_235),
    ...over,
  });
  const entries = (keys: StellarSdk.xdr.LedgerKey[]) =>
    new Map<string, FetchedEntry>(
      keys.flatMap((key) => {
        const data = entryFor(key);
        return data ? [[keyId(key), { data, size: data.toXDR().length + 8 }] as [string, FetchedEntry]] : [];
      })
    );
  beforeEach(() => {
    sequence = BigInt(41);
    networkSettings = settings();
  });

  it("targets only what the affected transfer writes", () => {
    const targets = guardTargets(simData(), context()) as GuardTargets;
    assert.equal(targets.affected, 1);
    assert.deepEqual(new Set(targets.promote.map(keyId)), new Set([SUBSCRIBER_ACCOUNT].map(keyId)));
    assert.deepEqual(targets.add.map(keyId), [keyId(MERCHANT_ACCOUNT)]);
  });

  it("promotes the subscription's own entry when the simulation only read it", () => {
    const targets = guardTargets(simData([...SIM_READ_ONLY, SUB], [ALLOWANCE]), context()) as GuardTargets;
    assert.ok(targets.promote.some((k) => keyId(k) === keyId(SUB)));
    assert.ok(!targets.promote.some((k) => keyId(k) === keyId(OTHER_SUB)));
  });

  it("promotes only this subscription's Sub and SubReservedAmount, not other keys holding the same number", () => {
    const data = simData([...SIM_READ_ONLY, SUB, RESERVED, SAME_NUMBER_SERVICE], [ALLOWANCE]);
    const promoted = new Set((guardTargets(data, context()) as GuardTargets).promote.map(keyId));
    assert.ok(promoted.has(keyId(SUB)) && promoted.has(keyId(RESERVED)));
    assert.ok(!promoted.has(keyId(SAME_NUMBER_SERVICE)));
    assert.ok(!promoted.has(keyId(SERVICE)));
  });

  it("budgets every affected transfer in a batch", () => {
    const readOnly = [...SIM_READ_ONLY, SUBSCRIBER2_ACCOUNT, RESERVED, RESERVED2];
    const readWrite = [...SIM_READ_WRITE, SUB2, ALLOWANCE2];
    const events = [chargeFailedEvent(), chargeFailedEvent(subscriber2.publicKey(), SUB_ID + 2)];
    const targets = guardTargets(simData(readOnly, readWrite), context(events)) as GuardTargets;
    assert.equal(targets.affected, 2);
    assert.deepEqual(
      new Set(targets.promote.map(keyId)),
      new Set([SUBSCRIBER_ACCOUNT, SUBSCRIBER2_ACCOUNT, RESERVED, RESERVED2].map(keyId))
    );
    assert.deepEqual(targets.add.map(keyId), [keyId(MERCHANT_ACCOUNT)]);
    const data = simData(readOnly, readWrite);
    const plan = planWidening(data, targets, entries([...targets.promote, ...targets.add, ...readWrite]), costs());
    assert.ok(plan.widening);
    plan.widening.apply();
    // 600,000 instructions for each affected transfer, plus 50,000 for the added merchant account.
    assert.equal(data.build().resources().instructions(), 1_000_000 + 2 * 600_000 + 50_000);
  });

  it("leaves a contract subscriber's failed charge alone: its balance has no minimum reserve", () => {
    const owner = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 9));
    const data = simData(SIM_READ_ONLY, [SUB, allowanceKey(owner)]);
    assert.deepEqual(guardTargets(data, context([chargeFailedEvent(owner)])), {
      fallback: "fallback: the simulation shows no affected transfer",
    });
  });

  for (const [name, data, events] of [
    ["a failed count without a chg_fail event", simData(), [] as StellarSdk.xdr.DiagnosticEvent[]],
    ["a chg_fail event without an allowance read", simData(SIM_READ_ONLY, [SUB]), [chargeFailedEvent()]],
  ] as const) {
    it(`needs evidence of an affected transfer: not ${name}`, () => {
      assert.deepEqual(guardTargets(data, context([...events])), {
        fallback: "fallback: the simulation shows no affected transfer",
      });
    });
  }

  it("counts archived entries restored from disk against txMaxDiskReadEntries", () => {
    const targets = guardTargets(simData(), context()) as GuardTargets;
    const known = entries([...targets.promote, ...targets.add, ...SIM_READ_WRITE]);
    // Disk reads without archived entries: the subscriber's account plus the added merchant account.
    const limit = { txMaxDiskReadEntries: BigInt(2) };
    assert.ok(planWidening(simData(), targets, known, costs(limit)).widening);
    const withArchived = simData(SIM_READ_ONLY, SIM_READ_WRITE, [0]);
    assert.deepEqual(planWidening(withArchived, targets, known, costs(limit)), {
      widening: null,
      fallback: "fallback: the widened transaction exceeds txMaxDiskReadEntries",
    });
  });

  it("keeps the archived-entry indexes pointing at the same read-write entries", () => {
    const data = simData(SIM_READ_ONLY, SIM_READ_WRITE, [1]);
    const targets = guardTargets(data, context()) as GuardTargets;
    const plan = planWidening(data, targets, entries([...targets.promote, ...targets.add, ...SIM_READ_WRITE]), costs());
    assert.ok(plan.widening);
    plan.widening.apply();
    const built = data.build();
    assert.deepEqual(built.ext().resourceExt().archivedSorobanEntries(), [1]);
    assert.equal(keyId(built.resources().footprint().readWrite()[1]), keyId(ALLOWANCE));
  });

  it("widens without the entries it can't read, and says so", () => {
    const targets = guardTargets(simData(), context()) as GuardTargets;
    const all = [...targets.promote, ...targets.add, ...SIM_READ_WRITE];
    const complete = planWidening(simData(), targets, entries(all), costs());
    assert.ok(complete.widening);
    assert.equal(complete.partial, undefined);
    const partly = planWidening(
      simData(),
      targets,
      entries(all.filter((key) => keyId(key) !== keyId(SUBSCRIBER_ACCOUNT))),
      costs()
    );
    assert.ok(partly.widening);
    assert.equal(
      partly.partial,
      "partial: 1 of the 2 entries the affected transfers write couldn't be read, so the transaction was widened without them"
    );
  });

  it("falls back on a negative fee rate or entries it can't read", () => {
    const targets = guardTargets(simData(), context()) as GuardTargets;
    const known = entries([...targets.promote, ...targets.add, ...SIM_READ_WRITE]);
    assert.equal(
      planWidening(simData(), targets, known, costs({ feeWrite1Kb: BigInt(-1) })).fallback,
      "fallback: the network settings report a negative fee rate"
    );
    assert.equal(
      planWidening(simData(), targets, new Map(), costs()).fallback,
      "fallback: the entries the affected transfers write couldn't be read"
    );
  });
});
