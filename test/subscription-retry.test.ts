import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import * as StellarSdk from "@stellar/stellar-sdk";
import { SmartContract } from "../src/subscription.js";
import { PiSubscriptionError } from "../src/PiSubscriptionError.js";
import { footprintAccess, footprintTrapOf, retryTiming, retryWouldHelp } from "../src/retry.js";

// The opt-in retry of Subscription.process against one Soroban RPC emulator: the first transaction fails on chain
// with a footprint trap, and the emulator's later simulations decide whether a retry is sent.

const { xdr } = StellarSdk;
const merchant = StellarSdk.Keypair.random();
const CONTRACT = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 2));
const FAILED_LEDGER = 105;

const dataKey = (name: StellarSdk.xdr.ScVal) =>
  xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new StellarSdk.Address(CONTRACT).toScAddress(),
      key: name,
      durability: xdr.ContractDataDurability.persistent(),
    })
  );
const KEY_A = dataKey(xdr.ScVal.scvU32(1));
const NAMED = xdr.ScVal.scvU32(2); // the entry the footprint error names
const KEY_B = dataKey(NAMED);

const resultScVal = (charged: number) =>
  StellarSdk.nativeToScVal(
    { charged, failed: 0, skipped: 0, total: 3 },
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

const diagnostic = (data: StellarSdk.xdr.ScVal) =>
  new xdr.DiagnosticEvent({
    inSuccessfulContractCall: false,
    event: new xdr.ContractEvent({
      ext: new xdr.ExtensionPoint(0),
      contractId: null,
      type: xdr.ContractEventType.diagnostic(),
      body: new xdr.ContractEventBody(0, new xdr.ContractEventV0({ topics: [xdr.ScVal.scvSymbol("error")], data })),
    }),
  }).toXDR("base64");

const footprintEvent = (named?: StellarSdk.xdr.ScVal) =>
  diagnostic(
    xdr.ScVal.scvVec([
      xdr.ScVal.scvString("trying to access contract data key outside of the footprint"),
      ...(named ? [new StellarSdk.Address(CONTRACT).toScVal(), named] : []),
    ])
  );

const successMetaXdr = (charged: number) =>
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
        returnValue: resultScVal(charged),
        diagnosticEvents: [],
      }),
    })
  ).toXDR("base64");

type Simulation = {
  charged: number;
  writable: StellarSdk.xdr.LedgerKey[];
  readOnly?: StellarSdk.xdr.LedgerKey[];
  latestLedger: number;
  delayMs?: number;
  // Instead of a result: a simulation error, or a resource fee too large to sign.
  error?: string;
  minResourceFee?: string;
};

let server: http.Server;
let rpcUrl: string;
let sequence: bigint;
let sent: StellarSdk.Transaction[];
let simulations: number;
let firstSimulation: Simulation;
let laterSimulation: Simulation;
let firstOutcome: "trapped" | "sendError";
// When set, the first getTransaction answer is a success about another transaction.
let foreignAnswer: boolean;
// How the retry ends on chain.
let retryOutcome: "success" | "failed";
// When the emulator reported the first failure: the catch-up starts right after.
let failedAt: number;
// When set, the account's sequence number stays older than the first transaction's.
let staleSequence: boolean;
// When set, the clock jumps past the validity window as the fresh simulation is answered.
let windowEndsDuringRetry: boolean;
const realNow = Date.now;

const accountEntryXdr = () =>
  xdr.LedgerEntryData.account(
    new xdr.AccountEntry({
      accountId: merchant.xdrAccountId(),
      balance: xdr.Int64.fromString("1000000000"),
      seqNum: xdr.Int64.fromString((staleSequence && sent.length > 0 ? 40n : sequence).toString()),
      numSubEntries: 0,
      inflationDest: null,
      flags: 0,
      homeDomain: "",
      thresholds: Buffer.from([1, 0, 0, 0]),
      signers: [],
      ext: new xdr.AccountEntryExt(0),
    })
  ).toXDR("base64");

