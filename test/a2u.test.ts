import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import * as StellarSdk from "@stellar/stellar-sdk";
import PiNetwork, { PiPaymentError } from "../src/index.js";
import { config } from "../src/config.js";
import type { PaymentDTO } from "../src/types/index.js";

// A2U end to end against a local HTTP stub that stands in for both the Pi Platform API and Horizon, so the path
// through @stellar/stellar-sdk's Horizon client (loadAccount, fetchBaseFee, fetchTimebounds, submitTransaction) runs
// for real: its fetch-based HTTP client, response parsing and server-time handling.

const API_KEY = "test-api-key";
const appWallet = StellarSdk.Keypair.random();
const user = StellarSdk.Keypair.random();
const PAYMENT_ID = "payment-123";
const SEQUENCE = "41";
const BASE_FEE = "100000";
const SERVER_DATE = Date.UTC(2030, 0, 1); // far from now, so the timebounds can only come from the Date header

const { xdr } = StellarSdk;

const payment = (): PaymentDTO => ({
  identifier: PAYMENT_ID,
  user_uid: "user-uid",
  amount: 1.5,
  memo: "Refund",
  metadata: {},
  from_address: appWallet.publicKey(),
  to_address: user.publicKey(),
  direction: "app_to_user",
  status: {
    developer_approved: true,
    transaction_verified: false,
    developer_completed: false,
    cancelled: false,
    user_cancelled: false,
  },
  transaction: null,
  created_at: "2030-01-01T00:00:00Z",
  network: "Pi Testnet",
});

const paymentSuccessResultXdr = () =>
  new xdr.TransactionResult({
    feeCharged: xdr.Int64.fromString(BASE_FEE),
    result: xdr.TransactionResultResult.txSuccess([
      xdr.OperationResult.opInner(xdr.OperationResultTr.payment(xdr.PaymentResult.paymentSuccess())),
    ]),
    ext: new xdr.TransactionResultExt(0),
  }).toXDR("base64");

type Request = { method: string; path: string; headers: http.IncomingHttpHeaders; body: string };
type Reply = { status: number; body: unknown };

let server: http.Server;
let requests: Request[];
let platformPayment: PaymentDTO;
let submitReply: (body: string) => Reply;

const route = (req: Request): Reply => {
  if (req.method === "GET" && req.path === `/v2/payments/${PAYMENT_ID}`) return { status: 200, body: platformPayment };
  if (req.method === "GET" && req.path === `/accounts/${appWallet.publicKey()}`) {
    return {
      status: 200,
      body: {
        id: appWallet.publicKey(),
        account_id: appWallet.publicKey(),
        sequence: SEQUENCE,
        subentry_count: 0,
        balances: [{ asset_type: "native", balance: "100.0000000" }],
        signers: [{ key: appWallet.publicKey(), weight: 1, type: "ed25519_public_key" }],
        thresholds: { low_threshold: 0, med_threshold: 0, high_threshold: 0 },
        flags: { auth_required: false, auth_revocable: false, auth_immutable: false, auth_clawback_enabled: false },
        data: {},
        _links: {},
      },
    };
  }
  if (req.method === "GET" && req.path === "/fee_stats")
    return { status: 200, body: { last_ledger_base_fee: BASE_FEE } };
  if (req.method === "GET" && req.path === "/") return { status: 200, body: {} };
  if (req.method === "POST" && req.path === "/transactions") return submitReply(req.body);
  return { status: 404, body: { title: "Resource Missing", status: 404 } };
};

// The transaction the SDK posted to /transactions.
const postedTransaction = () => {
  const post = requests.find((r) => r.method === "POST" && r.path === "/transactions");
  assert.ok(post, "no transaction was submitted");
  const envelope = new URLSearchParams(post.body).get("tx");
  assert.ok(envelope, "no transaction envelope in the form body");
  return new StellarSdk.Transaction(envelope, "Pi Testnet");
};

const saved = {
  testnetUrl: config.PI_BACKEND_HORIZON_TESTNET_URL,
  platformUrl: config.PI_BACKEND_PLATFORM_BASE_URL,
  allowHttp: StellarSdk.Config.isAllowHttp(),
};

