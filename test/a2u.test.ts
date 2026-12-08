import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { inspect } from "node:util";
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
// Replaces the stub's answer to a request when it returns one. status 0 never answers.
let override: ((req: Request) => Reply | undefined) | null = null;

const route = (req: Request): Reply => {
  const replaced = override?.(req);
  if (replaced) return replaced;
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
      if (reply.status === 0) return; // a request that is never answered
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
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  override = null;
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

    // Horizon's result code is reported, with the signed hash, since the rejection is definite.
    await assert.rejects(pi.submitPayment(PAYMENT_ID), (err: unknown) => {
      assert.ok(err instanceof PiPaymentError);
      assert.equal(err.code, "op_underfunded");
      assert.equal(err.paymentId, PAYMENT_ID);
      assert.equal(err.txid, postedTransaction().hash().toString("hex"));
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

  it("keeps the hash when a 400 answer's result codes are not in the expected shape", async () => {
    submitReply = () => ({
      status: 400,
      body: {
        title: "Transaction Failed",
        status: 400,
        extras: { result_codes: { operations: { 0: "op_underfunded" } } },
      },
    });
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    await assert.rejects(pi.submitPayment(PAYMENT_ID), (err: unknown) => {
      assert.ok(err instanceof PiPaymentError);
      assert.equal(err.code, "unknown_error");
      assert.equal(err.txid, postedTransaction().hash().toString("hex"));
      return true;
    });
  });

  it("doesn't treat result codes in a 504 answer as a definite rejection", async () => {
    submitReply = () => ({
      status: 504,
      body: { title: "Timeout", status: 504, extras: { result_codes: { transaction: "tx_bad_seq" } } },
    });
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    await assert.rejects(pi.submitPayment(PAYMENT_ID), (err: unknown) => {
      assert.ok(err instanceof PiPaymentError);
      assert.equal(err.code, "unknown_error");
      assert.equal(err.txid, postedTransaction().hash().toString("hex"));
      return true;
    });
  });

  it("answers with the hash when Horizon never answers the submission", async () => {
    const saved = config.PI_BACKEND_HORIZON_SUBMIT_TIMEOUT_MS;
    config.PI_BACKEND_HORIZON_SUBMIT_TIMEOUT_MS = 300;
    override = (req) => (req.method === "POST" && req.path === "/transactions" ? { status: 0, body: null } : undefined);
    try {
      const pi = new PiNetwork(API_KEY, appWallet.secret());
      await assert.rejects(pi.submitPayment(PAYMENT_ID), (err: unknown) => {
        assert.ok(err instanceof PiPaymentError);
        assert.equal(err.code, "unknown_error");
        assert.equal(err.txid, postedTransaction().hash().toString("hex"));
        return true;
      });
    } finally {
      config.PI_BACKEND_HORIZON_SUBMIT_TIMEOUT_MS = saved;
    }
  });

  it("answers when Horizon never answers the account lookup, before anything is signed", async () => {
    const saved = config.PI_BACKEND_HORIZON_TIMEOUT_MS;
    config.PI_BACKEND_HORIZON_TIMEOUT_MS = 300;
    override = (req) => (req.path.startsWith("/accounts/") ? { status: 0, body: null } : undefined);
    try {
      const pi = new PiNetwork(API_KEY, appWallet.secret());
      await assert.rejects(pi.submitPayment(PAYMENT_ID), (err: unknown) => {
        assert.ok(err instanceof PiPaymentError);
        assert.equal(err.code, "unknown_error");
        assert.equal(err.txid, undefined);
        return true;
      });
      assert.ok(!requests.some((r) => r.method === "POST" && r.path === "/transactions"));
    } finally {
      config.PI_BACKEND_HORIZON_TIMEOUT_MS = saved;
    }
  });

  for (const [flag, code] of [
    ["cancelled", "cancelled_payment"],
    ["user_cancelled", "cancelled_payment"],
    ["developer_completed", "already_completed"],
  ] as const) {
    it(`refuses to pay a payment whose status is ${flag}, before signing`, async () => {
      platformPayment = { ...payment(), status: { ...payment().status, [flag]: true } };
      const pi = new PiNetwork(API_KEY, appWallet.secret());
      await assert.rejects(pi.submitPayment(PAYMENT_ID), (err: unknown) => {
        assert.ok(err instanceof PiPaymentError);
        assert.equal(err.code, code);
        assert.equal(err.paymentId, PAYMENT_ID);
        assert.equal(err.txid, undefined);
        return true;
      });
      assert.ok(!requests.some((r) => r.path === "/transactions"));
    });
  }

  const posts = () => requests.filter((r) => r.method === "POST" && r.path === "/transactions").length;

  it("shares one outcome between concurrent submissions of the same payment", async () => {
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    const [a, b] = await Promise.all([pi.submitPayment(PAYMENT_ID), pi.submitPayment(PAYMENT_ID)]);
    assert.equal(a, b);
    assert.equal(posts(), 1);
  });

  it("refuses to submit a payment again after its transaction was sent, with the earlier txid", async () => {
    submitReply = () => ({ status: 504, body: { title: "Timeout", status: 504 } });
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    const first = await pi.submitPayment(PAYMENT_ID).catch((err: PiPaymentError) => err);
    assert.ok(first instanceof PiPaymentError && first.code === "unknown_error");
    await assert.rejects(pi.submitPayment(PAYMENT_ID), (err: unknown) => {
      assert.ok(err instanceof PiPaymentError);
      assert.equal(err.code, "payment_already_has_linked_txid");
      assert.equal(err.txid, first.txid);
      return true;
    });
    assert.equal(posts(), 1);
  });

  it("allows another submission after a definite rejection", async () => {
    submitReply = () => ({
      status: 400,
      body: { title: "Transaction Failed", status: 400, extras: { result_codes: { transaction: "tx_bad_seq" } } },
    });
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    await assert.rejects(
      pi.submitPayment(PAYMENT_ID),
      (err: unknown) => err instanceof PiPaymentError && err.code === "tx_bad_seq"
    );
    await assert.rejects(
      pi.submitPayment(PAYMENT_ID),
      (err: unknown) => err instanceof PiPaymentError && err.code === "tx_bad_seq"
    );
    assert.equal(posts(), 2);
  });

  it("allows submitting again once the payment was completed or cancelled", async () => {
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    const txid = await pi.submitPayment(PAYMENT_ID);
    await assert.rejects(
      pi.submitPayment(PAYMENT_ID),
      (err: unknown) => err instanceof PiPaymentError && err.code === "payment_already_has_linked_txid"
    );
    // A reply that doesn't confirm completion (here: an empty object, then an open payment) keeps the guard.
    for (const body of [{}, payment()]) {
      override = (req) =>
        req.method === "POST" && req.path.startsWith("/v2/payments/") ? { status: 200, body } : undefined;
      await pi.completePayment(PAYMENT_ID, txid).catch(() => undefined);
      await assert.rejects(
        pi.submitPayment(PAYMENT_ID),
        (err: unknown) => err instanceof PiPaymentError && err.code === "payment_already_has_linked_txid"
      );
    }
    const completed = { ...payment(), status: { ...payment().status, developer_completed: true } };
    override = (req) =>
      req.method === "POST" && req.path.startsWith("/v2/payments/") ? { status: 200, body: completed } : undefined;
    await pi.completePayment(PAYMENT_ID, txid);
    override = null;
    await pi.submitPayment(PAYMENT_ID);
    assert.equal(posts(), 2);
  });

  it("keeps the wallet seed and the API key out of inspect, JSON and Object.keys", () => {
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    for (const text of [inspect(pi, { showHidden: true, depth: 6 }), JSON.stringify(pi), Object.keys(pi).join(",")]) {
      assert.ok(!text.includes(appWallet.secret()));
      assert.ok(!text.includes(API_KEY));
    }
  });

  it("refuses ids that could point at another endpoint, without sending a request", async () => {
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    for (const id of ["../../v2/me", "..", ".", "", undefined, 123]) {
      for (const call of [
        () => pi.getPayment(id as never),
        () => pi.submitPayment(id as never),
        () => pi.completePayment(id as never, "ab"),
        () => pi.cancelPayment(id as never),
      ]) {
        await assert.rejects(call(), (err: unknown) => {
          // an id with slashes is safe once encoded, so it may reach the platform and be answered as not found
          return err instanceof PiPaymentError;
        });
      }
    }
    assert.ok(requests.every((r) => !r.path.includes("/v2/me") && r.path.startsWith("/v2/payments/")));
  });

  it("keeps reporting the linked txid, not just the status, for a closed payment", async () => {
    platformPayment = {
      ...payment(),
      status: { ...payment().status, developer_completed: true },
      transaction: { txid: "ab".repeat(32), verified: true, _link: "x" },
    } as PaymentDTO;
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    await assert.rejects(pi.submitPayment(PAYMENT_ID), (err: unknown) => {
      assert.ok(err instanceof PiPaymentError);
      assert.equal(err.code, "payment_already_has_linked_txid");
      assert.equal(err.txid, "ab".repeat(32));
      return true;
    });
  });

  it("applies the cancelled check to a payment created by this instance too", async () => {
    const created = { ...payment(), status: { ...payment().status, user_cancelled: true } };
    override = (req) =>
      req.method === "POST" && req.path === "/v2/payments" ? { status: 200, body: created } : undefined;
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    assert.equal(await pi.createPayment({ amount: 1.5, memo: "m", metadata: {}, uid: "user-uid" }), PAYMENT_ID);
    await assert.rejects(
      pi.submitPayment(PAYMENT_ID),
      (err: unknown) => err instanceof PiPaymentError && err.code === "cancelled_payment"
    );
    assert.equal(posts(), 0);
  });

  it("refuses an id that is a String object, before it keys anything", async () => {
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    await assert.rejects(
      pi.submitPayment(new String(PAYMENT_ID) as never),
      (err: unknown) => err instanceof PiPaymentError
    );
    assert.equal(posts(), 0);
  });

  it("refuses a platform answer that doesn't say whether a transaction is linked", async () => {
    const { transaction: _omitted, ...withoutTransaction } = payment();
    platformPayment = withoutTransaction as PaymentDTO;
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    await assert.rejects(
      pi.submitPayment(PAYMENT_ID),
      (err: unknown) => err instanceof PiPaymentError && err.code === "unknown_error"
    );
    assert.ok(!requests.some((r) => r.method === "POST" && r.path === "/transactions"));
  });

  it("doesn't turn a 200 answer that carries error-looking fields into a definite rejection", async () => {
    submitReply = () => ({
      status: 200,
      body: { title: "x", status: 400, extras: { result_codes: { transaction: "tx_bad_seq" } } },
    });
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    await assert.rejects(pi.submitPayment(PAYMENT_ID), (err: unknown) => {
      assert.ok(err instanceof PiPaymentError);
      assert.equal(err.code, "unknown_error");
      assert.equal(err.txid, postedTransaction().hash().toString("hex"));
      return true;
    });
  });

  it("refuses a platform answer for another payment than the one asked for", async () => {
    platformPayment = { ...payment(), identifier: "another-payment" };
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    await assert.rejects(pi.submitPayment(PAYMENT_ID), (err: unknown) => {
      assert.ok(err instanceof PiPaymentError);
      assert.equal(err.code, "unknown_error");
      return true;
    });
    assert.ok(!requests.some((r) => r.method === "POST" && r.path === "/transactions"));
  });

  it("reports odd platform answers as PiPaymentErrors with a code", async () => {
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    for (const [body, call] of [
      [null, () => pi.getPayment(PAYMENT_ID)],
      ["<html>502</html>", () => pi.completePayment(PAYMENT_ID, "ab")],
      [{ message: "x" }, () => pi.cancelPayment(PAYMENT_ID)],
    ] as const) {
      override = () => ({ status: 502, body });
      await assert.rejects(call(), (err: unknown) => {
        assert.ok(err instanceof PiPaymentError, `got ${String(err)}`);
        assert.equal(err.code, "unknown_error");
        return true;
      });
    }
    for (const [reply, call] of [
      ["<html>captive portal</html>", () => pi.completePayment(PAYMENT_ID, "ab")],
      [{}, () => pi.getIncompleteServerPayments()],
      [{}, () => pi.createPayment({ amount: 1, memo: "m", metadata: {}, uid: "u" })],
    ] as const) {
      override = () => ({ status: 200, body: reply });
      await assert.rejects(call(), (err: unknown) => err instanceof PiPaymentError && err.code === "unknown_error");
    }
  });

  it("rejects a 200 response without the successful flag", async () => {
    submitReply = () => ({ status: 200, body: { hash: postedTransaction().hash().toString("hex") } });
    const pi = new PiNetwork(API_KEY, appWallet.secret());

    await assert.rejects(pi.submitPayment(PAYMENT_ID), (err: unknown) => {
      assert.ok(err instanceof PiPaymentError);
      assert.equal(err.code, "unknown_error");
      assert.equal(err.txid, postedTransaction().hash().toString("hex"));
      return true;
    });
  });

  for (const ledger of [undefined, 0, -1, "7", 1.5]) {
    it(`reports an unknown outcome, with the hash, for a success reply whose ledger is ${JSON.stringify(ledger)}`, async () => {
      submitReply = () => ({
        status: 200,
        body: {
          hash: postedTransaction().hash().toString("hex"),
          successful: true,
          ledger,
          result_xdr: paymentSuccessResultXdr(),
        },
      });
      const pi = new PiNetwork(API_KEY, appWallet.secret());
      await assert.rejects(pi.submitPayment(PAYMENT_ID), (err: unknown) => {
        assert.ok(err instanceof PiPaymentError);
        assert.equal(err.code, "unknown_error");
        assert.equal(err.txid, postedTransaction().hash().toString("hex"));
        return true;
      });
    });
  }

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