const route = async (method: string, params: Record<string, unknown>): Promise<unknown> => {
  switch (method) {
    case "getLedgerEntries":
      return { result: { latestLedger: 110, entries: [{ key: params.keys, xdr: accountEntryXdr() }] } };
    case "simulateTransaction": {
      const sim = simulations++ === 0 ? firstSimulation : laterSimulation;
      if (sim.delayMs) await new Promise((resolve) => setTimeout(resolve, sim.delayMs));
      if (sim === laterSimulation && windowEndsDuringRetry) Date.now = () => realNow() + 3_600_000;
      if (sim.error) return { result: { latestLedger: sim.latestLedger, error: sim.error } };
      return {
        result: {
          latestLedger: sim.latestLedger,
          minResourceFee: sim.minResourceFee ?? "1000",
          transactionData: new StellarSdk.SorobanDataBuilder()
            .setReadOnly(sim.readOnly ?? [])
            .setReadWrite(sim.writable)
            .build()
            .toXDR("base64"),
          results: [{ auth: [], xdr: resultScVal(sim.charged).toXDR("base64") }],
        },
      };
    }
    case "sendTransaction": {
      const tx = new StellarSdk.Transaction(params.transaction as string, "Pi Testnet");
      sent.push(tx);
      if (firstOutcome === "sendError" && sent.length === 1) return { error: { code: -1, message: "lost" } };
      sequence = BigInt(tx.sequence);
      return { result: { status: "PENDING", hash: tx.hash().toString("hex"), latestLedger: 104 } };
    }
    case "getTransaction": {
      if (foreignAnswer) {
        foreignAnswer = false;
        return { result: { status: "SUCCESS", txHash: "ab".repeat(32), ledger: 1, resultMetaXdr: successMetaXdr(9) } };
      }
      const index = sent.findIndex((tx) => tx.hash().toString("hex") === params.hash);
      if (index === 0) {
        failedAt = Date.now();
        return {
          result: {
            status: "FAILED",
            txHash: params.hash,
            latestLedger: FAILED_LEDGER,
            ledger: FAILED_LEDGER,
            resultXdr: trappedResultXdr(),
            diagnosticEventsXdr: [footprintEvent(NAMED)],
          },
        };
      }
      if (retryOutcome === "failed") {
        return {
          result: { status: "FAILED", txHash: params.hash, ledger: FAILED_LEDGER + 2, resultXdr: trappedResultXdr() },
        };
      }
      return {
        result: {
          status: "SUCCESS",
          txHash: params.hash,
          latestLedger: FAILED_LEDGER + 2,
          ledger: FAILED_LEDGER + 2,
          resultMetaXdr: successMetaXdr(laterSimulation.charged),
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
    req.on("end", async () => {
      const request = JSON.parse(body) as { id: unknown; method: string; params: Record<string, unknown> };
      const reply = (await route(request.method, request.params)) as Record<string, unknown>;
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
  sequence = 41n;
  sent = [];
  simulations = 0;
  firstSimulation = { charged: 1, writable: [KEY_A], latestLedger: 100 };
  laterSimulation = { charged: 2, writable: [KEY_A, KEY_B], latestLedger: FAILED_LEDGER };
  firstOutcome = "trapped";
  foreignAnswer = false;
  retryOutcome = "success";
  staleSequence = false;
  windowEndsDuringRetry = false;
});
afterEach(() => {
  Object.assign(retryTiming, savedTiming);
  Date.now = realNow;
});

const run = (retry?: boolean) =>
  SmartContract.Subscription.process(merchant.secret(), 7, 0, 20, {
    rpcUrl,
    networkPassphrase: "Pi Testnet",
    contractAddress: CONTRACT,
    ...(retry === undefined ? {} : { retry }),
  });

const failsWith = async (promise: Promise<unknown>, code: string, message: RegExp) => {
  let caught: unknown;
  await assert.rejects(promise, (err) => ((caught = err), true));
  assert.ok(caught instanceof PiSubscriptionError, String(caught));
  assert.equal(caught.code, code);
  assert.match(caught.message, message);
  return caught;
};

describe("Subscription.process retry against an RPC emulator", () => {
  it("recovers a confirmed footprint trap with one second send in the same window", async () => {
    const outcome = await run(true);
    assert.equal(sent.length, 2);
    const [first, second] = sent;
    assert.equal(outcome.txid, second.hash().toString("hex"));
    assert.deepEqual(outcome.firstAttempt, { txid: first.hash().toString("hex"), detail: "txFailed" });
    assert.equal(outcome.result.charged, 2);
    assert.equal(BigInt(second.sequence), BigInt(first.sequence) + 1n);
    assert.equal(second.timeBounds?.maxTime, first.timeBounds?.maxTime);
    // The retry's fee is assembled like the first one's: inclusion fee plus the simulated resource fee with 50% headroom.
    assert.equal(second.fee, String(100000 + (1000 * 3) / 2));
    assert.equal(first.fee, second.fee);
    assert.deepEqual(
      footprintAccess(second.toEnvelope().v1().tx().ext().sorobanData()),
      new Map([KEY_A, KEY_B].map((k) => [k.toXDR("base64"), "write"]))
    );
  });

  it("retries when the charged count is unchanged but the named entry becomes writable", async () => {
    // A renewal that fell due and then failed still writes its subscription (auto-renewal off).
    laterSimulation = { ...laterSimulation, charged: 1 };
    const outcome = await run(true);
    assert.equal(sent.length, 2);
    assert.equal(outcome.result.charged, 1);
    assert.ok(outcome.firstAttempt);
  });

  it("ignores an answer about another transaction while it waits", async () => {
    foreignAnswer = true;
    await failsWith(run(), "transaction_failed", /./);
    assert.equal(sent.length, 1);
  });

  it("keeps firstAttempt on the error when the retry fails too", async () => {
    retryOutcome = "failed";
    const err = await failsWith(run(true), "transaction_failed", /retried once: the first attempt/);
    assert.equal(sent.length, 2);
    assert.equal(err.txid, sent[1].hash().toString("hex"));
    assert.deepEqual(err.firstAttempt, { txid: sent[0].hash().toString("hex"), detail: "txFailed" });
  });

  it("doesn't retry unless asked", async () => {
    await failsWith(run(), "transaction_failed", /^(?!.*not retried)/);
    assert.equal(sent.length, 1);
  });

  it("sends nothing more when the fresh simulation's footprint is unchanged", async () => {
    laterSimulation = { charged: 2, writable: [KEY_A], latestLedger: FAILED_LEDGER };
    await failsWith(run(true), "transaction_failed", /not retried: a fresh simulation's footprint gains no access/);
    assert.equal(sent.length, 1);
  });

  it("sends nothing more when the first outcome is unknown", async () => {
    firstOutcome = "sendError";
    await failsWith(run(true), "transaction_not_confirmed", /./);
    assert.equal(sent.length, 1);
  });

  it("ends the catch-up at the same deadline whether the RPC stays behind or its last request times out", async () => {
    Object.assign(retryTiming, { catchUpMs: 300, pollMs: 50 });
    laterSimulation = { ...laterSimulation, latestLedger: FAILED_LEDGER - 1 };
    const behind = await failsWith(
      run(true),
      "transaction_failed",
      /not retried: the RPC server didn't reach ledger 105 within 0.3 s/
    );
    assert.equal(sent.length, 1);

    sent = [];
    simulations = 0;
    laterSimulation = { ...laterSimulation, latestLedger: FAILED_LEDGER, delayMs: 600 };
    const timedOut = await failsWith(
      run(true),
      "transaction_failed",
      /not retried: the RPC server didn't reach ledger 105 within 0.3 s/
    );
    assert.equal(sent.length, 1);
    // The held simulation (600 ms) didn't outlive the 300 ms deadline.
    assert.ok(Date.now() - failedAt < 550, `catch-up took ${Date.now() - failedAt} ms`);
    assert.equal(behind.firstAttempt, undefined);
    assert.equal(timedOut.firstAttempt, undefined);
  });

  it("sends nothing more while the account's sequence number is older than the failed transaction", async () => {
    Object.assign(retryTiming, { catchUpMs: 300, pollMs: 50 });
    staleSequence = true;
    await failsWith(
      run(true),
      "transaction_failed",
      /not retried: .*sequence number is older than the failed transaction/
    );
    assert.equal(sent.length, 1);
  });

  it("sends nothing more when the fresh simulation fails", async () => {
    laterSimulation = { ...laterSimulation, error: "HostError: Error(Contract, #3)" };
    await failsWith(run(true), "transaction_failed", /not retried: the fresh simulation failed/);
    assert.equal(sent.length, 1);
  });

  it("sends nothing more when the retry can't be prepared", async () => {
    laterSimulation = { ...laterSimulation, minResourceFee: "4294967295" };
    await failsWith(run(true), "transaction_failed", /not retried: the retry couldn't be prepared/);
    assert.equal(sent.length, 1);
  });

  it("sends nothing more once the validity window has ended", async () => {
    windowEndsDuringRetry = true;
    await failsWith(run(true), "transaction_failed", /not retried: the validity window ended/);
    assert.equal(sent.length, 1);
  });
});

describe("retry eligibility", () => {
  const failed = (extra: Record<string, unknown> = {}) => ({
    status: "FAILED",
    txHash: "cd".repeat(32),
    ledger: FAILED_LEDGER,
    resultXdr: trappedResultXdr(),
    diagnosticEventsXdr: [footprintEvent(NAMED)],
    ...extra,
  });

  it("confirms a footprint trap and the value it names", () => {
    const trap = footprintTrapOf(failed());
    assert.ok(!("notEligible" in trap));
    assert.equal(trap.ledger, FAILED_LEDGER);
    assert.deepEqual(
      trap.named.map((v) => v.toXDR("base64")),
      [new StellarSdk.Address(CONTRACT).toScVal(), NAMED].map((v) => v.toXDR("base64"))
    );
  });

  for (const [name, raw] of [
    ["a success", { ...failed(), status: "SUCCESS" }],
    ["another failure", failed({ resultXdr: undefined })],
    ["an unreadable ledger", failed({ ledger: undefined })],
    ["no diagnostic events", failed({ diagnosticEventsXdr: [] })],
    ["a reply that doesn't name the transaction", failed({ txHash: undefined })],
    [
      "the text in a contract event",
      failed({
        diagnosticEventsXdr: [
          new xdr.DiagnosticEvent({
            inSuccessfulContractCall: false,
            event: new xdr.ContractEvent({
              ext: new xdr.ExtensionPoint(0),
              contractId: null,
              type: xdr.ContractEventType.contract(),
              body: new xdr.ContractEventBody(
                0,
                new xdr.ContractEventV0({
                  topics: [xdr.ScVal.scvSymbol("error")],
                  data: xdr.ScVal.scvString("outside of the footprint"),
                })
              ),
            }),
          }).toXDR("base64"),
        ],
      }),
    ],
    [
      "diagnostics about something else",
      failed({ diagnosticEventsXdr: [diagnostic(xdr.ScVal.scvString("out of budget"))] }),
    ],
  ] as const) {
    it(`doesn't treat ${name} as a footprint trap`, () => {
      assert.ok("notEligible" in footprintTrapOf(raw as Record<string, unknown>));
    });
  }

  const fp = (writable: StellarSdk.xdr.LedgerKey[], readOnly: StellarSdk.xdr.LedgerKey[] = []) =>
    footprintAccess(new StellarSdk.SorobanDataBuilder().setReadOnly(readOnly).setReadWrite(writable));
  const trap = { ledger: FAILED_LEDGER, named: [NAMED] };
  const KEY_C = dataKey(xdr.ScVal.scvU32(9));

  it("retries when the named entry becomes writable, whatever the charged count", () => {
    assert.equal(retryWouldHelp(trap, fp([KEY_A]), fp([KEY_A, KEY_B])), true);
  });

  it("retries when the named entry is upgraded from read to write", () => {
    assert.equal(retryWouldHelp(trap, fp([KEY_A], [KEY_B]), fp([KEY_A, KEY_B])), true);
  });

  it("retries a membership change: a new read only, with no named entry", () => {
    assert.equal(retryWouldHelp({ ...trap, named: [] }, fp([KEY_A]), fp([KEY_A], [KEY_C])), true);
  });

  it("doesn't retry an unchanged footprint when the failure names no entry", () => {
    assert.deepEqual(retryWouldHelp({ ...trap, named: [] }, fp([KEY_A], [KEY_C]), fp([KEY_A], [KEY_C])), {
      notEligible: "a fresh simulation's footprint gains no access",
    });
  });

  it("matches an account the error names by its address", () => {
    const account = StellarSdk.Keypair.random();
    const accountKey = xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: account.xdrAccountId() }));
    const named = new StellarSdk.Address(account.publicKey()).toScVal();
    assert.equal(retryWouldHelp({ ledger: 1, named: [named] }, fp([KEY_A]), fp([KEY_A, accountKey])), true);
  });

  it("doesn't match the named key in another contract's storage", () => {
    const other = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 7));
    const otherKey = xdr.LedgerKey.contractData(
      new xdr.LedgerKeyContractData({
        contract: new StellarSdk.Address(other).toScAddress(),
        key: NAMED,
        durability: xdr.ContractDataDurability.persistent(),
      })
    );
    const named = [new StellarSdk.Address(CONTRACT).toScVal(), NAMED];
    assert.ok(retryWouldHelp({ ledger: 1, named }, fp([KEY_A]), fp([KEY_A, otherKey])) !== true);
    assert.equal(retryWouldHelp({ ledger: 1, named }, fp([KEY_A]), fp([KEY_A, KEY_B])), true);
  });

  for (const [name, first, next] of [
    ["an unchanged footprint", fp([KEY_A, KEY_B]), fp([KEY_A, KEY_B])],
    ["a write downgraded to a read", fp([KEY_A, KEY_B]), fp([KEY_A], [KEY_B])],
    ["an unrelated gain when the failure names a different entry", fp([KEY_A]), fp([KEY_A, KEY_C])],
    ["the named entry still missing", fp([KEY_A]), fp([KEY_A], [KEY_C])],
  ] as const) {
    it(`doesn't retry with ${name}`, () => {
      assert.ok(retryWouldHelp(trap, first, next) !== true);
    });
  }
});