before(async () => {
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const request = {
        method: req.method ?? "",
        path: new URL(req.url ?? "/", "http://stub").pathname,
        headers: req.headers,
        body,
      };
      requests.push(request);
      const reply = route(request);
      res.writeHead(reply.status, { "Content-Type": "application/json", Date: new Date(SERVER_DATE).toUTCString() });
      res.end(JSON.stringify(reply.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  config.PI_BACKEND_HORIZON_TESTNET_URL = url;
  config.PI_BACKEND_PLATFORM_BASE_URL = url;
  StellarSdk.Config.setAllowHttp(true); // the stub is plain http
});

after(async () => {
  config.PI_BACKEND_HORIZON_TESTNET_URL = saved.testnetUrl;
  config.PI_BACKEND_PLATFORM_BASE_URL = saved.platformUrl;
  StellarSdk.Config.setAllowHttp(saved.allowHttp);
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  requests = [];
  platformPayment = payment();
  submitReply = () => ({
    status: 200,
    body: {
      hash: postedTransaction().hash().toString("hex"),
      successful: true,
      ledger: 7,
      result_xdr: paymentSuccessResultXdr(),
    },
  });
});

describe("A2U submitPayment against a Horizon stub", () => {
  it("builds, signs and submits the payment, and resolves with the txid", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const pi = new PiNetwork(API_KEY, appWallet.secret());

    const txid = await pi.submitPayment(PAYMENT_ID);

    const platform = requests.find((r) => r.path === `/v2/payments/${PAYMENT_ID}`);
    assert.equal(platform?.headers.authorization, `Key ${API_KEY}`);
    assert.deepEqual(
      requests.map((r) => `${r.method} ${r.path}`),
      [
        `GET /v2/payments/${PAYMENT_ID}`,
        `GET /accounts/${appWallet.publicKey()}`, // loadAccount
        "GET /fee_stats", // fetchBaseFee
        "POST /transactions", // submitTransaction; fetchTimebounds reused the Date header of the earlier answers
      ]
    );

    const tx = postedTransaction();
    assert.equal(txid, tx.hash().toString("hex"));
    assert.equal(tx.source, appWallet.publicKey());
    assert.equal(tx.sequence, (BigInt(SEQUENCE) + BigInt(1)).toString());
    assert.equal(tx.fee, BASE_FEE);
    assert.equal(tx.memo.type, "text");
    assert.equal(tx.memo.value?.toString(), PAYMENT_ID);
    assert.equal(tx.timeBounds?.minTime, "0");
    assert.equal(Number(tx.timeBounds?.maxTime), SERVER_DATE / 1000 + config.PI_BACKEND_HORIZON_DEFAULT_TIMEBOUNDS);

    assert.equal(tx.operations.length, 1);
    const [op] = tx.operations;
    assert.equal(op.type, "payment");
    if (op.type !== "payment") return;
    assert.equal(op.destination, user.publicKey());
    assert.equal(op.amount, "1.5000000");
    assert.ok(op.asset.isNative());

    assert.equal(tx.signatures.length, 1);
    assert.ok(appWallet.verify(tx.hash(), tx.signatures[0].signature()));
  });

  it("throws a PiPaymentError, not a raw HTTP error, when Horizon rejects the transaction", async () => {
    submitReply = () => ({
      status: 400,
      body: {
        type: "https://stellar.org/horizon-errors/transaction_failed",
        title: "Transaction Failed",
        status: 400,
        detail: "The transaction failed when submitted to the stellar network.",
        extras: { result_codes: { transaction: "tx_failed", operations: ["op_underfunded"] } },
      },
    });
    const pi = new PiNetwork(API_KEY, appWallet.secret());

    // As in 0.1.x, a rejected submission is reported as unknown_error (the Horizon result codes aren't read).
    await assert.rejects(pi.submitPayment(PAYMENT_ID), (err: unknown) => {
      assert.ok(err instanceof PiPaymentError);
      assert.equal(err.code, "unknown_error");
      return true;
    });
    assert.ok(requests.some((r) => r.method === "POST" && r.path === "/transactions"));
  });

  it("keeps the signed transaction hash when Horizon times out", async () => {
    submitReply = () => ({ status: 504, body: { title: "Timeout", status: 504 } });
    const pi = new PiNetwork(API_KEY, appWallet.secret());

    await assert.rejects(pi.submitPayment(PAYMENT_ID), (err: unknown) => {
      assert.ok(err instanceof PiPaymentError);
      assert.equal(err.code, "unknown_error");
      assert.equal(err.paymentId, PAYMENT_ID);
      assert.equal(err.txid, postedTransaction().hash().toString("hex"));
      return true;
    });
  });

  it("rejects an unsuccessful transaction even if the response includes its ID", async () => {
    submitReply = () => {
      const hash = postedTransaction().hash().toString("hex");
      return { status: 200, body: { id: hash, hash, successful: false } };
    };
    const pi = new PiNetwork(API_KEY, appWallet.secret());

    await assert.rejects(pi.submitPayment(PAYMENT_ID), (err: unknown) => {
      assert.ok(err instanceof PiPaymentError);
      assert.equal(err.code, "unknown_error");
      assert.equal(err.txid, postedTransaction().hash().toString("hex"));
      return true;
    });
  });

  it("rejects a successful response for a different transaction", async () => {
    const hash = "ab".repeat(32);
    submitReply = () => ({ status: 200, body: { id: hash, hash, successful: true } });
    const pi = new PiNetwork(API_KEY, appWallet.secret());

    await assert.rejects(pi.submitPayment(PAYMENT_ID), (err: unknown) => {
      assert.ok(err instanceof PiPaymentError);
      assert.equal(err.code, "unknown_error");
      assert.equal(err.txid, postedTransaction().hash().toString("hex"));
      return true;
    });
  });

  it("refuses a seed that isn't the payment's from_address, before asking Horizon", async () => {
    const pi = new PiNetwork(API_KEY, StellarSdk.Keypair.random().secret());

    await assert.rejects(pi.submitPayment(PAYMENT_ID), (err: unknown) => {
      assert.ok(err instanceof PiPaymentError);
      assert.equal(err.code, "private_seed_mismatch");
      assert.equal(err.txid, undefined);
      return true;
    });
    assert.ok(!requests.some((r) => r.path.startsWith("/accounts/")));
  });

  it("refuses to resubmit a payment with an unverified linked transaction", async () => {
    const txid = "ab".repeat(32);
    platformPayment.transaction = { txid, verified: false, _link: `https://example.test/transactions/${txid}` };
    const pi = new PiNetwork(API_KEY, appWallet.secret());

    await assert.rejects(pi.submitPayment(PAYMENT_ID), (err: unknown) => {
      assert.ok(err instanceof PiPaymentError);
      assert.equal(err.code, "payment_already_has_linked_txid");
      assert.equal(err.paymentId, PAYMENT_ID);
      assert.equal(err.txid, txid);
      return true;
    });
    assert.deepEqual(
      requests.map((r) => `${r.method} ${r.path}`),
      [`GET /v2/payments/${PAYMENT_ID}`]
    );
  });
});
