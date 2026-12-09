import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import * as StellarSdk from "@stellar/stellar-sdk";
import { SmartContract } from "../src/subscription.js";
import { PiSubscriptionError } from "../src/PiSubscriptionError.js";

// Subscription.process end to end against a local JSON-RPC stub that stands in for the Soroban RPC server, so the
// path through @stellar/stellar-sdk's rpc.Server (its fetch-based JSON-RPC client and the raw answers it hands back)
// runs for real. subscription.test.ts covers the edge cases with the SDK's raw methods stubbed instead.

const { xdr } = StellarSdk;
const merchant = StellarSdk.Keypair.random();
const CONTRACT = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 2));
const SEQUENCE = "41";
const MIN_RESOURCE_FEE = "1000";
const RESULT = { charged: 2, failed: 1, skipped: 3, total: 6 };

const processResultScVal = () =>
  StellarSdk.nativeToScVal(RESULT, {
    type: {
      charged: ["symbol", "u32"],
      failed: ["symbol", "u32"],
      skipped: ["symbol", "u32"],
      total: ["symbol", "u32"],
    },
  });

const accountEntryXdr = () =>
  xdr.LedgerEntryData.account(
    new xdr.AccountEntry({
      accountId: merchant.xdrAccountId(),
      balance: xdr.Int64.fromString("1000000000"),
      seqNum: xdr.Int64.fromString(SEQUENCE),
      numSubEntries: 0,
      inflationDest: null,
      flags: 0,
      homeDomain: "",
      thresholds: Buffer.from([1, 0, 0, 0]),
      signers: [],
      ext: new xdr.AccountEntryExt(0),
    })
  ).toXDR("base64");

const resultMetaXdr = () =>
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
        returnValue: processResultScVal(),
        diagnosticEvents: [],
      }),
    })
  ).toXDR("base64");

type RpcCall = { method: string; params: Record<string, unknown> };
type RpcReply = { result: unknown } | { error: { code: number; message: string } };

let server: http.Server;
let rpcUrl: string;
let calls: RpcCall[];
let overrides: Partial<Record<string, (params: Record<string, unknown>) => RpcReply>>;

const route = ({ method, params }: RpcCall): RpcReply => {
  const override = overrides[method];
  if (override) return override(params);
  switch (method) {
    case "getLedgerEntries":
      return { result: { latestLedger: 100, entries: [{ key: params.keys, xdr: accountEntryXdr() }] } };
    case "simulateTransaction":
      return {
        result: {
          latestLedger: 100,
          minResourceFee: MIN_RESOURCE_FEE,
          transactionData: new StellarSdk.SorobanDataBuilder().build().toXDR("base64"),
          results: [{ auth: [], xdr: processResultScVal().toXDR("base64") }],
        },
      };
    case "sendTransaction":
      return { result: { status: "PENDING", hash: sentTransaction().hash().toString("hex"), latestLedger: 100 } };
    case "getTransaction":
      return {
        result: {
          status: "SUCCESS",
          txHash: sentTransaction().hash().toString("hex"),
          latestLedger: 101,
          ledger: 101,
          resultMetaXdr: resultMetaXdr(),
        },
      };
    default:
      return { error: { code: -32601, message: `method not found: ${method}` } };
  }
};

// The transaction the SDK sent with sendTransaction.
const sentTransaction = () => {
  const send = calls.find((c) => c.method === "sendTransaction");
  assert.ok(send, "no transaction was sent");
  return new StellarSdk.Transaction(send.params.transaction as string, "Pi Testnet");
};

before(async () => {
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const request = JSON.parse(body) as { id: unknown; method: string; params: Record<string, unknown> };
      calls.push({ method: request.method, params: request.params });
      const reply = route(request);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: request.id, ...reply }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  rpcUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  calls = [];
  overrides = {};
});

const options = () => ({ rpcUrl, networkPassphrase: "Pi Testnet", contractAddress: CONTRACT });

describe("Subscription.process against a Soroban RPC stub", () => {
  it("simulates, signs, sends and polls, and resolves with the txid, ledger and result", async () => {
    const outcome = await SmartContract.Subscription.process(merchant.secret(), 7, 0, 20, options());

    assert.deepEqual(
      calls.map((c) => c.method),
      ["getLedgerEntries", "simulateTransaction", "sendTransaction", "getTransaction"]
    );

    const tx = sentTransaction();
    assert.equal(outcome.txid, tx.hash().toString("hex"));
    assert.equal(calls[3].params.hash, outcome.txid);
    assert.equal(outcome.ledger, 101);
    assert.deepEqual(outcome.result, RESULT);

    assert.equal(tx.source, merchant.publicKey());
    assert.equal(tx.sequence, (BigInt(SEQUENCE) + BigInt(1)).toString());
    // Inclusion fee plus the simulated resource fee with 50% headroom.
    assert.equal(tx.fee, String(100000 + (Number(MIN_RESOURCE_FEE) * 3) / 2));
    assert.equal(tx.operations.length, 1);
    const call = (tx.operations[0] as StellarSdk.Operation.InvokeHostFunction).func.invokeContract();
    assert.equal(StellarSdk.StrKey.encodeContract(call.contractAddress().contractId() as unknown as Buffer), CONTRACT);
    assert.equal(call.functionName().toString(), "process");
    assert.deepEqual(
      call.args().map((arg) => StellarSdk.scValToNative(arg)),
      [merchant.publicKey(), BigInt(7), 0, 20]
    );
    assert.equal(tx.signatures.length, 1);
    assert.ok(merchant.verify(tx.hash(), tx.signatures[0].signature()));
  });

  it("simulate mode stops after the simulation and sends nothing", async () => {
    const result = await SmartContract.Subscription.process(merchant.secret(), 7, 0, 20, {
      ...options(),
      mode: "simulate",
    });

    assert.deepEqual(result, RESULT);
    assert.deepEqual(
      calls.map((c) => c.method),
      ["getLedgerEntries", "simulateTransaction"]
    );
  });

  it("reports a JSON-RPC error answer as rpc_error, before anything is signed", async () => {
    overrides.simulateTransaction = () => ({ error: { code: -32603, message: "internal error" } });

    await assert.rejects(SmartContract.Subscription.process(merchant.secret(), 7, 0, 20, options()), (err: unknown) => {
      assert.ok(err instanceof PiSubscriptionError);
      assert.equal(err.code, "rpc_error");
      assert.match(err.detail ?? "", /simulateTransaction: .*internal error/);
      return true;
    });
    assert.ok(!calls.some((c) => c.method === "sendTransaction"));
  });

  it("reports a rejected transaction with its result code", async () => {
    overrides.sendTransaction = () => ({
      result: {
        status: "ERROR",
        hash: sentTransaction().hash().toString("hex"),
        latestLedger: 100,
        errorResultXdr: new xdr.TransactionResult({
          feeCharged: xdr.Int64.fromString("0"),
          result: xdr.TransactionResultResult.txBadSeq(),
          ext: new xdr.TransactionResultExt(0),
        }).toXDR("base64"),
      },
    });

    await assert.rejects(SmartContract.Subscription.process(merchant.secret(), 7, 0, 20, options()), (err: unknown) => {
      assert.ok(err instanceof PiSubscriptionError);
      assert.equal(err.code, "transaction_rejected");
      assert.equal(err.detail, "txBadSeq");
      assert.equal(err.txid, sentTransaction().hash().toString("hex"));
      return true;
    });
    assert.ok(!calls.some((c) => c.method === "getTransaction"));
  });
});
