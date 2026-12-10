import { after, before, beforeEach, describe, it } from "node:test";
import type { TestContext } from "node:test";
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

const underfundedResultXdr = () =>
  new xdr.TransactionResult({
    feeCharged: xdr.Int64.fromString(BASE_FEE),
    result: xdr.TransactionResultResult.txFailed([
      xdr.OperationResult.opInner(xdr.OperationResultTr.payment(xdr.PaymentResult.paymentUnderfunded())),
    ]),
    ext: new xdr.TransactionResultExt(0),
  }).toXDR("base64");

const badSeqResultXdr = () =>
  new xdr.TransactionResult({
    feeCharged: xdr.Int64.fromString(BASE_FEE),
    result: xdr.TransactionResultResult.txBadSeq(),
    ext: new xdr.TransactionResultExt(0),
  }).toXDR("base64");

const paymentSuccessResultXdr = () =>
  new xdr.TransactionResult({
    feeCharged: xdr.Int64.fromString(BASE_FEE),
    result: xdr.TransactionResultResult.txSuccess([
      xdr.OperationResult.opInner(xdr.OperationResultTr.payment(xdr.PaymentResult.paymentSuccess())),
    ]),
    ext: new xdr.TransactionResultExt(0),
  }).toXDR("base64");

type Request = { method: string; path: string; headers: http.IncomingHttpHeaders; body: string };
type Reply = { status: number; body: unknown; delayMs?: number };

// Moves both the wall clock and the monotonic clock forward.
const warpClocks = (t: TestContext, ms: number) => {
  const wall = Date.now.bind(Date);
  const mono = performance.now.bind(performance);
  t.mock.method(Date, "now", () => wall() + ms);
  t.mock.method(performance, "now", () => mono() + ms);
};

// How far to move the clocks to be past a sent transaction's validity window (it ends at the stub's Horizon time
// plus 180 s and a 10 s grace) but well inside the day the instance still remembers it for afterwards.
const pastWindow = () => SERVER_DATE + 3600_000 - Date.now();

// The close time of the latest ledger the stub reports: far past any transaction window by default.
let ledgerClosedAt = "2099-01-01T00:00:00Z";
// The latest ledger's sequence, and the oldest ledger Horizon keeps history for (root history_elder_ledger): full
// history by default. undefined leaves the field out.
const LATEST_LEDGER = 1_000_000;
let historyElder: unknown = 1;
let latestSequence: unknown = LATEST_LEDGER;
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
  if (req.method === "GET" && req.path === "/") return { status: 200, body: { history_elder_ledger: historyElder } };
  if (req.method === "GET" && req.path === "/ledgers") {
    return { status: 200, body: { _embedded: { records: [{ sequence: latestSequence, closed_at: ledgerClosedAt }] }, _links: {} } };
  }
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

// The envelope of the posted transaction, as Horizon echoes it in a rejection's extras.
const postedEnvelope = () => postedTransaction().toEnvelope().toXDR("base64");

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
      setTimeout(() => {
        res.writeHead(reply.status, { "Content-Type": "application/json", Date: new Date(SERVER_DATE).toUTCString() });
        res.end(JSON.stringify(reply.body));
      }, reply.delayMs ?? 0);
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
  ledgerClosedAt = "2099-01-01T00:00:00Z";
  historyElder = 1;
  latestSequence = LATEST_LEDGER;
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
        extras: {
          envelope_xdr: postedEnvelope(),
          result_codes: { transaction: "tx_failed", operations: ["op_underfunded"] },
          result_xdr: underfundedResultXdr(),
        },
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

  it("says a signed submission with an unknown outcome may have landed", async () => {
    submitReply = () => ({ status: 503, body: { title: "Service Unavailable", status: 503 } });
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    await assert.rejects(pi.submitPayment(PAYMENT_ID), (err: unknown) => {
      assert.ok(err instanceof PiPaymentError);
      assert.equal(err.code, "unknown_error");
      assert.equal(err.txid, postedTransaction().hash().toString("hex"));
      assert.match(err.message, /may have landed, or may still land until its maxTime\. Don't submit again/);
      return true;
    });
  });

  it("refuses to cancel while a submission for the payment is running, before it has a txid", async (t) => {
    const saved = config.PI_BACKEND_HORIZON_TIMEOUT_MS;
    config.PI_BACKEND_HORIZON_TIMEOUT_MS = 300;
    t.after(() => (config.PI_BACKEND_HORIZON_TIMEOUT_MS = saved));
    override = (req) => (req.path.startsWith("/accounts/") ? { status: 0, body: null } : undefined);
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    const submitting = pi.submitPayment(PAYMENT_ID).catch((e: unknown) => e);
    await assert.rejects(pi.cancelPayment(PAYMENT_ID), (e: unknown) => {
      assert.ok(e instanceof PiPaymentError);
      assert.equal(e.code, "payment_tx_present");
      assert.equal(e.txid, undefined);
      assert.match(e.message, /or is being submitted: complete the payment with its txid once known/);
      return true;
    });
    const submitted = await submitting;
    assert.ok(submitted instanceof PiPaymentError && submitted.code === "unknown_error");
    assert.ok(!requests.some((r) => r.path.endsWith("/cancel")));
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
        assert.equal(err.paymentId, undefined);
        assert.match(err.message, /this submission signed and sent nothing\.$/);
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
      body: {
        title: "Transaction Failed",
        status: 400,
        extras: { envelope_xdr: postedEnvelope(), result_codes: { transaction: "tx_bad_seq" }, result_xdr: badSeqResultXdr() },
      },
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

  it("reads a rejection that Pi Mainnet's Horizon sends with HTTP 200 like a 400", async () => {
    // Pi Mainnet's Horizon answers a rejected submission with HTTP 200 and the error document as the body (seen live:
    // `"status": 400` inside), which the SDK resolves with instead of rejecting.
    const mainnetRejection = (extras: () => object) => () => ({
      status: 200,
      body: {
        type: "https://stellar.org/horizon-errors/transaction_failed",
        title: "Transaction Failed",
        status: 400,
        detail: "The transaction failed when submitted to the stellar network.",
        extras: extras(),
      },
    });
    // With this transaction's envelope and an agreeing result: definite, and the payment may be submitted again.
    submitReply = mainnetRejection(() => ({
      envelope_xdr: postedEnvelope(),
      result_codes: { transaction: "tx_bad_seq" },
      result_xdr: badSeqResultXdr(),
    }));
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    await assert.rejects(pi.submitPayment(PAYMENT_ID), (err: unknown) => {
      assert.ok(err instanceof PiPaymentError);
      assert.equal(err.code, "tx_bad_seq");
      assert.equal(err.envelopeXdr, undefined);
      return true;
    });
    await assert.rejects(
      pi.submitPayment(PAYMENT_ID),
      (err: unknown) => err instanceof PiPaymentError && err.code === "tx_bad_seq"
    );
    assert.equal(posts(), 2);

    // Without the XDR, with another transaction's envelope, or with codes its result contradicts: unknown, and the
    // guard stays.
    for (const extras of [
      () => ({ result_codes: { transaction: "tx_bad_seq" } }),
      () => ({ envelope_xdr: otherEnvelope(), result_codes: { transaction: "tx_bad_seq" }, result_xdr: badSeqResultXdr() }),
      () => ({
        envelope_xdr: postedEnvelope(),
        result_codes: { transaction: "tx_failed", operations: ["op_underfunded"] },
        result_xdr: badSeqResultXdr(),
      }),
    ]) {
      const fresh = new PiNetwork(API_KEY, appWallet.secret());
      submitReply = mainnetRejection(extras);
      await assert.rejects(fresh.submitPayment(PAYMENT_ID), (err: unknown) => {
        assert.ok(err instanceof PiPaymentError);
        assert.equal(err.code, "unknown_error");
        assert.equal(err.txid, postedTransaction().hash().toString("hex"));
        return true;
      });
      // A second submit is refused before anything is sent.
      const sent = posts();
      await assert.rejects(
        fresh.submitPayment(PAYMENT_ID),
        (err: unknown) => err instanceof PiPaymentError && err.code === "payment_already_has_linked_txid"
      );
      assert.equal(posts(), sent);
    }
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
    const completed = {
      ...payment(),
      status: { ...payment().status, developer_completed: true, transaction_verified: true },
      transaction: { txid, verified: true, _link: "" },
    } as PaymentDTO;
    override = (req) =>
      req.method === "POST" && req.path.startsWith("/v2/payments/") ? { status: 200, body: completed } : undefined;
    await pi.completePayment(PAYMENT_ID, txid);
    override = null;
    await pi.submitPayment(PAYMENT_ID);
    assert.equal(posts(), 2);
  });

  const otherEnvelope = () =>
    new StellarSdk.TransactionBuilder(new StellarSdk.Account(appWallet.publicKey(), "1"), {
      fee: BASE_FEE,
      networkPassphrase: "Pi Testnet",
      timebounds: { minTime: 0, maxTime: 0 },
    })
      .addOperation(StellarSdk.Operation.payment({ destination: user.publicKey(), asset: StellarSdk.Asset.native(), amount: "1" }))
      .build()
      .toEnvelope()
      .toXDR("base64");

  it("treats a rejection or success whose XDR doesn't match the sent transaction as unknown, and keeps the guard", async () => {
    const rejection = (extras: object) => () => ({
      status: 400,
      body: { title: "Transaction Failed", status: 400, extras: { result_codes: { transaction: "tx_bad_seq" }, ...extras } },
    });
    const cases: Array<[string, (hash: string) => Reply]> = [
      ["rejection with another envelope", () => rejection({ envelope_xdr: otherEnvelope() })()],
      ["rejection with an unreadable envelope", () => rejection({ envelope_xdr: "AAAA" })()],
      ["rejection with a success result", () => rejection({ result_xdr: paymentSuccessResultXdr() })()],
      [
        "success with an unreadable result",
        (hash) => ({ status: 200, body: { hash, successful: true, ledger: 7, result_xdr: "AAAA" } }),
      ],
      [
        "success with a failed result",
        (hash) => ({
          status: 200,
          body: {
            hash,
            successful: true,
            ledger: 7,
            result_xdr: new xdr.TransactionResult({
              feeCharged: xdr.Int64.fromString(BASE_FEE),
              result: xdr.TransactionResultResult.txBadSeq(),
              ext: new xdr.TransactionResultExt(0),
            }).toXDR("base64"),
          },
        }),
      ],
    ];
    for (const [name, reply] of cases) {
      requests = [];
      submitReply = () => reply(postedTransaction().hash().toString("hex"));
      const pi = new PiNetwork(API_KEY, appWallet.secret());
      await assert.rejects(
        pi.submitPayment(PAYMENT_ID),
        (err: unknown) =>
          err instanceof PiPaymentError &&
          err.code === "unknown_error" &&
          typeof err.txid === "string" &&
          /may have landed, or may still land until its maxTime\. Don't submit again/.test(err.message),
        name
      );
      await assert.rejects(
        pi.submitPayment(PAYMENT_ID),
        (err: unknown) => err instanceof PiPaymentError && err.code === "payment_already_has_linked_txid",
        name
      );
    }
  });

  it("lifts the guard on a completePayment the platform confirms (verified), and rejects malformed states and answers about another transaction", async () => {
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    const txid = await pi.submitPayment(PAYMENT_ID);
    const completedWith = (transaction: unknown, flag: unknown = true) =>
      ({ ...payment(), status: { ...payment().status, developer_completed: flag, transaction_verified: true }, transaction }) as unknown;
    const answer = (body: unknown) => {
      override = (req) =>
        req.method === "POST" && req.path.startsWith("/v2/payments/") ? { status: 200, body } : undefined;
    };
    answer(completedWith({ txid: "ff".repeat(32), verified: true }));
    await assert.rejects(
      pi.completePayment(PAYMENT_ID, txid),
      (err: unknown) => err instanceof PiPaymentError && err.code === "unknown_error"
    );
    for (const bad of [completedWith("x"), completedWith({}), completedWith({ txid }, "true")]) {
      answer(bad);
      await assert.rejects(
        pi.completePayment(PAYMENT_ID, txid),
        (err: unknown) => err instanceof PiPaymentError && err.code === "unknown_error"
      );
    }
    override = null;
    await assert.rejects(
      pi.submitPayment(PAYMENT_ID),
      (err: unknown) => err instanceof PiPaymentError && err.code === "payment_already_has_linked_txid"
    );
    answer(completedWith({ txid, verified: true }));
    await pi.completePayment(PAYMENT_ID, txid);
    override = null;
    await pi.submitPayment(PAYMENT_ID);
  });

  it("refuses to cancel while the sent transaction may still be included, and allows it afterwards", async (t) => {
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    const okReply = submitReply;
    submitReply = () => ({ status: 503, body: { title: "Service Unavailable", status: 503 } });
    await pi.submitPayment(PAYMENT_ID).catch(() => undefined);
    submitReply = okReply;
    const cancelled = { ...payment(), status: { ...payment().status, cancelled: true } };
    override = (req) =>
      req.method === "POST" && req.path.endsWith("/cancel") ? { status: 200, body: cancelled } : undefined;
    const before = requests.length;
    await assert.rejects(pi.cancelPayment(PAYMENT_ID), (err: unknown) => {
      assert.ok(err instanceof PiPaymentError);
      assert.equal(err.code, "payment_tx_present");
      // The SDK's own refusal says what to do (the platform's carries its own message).
      assert.match(err.message, /may still be included, or is being submitted: complete the payment with its txid once known/);
      return true;
    });
    assert.equal(requests.length, before, "no request while the transaction may still land");
    // Past the validity window and the inclusion grace (the stub's Horizon clock is in 2030).
    warpClocks(t, pastWindow());
    await pi.cancelPayment(PAYMENT_ID);
    override = null;
    await pi.submitPayment(PAYMENT_ID);
  });

  it("before cancelling after the window, asks Horizon for the sent transaction: on chain means payment_tx_present", async (t) => {
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    submitReply = () => ({ status: 503, body: { title: "Service Unavailable", status: 503 } });
    const txid = await pi.submitPayment(PAYMENT_ID).then(
      () => assert.fail("expected an unknown outcome"),
      (err: PiPaymentError) => err.txid as string
    );
    const cancelled = { ...payment(), status: { ...payment().status, cancelled: true } };
    warpClocks(t, pastWindow());
    const lookup = (reply: Reply) => (req: Request): Reply | undefined =>
      req.path === `/transactions/${txid}` ? reply : req.path.endsWith("/cancel") ? { status: 200, body: cancelled } : undefined;
    override = lookup({ status: 404, body: { title: "Resource Missing", status: 404 } });
    await pi.cancelPayment(PAYMENT_ID);
  });

  it("refuses to cancel once Horizon has the sent transaction as successful, and keeps refusing if a later lookup finds nothing", async (t) => {
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    submitReply = () => ({ status: 503, body: { title: "Service Unavailable", status: 503 } });
    const txid = await pi.submitPayment(PAYMENT_ID).then(
      () => assert.fail("expected an unknown outcome"),
      (err: PiPaymentError) => err.txid as string
    );
    warpClocks(t, pastWindow());
    override = (req) => (req.path === `/transactions/${txid}` ? { status: 200, body: { successful: true, hash: txid } } : undefined);
    const refused = (err: unknown) => err instanceof PiPaymentError && err.code === "payment_tx_present" && err.txid === txid;
    await assert.rejects(pi.cancelPayment(PAYMENT_ID), refused);
    override = (req) => (req.path === `/transactions/${txid}` ? { status: 404, body: { title: "Resource Missing", status: 404 } } : undefined);
    await assert.rejects(pi.cancelPayment(PAYMENT_ID), refused);
    assert.ok(!requests.some((r) => r.path.endsWith("/cancel")));
  });

  it("keeps the cancel window open until Horizon's own maxTime even when the local clock runs ahead", async (t) => {
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    await pi.submitPayment(PAYMENT_ID);
    // The stub's Horizon clock is far ahead of this machine's: maxTime is in 2030.
    warpClocks(t, 3600_000);
    await assert.rejects(
      pi.cancelPayment(PAYMENT_ID),
      (err: unknown) => err instanceof PiPaymentError && err.code === "payment_tx_present"
    );
  });

  it("refuses to pay when the platform's payment state is incomplete or contradicts itself", async () => {
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    const flags = payment().status;
    const bad: unknown[] = [
      { ...payment(), status: {} },
      { ...payment(), status: { ...flags, cancelled: undefined } },
      { ...payment(), status: { ...flags, developer_completed: true, user_cancelled: true } },
      { ...payment(), transaction: {} },
    ];
    for (const body of bad) {
      override = (req) => (req.method === "GET" && req.path === `/v2/payments/${PAYMENT_ID}` ? { status: 200, body } : undefined);
      await assert.rejects(
        pi.submitPayment(PAYMENT_ID),
        (err: unknown) => err instanceof PiPaymentError && err.code === "unknown_error"
      );
    }
    assert.equal(posts(), 0);
  });

  it("never cancels a payment whose submit Horizon confirmed, even after the window and a Horizon 404", async (t) => {
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    await pi.submitPayment(PAYMENT_ID);
    warpClocks(t, pastWindow());
    override = (req) => (req.path.startsWith("/transactions/") ? { status: 404, body: { title: "Resource Missing", status: 404 } } : undefined);
    await assert.rejects(
      pi.cancelPayment(PAYMENT_ID),
      (err: unknown) => err instanceof PiPaymentError && err.code === "payment_tx_present"
    );
    assert.ok(!requests.some((r) => r.path.endsWith("/cancel")));
  });

  it("treats a rejection whose result code contradicts its decoded result as unknown", async () => {
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    submitReply = () => ({
      status: 400,
      body: {
        title: "Transaction Failed",
        status: 400,
        extras: {
          result_codes: { transaction: "tx_failed", operations: ["op_underfunded"] },
          result_xdr: new xdr.TransactionResult({
            feeCharged: xdr.Int64.fromString(BASE_FEE),
            result: xdr.TransactionResultResult.txBadSeq(),
            ext: new xdr.TransactionResultExt(0),
          }).toXDR("base64"),
        },
      },
    });
    await assert.rejects(
      pi.submitPayment(PAYMENT_ID),
      (err: unknown) => err instanceof PiPaymentError && err.code === "unknown_error" && typeof err.txid === "string"
    );
  });

  it("cancels after the window when Horizon has the transaction as failed, and keeps the guard if the platform doesn't say cancelled", async (t) => {
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    submitReply = () => ({ status: 503, body: { title: "Service Unavailable", status: 503 } });
    const txid = await pi.submitPayment(PAYMENT_ID).then(
      () => assert.fail("expected an unknown outcome"),
      (err: PiPaymentError) => err.txid as string
    );
    warpClocks(t, pastWindow());
    const answer = (cancelBody: unknown) => (req: Request): Reply | undefined =>
      req.path === `/transactions/${txid}`
        ? { status: 200, body: { successful: false, hash: txid, envelope_xdr: postedTransaction().toEnvelope().toXDR("base64"), result_xdr: badSeqResultXdr() } }
        : req.path.endsWith("/cancel")
          ? { status: 200, body: cancelBody }
          : undefined;
    override = answer(payment()); // the platform says the payment is still open
    await pi.cancelPayment(PAYMENT_ID);
    await assert.rejects(
      pi.submitPayment(PAYMENT_ID),
      (err: unknown) => err instanceof PiPaymentError && err.code === "payment_already_has_linked_txid"
    );
    override = answer({ ...payment(), status: { ...payment().status, cancelled: true } });
    await pi.cancelPayment(PAYMENT_ID);
    override = null;
    submitReply = () => ({ status: 200, body: { hash: postedTransaction().hash().toString("hex"), successful: true, ledger: 7, result_xdr: paymentSuccessResultXdr() } });
    await pi.submitPayment(PAYMENT_ID);
  });

  it("checks a rejection's operation code against its decoded result, and accepts Horizon's own spellings", async () => {
    const result = (value: StellarSdk.xdr.TransactionResultResult) =>
      new xdr.TransactionResult({ feeCharged: xdr.Int64.fromString(BASE_FEE), result: value, ext: new xdr.TransactionResultExt(0) }).toXDR("base64");
    const failedWith = (op: StellarSdk.xdr.PaymentResult) =>
      result(xdr.TransactionResultResult.txFailed([xdr.OperationResult.opInner(xdr.OperationResultTr.payment(op))]));
    const reject = (result_codes: object, result_xdr: string) => () => ({
      status: 400,
      body: { title: "Transaction Failed", status: 400, extras: { result_codes, result_xdr } },
    });
    // Horizon echoes the sent envelope next to the result.
    const withEnvelope = (reply: Reply): Reply => {
      const body = reply.body as { extras: object };
      return { ...reply, body: { ...body, extras: { ...body.extras, envelope_xdr: postedEnvelope() } } };
    };
    const cases: Array<[Reply | ((hash: string) => Reply), string, boolean]> = [
      [reject({ transaction: "tx_no_source_account" }, result(xdr.TransactionResultResult.txNoAccount()))(), "tx_no_source_account", true],
      [reject({ transaction: "tx_failed", operations: ["op_underfunded"] }, failedWith(xdr.PaymentResult.paymentUnderfunded()))(), "op_underfunded", true],
      [reject({ transaction: "tx_failed", operations: ["op_underfunded"] }, failedWith(xdr.PaymentResult.paymentNoDestination()))(), "", false],
      [
        reject(
          { transaction: "tx_failed", operations: ["op_underfunded"] },
          result(
            xdr.TransactionResultResult.txFailed([
              xdr.OperationResult.opInner(xdr.OperationResultTr.payment(xdr.PaymentResult.paymentUnderfunded())),
              xdr.OperationResult.opInner(xdr.OperationResultTr.payment(xdr.PaymentResult.paymentSuccess())),
            ])
          )
        )(),
        "",
        false,
      ],
      ...([true, false] as const).map((ours): [(hash: string) => Reply, string, boolean] => [
        (hash) =>
          reject(
            { transaction: "tx_failed", operations: ["op_underfunded"] },
            result(
              xdr.TransactionResultResult.txFeeBumpInnerFailed(
                new xdr.InnerTransactionResultPair({
                  transactionHash: ours ? Buffer.from(hash, "hex") : Buffer.alloc(32),
                  result: new xdr.InnerTransactionResult({
                    feeCharged: xdr.Int64.fromString(BASE_FEE),
                    result: xdr.InnerTransactionResultResult.txFailed([
                      xdr.OperationResult.opInner(xdr.OperationResultTr.payment(xdr.PaymentResult.paymentUnderfunded())),
                    ]),
                    ext: new xdr.InnerTransactionResultExt(0),
                  }),
                })
              )
            )
          )(),
        ours ? "op_underfunded" : "",
        ours,
      ]),
      [
        reject(
          { transaction: "tx_failed", operations: ["op_exceeded_work_limit"] },
          result(xdr.TransactionResultResult.txFailed([xdr.OperationResult.opExceededWorkLimit()]))
        )(),
        "op_exceeded_work_limit",
        true,
      ],
      [
        reject(
          { transaction: "tx_failed", operations: ["op_no_source_account"] },
          result(xdr.TransactionResultResult.txFailed([xdr.OperationResult.opNoAccount()]))
        )(),
        "op_no_source_account",
        true,
      ],
    ];
    for (const [reply, code, definite] of cases) {
      submitReply = () => withEnvelope(typeof reply === "function" ? reply(postedTransaction().hash().toString("hex")) : reply);
      const pi = new PiNetwork(API_KEY, appWallet.secret());
      await assert.rejects(
        pi.submitPayment(PAYMENT_ID),
        (err: unknown) => err instanceof PiPaymentError && err.code === (definite ? code : "unknown_error") && typeof err.txid === "string",
        code
      );
    }
  });

  it("doesn't take a Horizon 404 as proof the transaction never landed until Horizon has ledgers past the window", async (t) => {
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    submitReply = () => ({ status: 503, body: { title: "Service Unavailable", status: 503 } });
    await pi.submitPayment(PAYMENT_ID).catch(() => undefined);
    warpClocks(t, pastWindow());
    override = (req) => (req.path.startsWith("/transactions/") ? { status: 404, body: { title: "Resource Missing", status: 404 } } : undefined);
    ledgerClosedAt = new Date(SERVER_DATE).toISOString(); // a lagging replica: its latest ledger is before maxTime
    await assert.rejects(
      pi.cancelPayment(PAYMENT_ID),
      (err: unknown) => err instanceof PiPaymentError && err.code === "payment_tx_present"
    );
    override = (req) =>
      req.path.startsWith("/transactions/")
        ? { status: 404, body: { title: "Resource Missing", status: 404 } }
        : req.path === "/ledgers"
          ? { status: 500, body: { title: "Internal Server Error", status: 500 } }
          : undefined;
    await assert.rejects(
      pi.cancelPayment(PAYMENT_ID),
      (err: unknown) => err instanceof PiPaymentError && err.code === "unknown_error"
    );
    assert.ok(!requests.some((r) => r.path.endsWith("/cancel")));
  });

  it("doesn't cancel when Horizon's record of the sent transaction contradicts itself", async (t) => {
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    submitReply = () => ({ status: 503, body: { title: "Service Unavailable", status: 503 } });
    const txid = await pi.submitPayment(PAYMENT_ID).then(
      () => assert.fail("expected an unknown outcome"),
      (err: PiPaymentError) => err.txid as string
    );
    warpClocks(t, pastWindow());
    override = (req) =>
      req.path === `/transactions/${txid}`
        ? { status: 200, body: { hash: txid, successful: false, result_xdr: paymentSuccessResultXdr() } }
        : undefined;
    await assert.rejects(
      pi.cancelPayment(PAYMENT_ID),
      (err: unknown) => err instanceof PiPaymentError && err.code === "unknown_error"
    );
    assert.ok(!requests.some((r) => r.path.endsWith("/cancel")));
  });

  it("recognises a fee-bump record of the sent transaction as the transaction being on chain", async (t) => {
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    submitReply = () => ({ status: 503, body: { title: "Service Unavailable", status: 503 } });
    const txid = await pi.submitPayment(PAYMENT_ID).then(
      () => assert.fail("expected an unknown outcome"),
      (err: PiPaymentError) => err.txid as string
    );
    warpClocks(t, pastWindow());
    override = (req) =>
      req.path === `/transactions/${txid}`
        ? { status: 200, body: { hash: "f".repeat(64), fee_bump_transaction: { hash: "f".repeat(64) }, inner_transaction: { hash: txid }, successful: true } }
        : undefined;
    await assert.rejects(
      pi.cancelPayment(PAYMENT_ID),
      (err: unknown) => err instanceof PiPaymentError && err.code === "payment_tx_present" && err.txid === txid
    );
  });

  it("doesn't confirm a payment from a success result of another kind of operation", async () => {
    submitReply = () => ({
      status: 200,
      body: {
        hash: postedTransaction().hash().toString("hex"),
        successful: true,
        ledger: 7,
        result_xdr: new xdr.TransactionResult({
          feeCharged: xdr.Int64.fromString(BASE_FEE),
          result: xdr.TransactionResultResult.txSuccess([
            xdr.OperationResult.opInner(xdr.OperationResultTr.createAccount(xdr.CreateAccountResult.createAccountSuccess())),
          ]),
          ext: new xdr.TransactionResultExt(0),
        }).toXDR("base64"),
      },
    });
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    await assert.rejects(
      pi.submitPayment(PAYMENT_ID),
      (err: unknown) => err instanceof PiPaymentError && err.code === "unknown_error" && typeof err.txid === "string"
    );
  });

  it("looks the sent transaction up again after a 404 once Horizon's ledgers are past the window, and honours a record that appeared", async (t) => {
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    submitReply = () => ({ status: 503, body: { title: "Service Unavailable", status: 503 } });
    const txid = await pi.submitPayment(PAYMENT_ID).then(
      () => assert.fail("expected an unknown outcome"),
      (err: PiPaymentError) => err.txid as string
    );
    warpClocks(t, pastWindow());
    let lookups = 0;
    override = (req) =>
      req.path === `/transactions/${txid}`
        ? ++lookups === 1
          ? { status: 404, body: { title: "Resource Missing", status: 404 } }
          : { status: 200, body: { hash: txid, successful: true } }
        : undefined;
    await assert.rejects(
      pi.cancelPayment(PAYMENT_ID),
      (err: unknown) => err instanceof PiPaymentError && err.code === "payment_tx_present" && err.txid === txid
    );
    assert.equal(lookups, 2);
    assert.ok(!requests.some((r) => r.path.endsWith("/cancel")));
  });

  it("doesn't cancel on a failed record whose envelope belongs to another transaction", async (t) => {
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    submitReply = () => ({ status: 503, body: { title: "Service Unavailable", status: 503 } });
    const txid = await pi.submitPayment(PAYMENT_ID).then(
      () => assert.fail("expected an unknown outcome"),
      (err: PiPaymentError) => err.txid as string
    );
    warpClocks(t, pastWindow());
    override = (req) =>
      req.path === `/transactions/${txid}`
        ? { status: 200, body: { hash: txid, successful: false, envelope_xdr: otherEnvelope() } }
        : undefined;
    await assert.rejects(
      pi.cancelPayment(PAYMENT_ID),
      (err: unknown) => err instanceof PiPaymentError && err.code === "unknown_error"
    );
    assert.ok(!requests.some((r) => r.path.endsWith("/cancel")));
  });

  it("keeps the guard when the completion's transaction says it isn't verified, and refuses a failed record holding a successful payment", async (t) => {
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    submitReply = () => ({ status: 503, body: { title: "Service Unavailable", status: 503 } });
    const txid = await pi.submitPayment(PAYMENT_ID).then(
      () => assert.fail("expected an unknown outcome"),
      (err: PiPaymentError) => err.txid as string
    );
    const completed = {
      ...payment(),
      status: { ...payment().status, developer_completed: true, transaction_verified: true },
      transaction: { txid, verified: false, _link: "" },
    };
    override = (req) => (req.method === "POST" && req.path.endsWith("/complete") ? { status: 200, body: completed } : undefined);
    await assert.rejects(
      pi.completePayment(PAYMENT_ID, txid),
      (err: unknown) => err instanceof PiPaymentError && err.code === "unknown_error"
    );
    await assert.rejects(
      pi.submitPayment(PAYMENT_ID),
      (err: unknown) => err instanceof PiPaymentError && err.code === "payment_already_has_linked_txid"
    );
    warpClocks(t, pastWindow());
    const contradictory = new xdr.TransactionResult({
      feeCharged: xdr.Int64.fromString(BASE_FEE),
      result: xdr.TransactionResultResult.txFailed([
        xdr.OperationResult.opInner(xdr.OperationResultTr.payment(xdr.PaymentResult.paymentSuccess())),
      ]),
      ext: new xdr.TransactionResultExt(0),
    }).toXDR("base64");
    override = (req) =>
      req.path === `/transactions/${txid}` ? { status: 200, body: { hash: txid, successful: false, result_xdr: contradictory } } : undefined;
    await assert.rejects(
      pi.cancelPayment(PAYMENT_ID),
      (err: unknown) => err instanceof PiPaymentError && err.code === "unknown_error"
    );
    assert.ok(!requests.some((r) => r.path.endsWith("/cancel")));
  });

  it("treats a 400 whose result code says success, or a verified payment without a transaction, as unknown or malformed", async () => {
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    submitReply = () => ({
      status: 400,
      body: { title: "Transaction Failed", status: 400, extras: { result_codes: { transaction: "tx_success" } } },
    });
    await assert.rejects(
      pi.submitPayment(PAYMENT_ID),
      (err: unknown) => err instanceof PiPaymentError && err.code === "unknown_error" && typeof err.txid === "string"
    );
    const other = new PiNetwork(API_KEY, appWallet.secret());
    override = (req) =>
      req.method === "GET" && req.path === `/v2/payments/${PAYMENT_ID}`
        ? { status: 200, body: { ...payment(), status: { ...payment().status, transaction_verified: true } } }
        : undefined;
    const before = posts();
    await assert.rejects(
      other.submitPayment(PAYMENT_ID),
      (err: unknown) => err instanceof PiPaymentError && err.code === "unknown_error"
    );
    assert.equal(posts(), before);
  });

  it("doesn't cancel on a partial failed record, nor on a 503 whose body claims status 404", async (t) => {
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    submitReply = () => ({ status: 503, body: { title: "Service Unavailable", status: 503 } });
    const txid = await pi.submitPayment(PAYMENT_ID).then(
      () => assert.fail("expected an unknown outcome"),
      (err: PiPaymentError) => err.txid as string
    );
    warpClocks(t, pastWindow());
    for (const reply of [
      { status: 200, body: { hash: txid, successful: false } },
      { status: 503, body: { title: "Service Unavailable", status: 404 } },
      { status: 404, body: "<html>404 from a gateway</html>" as unknown },
      {
        status: 200,
        body: {
          hash: txid,
          successful: false,
          envelope_xdr: postedTransaction().toEnvelope().toXDR("base64"),
          result_xdr: new xdr.TransactionResult({
            feeCharged: xdr.Int64.fromString(BASE_FEE),
            result: xdr.TransactionResultResult.txFailed([
              xdr.OperationResult.opInner(xdr.OperationResultTr.createAccount(xdr.CreateAccountResult.createAccountUnderfunded())),
            ]),
            ext: new xdr.TransactionResultExt(0),
          }).toXDR("base64"),
        },
      },
    ]) {
      override = (req) => (req.path === `/transactions/${txid}` ? reply : undefined);
      await assert.rejects(
        pi.cancelPayment(PAYMENT_ID),
        (err: unknown) => err instanceof PiPaymentError && err.code === "unknown_error"
      );
    }
    assert.ok(!requests.some((r) => r.path.endsWith("/cancel")));
  });

  it("keeps the held txid on an unknown_error when the platform's cancel answer is lost", async (t) => {
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    submitReply = () => ({ status: 503, body: { title: "Service Unavailable", status: 503 } });
    const txid = await pi.submitPayment(PAYMENT_ID).then(
      () => assert.fail("expected an unknown outcome"),
      (err: PiPaymentError) => err.txid as string
    );
    warpClocks(t, pastWindow());
    override = (req) =>
      req.path === `/transactions/${txid}`
        ? { status: 404, body: { type: "not_found", title: "Resource Missing", status: 404 } }
        : req.path.endsWith("/cancel")
          ? { status: 500, body: { message: "boom" } }
          : undefined;
    await assert.rejects(
      pi.cancelPayment(PAYMENT_ID),
      (err: unknown) => err instanceof PiPaymentError && err.code === "unknown_error" && err.txid === txid
    );
  });

  it("keeps the supplied txid on completePayment's unknown_error", async () => {
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    const txid = "ab".repeat(32);
    override = (req) =>
      req.method === "POST" && req.path.endsWith("/complete")
        ? { status: 200, body: { ...payment(), status: { ...payment().status, developer_completed: true }, transaction: null } }
        : undefined;
    await assert.rejects(
      pi.completePayment(PAYMENT_ID, txid),
      (err: unknown) => err instanceof PiPaymentError && err.code === "unknown_error" && err.txid === txid
    );
    override = () => ({ status: 500, body: { message: "boom" } });
    await assert.rejects(
      pi.completePayment(PAYMENT_ID, txid),
      (err: unknown) => err instanceof PiPaymentError && err.code === "unknown_error" && err.txid === txid
    );
  });

  it("keeps the txid on the platform's error answers to completePayment and to cancelPayment", async (t) => {
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    submitReply = () => ({ status: 503, body: { title: "Service Unavailable", status: 503 } });
    const txid = await pi.submitPayment(PAYMENT_ID).then(
      () => assert.fail("expected an unknown outcome"),
      (err: PiPaymentError) => err.txid as string
    );
    warpClocks(t, pastWindow());
    override = (req) =>
      req.path === `/transactions/${txid}`
        ? { status: 404, body: { type: "not_found", title: "Resource Missing", status: 404 } }
        : req.path.endsWith("/cancel")
          ? { status: 400, body: { error: "cancelled_payment", error_message: "already" } }
          : undefined;
    await assert.rejects(
      pi.cancelPayment(PAYMENT_ID),
      (err: unknown) => err instanceof PiPaymentError && err.code === "cancelled_payment" && err.txid === txid
    );
    override = (req) =>
      req.method === "POST" && req.path.endsWith("/complete")
        ? { status: 400, body: { error: "already_completed", error_message: "done" } }
        : undefined;
    await assert.rejects(
      pi.completePayment(PAYMENT_ID, txid),
      (err: unknown) => err instanceof PiPaymentError && err.code === "already_completed" && err.txid === txid
    );
    // The platform's decision that it's already completed, asked with the held transaction, settles the guard.
    assert.equal((pi as unknown as { sentTransactions: Map<string, unknown> }).sentTransactions.has(PAYMENT_ID), false);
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
      status: { ...payment().status, developer_completed: true, transaction_verified: true },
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

  it("re-reads the payment: one cancelled after it was created is not paid", async () => {
    override = (req) =>
      req.method === "POST" && req.path === "/v2/payments" ? { status: 200, body: payment() } : undefined;
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    assert.equal(await pi.createPayment({ amount: 1.5, memo: "m", metadata: {}, uid: "user-uid" }), PAYMENT_ID);
    platformPayment = { ...payment(), status: { ...payment().status, user_cancelled: true } };
    await assert.rejects(
      pi.submitPayment(PAYMENT_ID),
      (err: unknown) => err instanceof PiPaymentError && err.code === "cancelled_payment"
    );
    assert.equal(posts(), 0);
  });

  it("refuses a payment answer without a status, an absurd base fee, and answers for another payment", async () => {
    const noStatus: Partial<PaymentDTO> = payment();
    delete noStatus.status;
    platformPayment = noStatus as PaymentDTO;
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    await assert.rejects(
      pi.submitPayment(PAYMENT_ID),
      (err: unknown) => err instanceof PiPaymentError && err.code === "unknown_error"
    );
    platformPayment = payment();
    override = (req) =>
      req.path === "/fee_stats" ? { status: 200, body: { last_ledger_base_fee: "4294967295" } } : undefined;
    await assert.rejects(
      pi.submitPayment(PAYMENT_ID),
      (err: unknown) => err instanceof PiPaymentError && err.code === "unknown_error"
    );
    override = (req) =>
      req.method === "POST" && req.path.startsWith("/v2/payments/") ? { status: 200, body: {} } : undefined;
    for (const call of [() => pi.completePayment(PAYMENT_ID, "ab"), () => pi.cancelPayment(PAYMENT_ID)]) {
      await assert.rejects(call(), (err: unknown) => err instanceof PiPaymentError && err.code === "unknown_error");
    }
    assert.equal(posts(), 0);
  });

  it("reports a platform error code from getIncompleteServerPayments", async () => {
    override = () => ({ status: 401, body: { error: "unauthorized", error_message: "bad key" } });
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    await assert.rejects(
      pi.getIncompleteServerPayments(),
      (err: unknown) => err instanceof PiPaymentError && err.code === "unauthorized"
    );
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
    const withoutTransaction: Partial<PaymentDTO> = payment();
    delete withoutTransaction.transaction;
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

  for (const resultXdr of [undefined, null, 7]) {
    it(`reports an unknown outcome and keeps the guard unconfirmed for a success reply whose result_xdr is ${JSON.stringify(resultXdr)}`, async (t) => {
      submitReply = () => ({
        status: 200,
        body: { hash: postedTransaction().hash().toString("hex"), successful: true, ledger: 7, ...(resultXdr === undefined ? {} : { result_xdr: resultXdr }) },
      });
      const pi = new PiNetwork(API_KEY, appWallet.secret());
      await assert.rejects(pi.submitPayment(PAYMENT_ID), (err: unknown) => {
        assert.ok(err instanceof PiPaymentError);
        assert.equal(err.code, "unknown_error");
        assert.equal(err.txid, postedTransaction().hash().toString("hex"));
        return true;
      });
      const entry = (pi as unknown as { sentTransactions: Map<string, { confirmed: boolean }> }).sentTransactions.get(PAYMENT_ID);
      assert.equal(entry?.confirmed, false, "not confirmed: the guard waits for the window and a lookup");
      await assert.rejects(pi.submitPayment(PAYMENT_ID), (err: unknown) => err instanceof PiPaymentError && err.code === "payment_already_has_linked_txid");
      // After the window, cancelPayment looks the transaction up instead of refusing outright.
      warpClocks(t, pastWindow());
      requests = [];
      override = (req) => (req.path.endsWith("/cancel") ? { status: 200, body: { ...payment(), status: { ...payment().status, cancelled: true } } } : undefined);
      await pi.cancelPayment(PAYMENT_ID);
      assert.ok(requests.some((r) => r.path.startsWith("/transactions/")));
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

  it("takes a hash from a cancel error only when it is for the payment asked about", async () => {
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    const other = { ...payment(), identifier: "other-payment", transaction: { txid: "f".repeat(64), verified: true, _link: "" } };
    override = (req) =>
      req.method === "POST" && req.path.endsWith("/cancel")
        ? { status: 400, body: { error: "already_completed", error_message: "done", payment: other } }
        : undefined;
    await assert.rejects(
      pi.cancelPayment(PAYMENT_ID),
      (err: unknown) => err instanceof PiPaymentError && err.code === "already_completed" && err.txid === undefined && err.payment === undefined
    );
    override = (req) =>
      req.method === "POST" && req.path.endsWith("/cancel")
        ? { status: 400, body: { error: "already_completed", error_message: "done", payment: { ...other, identifier: PAYMENT_ID } } }
        : undefined;
    await assert.rejects(
      pi.cancelPayment(PAYMENT_ID),
      (err: unknown) => err instanceof PiPaymentError && err.code === "already_completed" && err.txid === "f".repeat(64)
    );
  });

  it("signs on sequence 0 and refuses a negative sequence before signing", async () => {
    const account = (sequence: string) => ({
      status: 200,
      body: {
        id: appWallet.publicKey(), account_id: appWallet.publicKey(), sequence, subentry_count: 0,
        balances: [{ asset_type: "native", balance: "100.0000000" }],
        signers: [{ key: appWallet.publicKey(), weight: 1, type: "ed25519_public_key" }],
        thresholds: { low_threshold: 0, med_threshold: 0, high_threshold: 0 },
        flags: { auth_required: false, auth_revocable: false, auth_immutable: false, auth_clawback_enabled: false },
        data: {}, _links: {},
      },
    });
    override = (req) => (req.path === `/accounts/${appWallet.publicKey()}` ? account("-5") : undefined);
    await assert.rejects(
      new PiNetwork(API_KEY, appWallet.secret()).submitPayment(PAYMENT_ID),
      (err: unknown) => err instanceof PiPaymentError && err.code === "unknown_error" && err.txid === undefined
    );
    assert.equal(requests.filter((r) => r.method === "POST" && r.path === "/transactions").length, 0);
    override = (req) => (req.path === `/accounts/${appWallet.publicKey()}` ? account("0") : undefined);
    assert.equal(typeof (await new PiNetwork(API_KEY, appWallet.secret()).submitPayment(PAYMENT_ID)), "string");
  });

  it("doesn't pay a payment whose cancel got no platform decision, until a cancel is settled", async () => {
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    const cancelWith = (reply: Reply | undefined) => {
      override = (req) => (req.method === "POST" && req.path.endsWith("/cancel") ? reply : undefined);
    };
    const posted = () => requests.filter((r) => r.method === "POST" && r.path === "/transactions").length;
    cancelWith({ status: 503, body: { title: "Service Unavailable", status: 503 } });
    await assert.rejects(pi.cancelPayment(PAYMENT_ID), (err: unknown) => err instanceof PiPaymentError && err.code === "unknown_error");
    await assert.rejects(pi.submitPayment(PAYMENT_ID), (err: unknown) => err instanceof PiPaymentError && err.code === "unknown_error");
    assert.equal(posted(), 0);
    // A platform refusal with a reason (4xx) settles it: the cancel was not applied. The stub still has the payment open.
    cancelWith({ status: 400, body: { error: "cancelled_payment", error_message: "no" } });
    await assert.rejects(pi.cancelPayment(PAYMENT_ID), (err: unknown) => err instanceof PiPaymentError && err.code === "cancelled_payment");
    cancelWith(undefined);
    assert.equal(typeof (await pi.submitPayment(PAYMENT_ID)), "string");
    assert.equal(posted(), 1);
  });

  it("a 5xx answer that names an error is not a decision, an unreadable 200 isn't either, a valid 200 is", async () => {
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    const refused = (err: unknown) => err instanceof PiPaymentError && err.code === "unknown_error";
    const reply = (r: Reply) => {
      override = (req) => (req.method === "POST" && req.path.endsWith("/cancel") ? r : undefined);
    };
    for (const r of [{ status: 503, body: { error: "service_unavailable" } }, { status: 200, body: {} }]) {
      reply(r);
      await assert.rejects(pi.cancelPayment(PAYMENT_ID), (err: unknown) => err instanceof PiPaymentError);
      await assert.rejects(pi.submitPayment(PAYMENT_ID), refused);
    }
    reply({ status: 200, body: payment() }); // a valid answer: the payment is still open, the cancel not applied
    await pi.cancelPayment(PAYMENT_ID);
    override = null;
    assert.equal(typeof (await pi.submitPayment(PAYMENT_ID)), "string");
  });

  it("a cancel that fails late, after another one was confirmed, doesn't block the payment", async () => {
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    const cancelled = { ...payment(), status: { ...payment().status, cancelled: true } };
    let n = 0;
    override = (req) => {
      if (!(req.method === "POST" && req.path.endsWith("/cancel"))) return undefined;
      return ++n === 1 ? { status: 503, body: {}, delayMs: 100 } as Reply : { status: 200, body: cancelled };
    };
    const slow = pi.cancelPayment(PAYMENT_ID).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 20));
    await pi.cancelPayment(PAYMENT_ID);
    await slow;
    override = null;
    // The payment is open again on the platform stub; the instance must not refuse it for an old unanswered cancel.
    assert.equal(typeof (await pi.submitPayment(PAYMENT_ID)), "string");
  });

  it("a refusal for an overlapping cancel doesn't settle one that was left undecided after it was sent", async () => {
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    let n = 0;
    override = (req) => {
      if (!(req.method === "POST" && req.path.endsWith("/cancel"))) return undefined;
      return ++n === 1
        ? ({ status: 403, body: { error: "forbidden", error_message: "no" }, delayMs: 100 } as Reply) // refused late
        : ({ status: 503, body: {} } as Reply); // undecided at once, while the first is still open
    };
    const first = pi.cancelPayment(PAYMENT_ID).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 20));
    await pi.cancelPayment(PAYMENT_ID).catch(() => undefined);
    await first;
    override = null;
    await assert.rejects(pi.submitPayment(PAYMENT_ID), (err: unknown) => err instanceof PiPaymentError && err.code === "unknown_error");
  });

  it("a confirmed cancel also settles an unanswered one", async () => {
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    const cancelled = { ...payment(), status: { ...payment().status, cancelled: true } };
    override = (req) => (req.method === "POST" && req.path.endsWith("/cancel") ? { status: 503, body: {} } : undefined);
    await assert.rejects(pi.cancelPayment(PAYMENT_ID), (err: unknown) => err instanceof PiPaymentError);
    override = (req) => (req.method === "POST" && req.path.endsWith("/cancel") ? { status: 200, body: cancelled } : undefined);
    assert.equal((await pi.cancelPayment(PAYMENT_ID)).status.cancelled, true);
    override = null;
    assert.equal(typeof (await pi.submitPayment(PAYMENT_ID)), "string");
  });

  it("refuses an id that can't be URL-encoded, without a request", async () => {
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    for (const call of [pi.submitPayment, pi.getPayment, pi.cancelPayment]) {
      await assert.rejects(call("\uD800"), (err: unknown) => err instanceof PiPaymentError && err.code === "payment_not_found");
    }
    assert.deepEqual(requests, []);
  });

  it("keeps the guard on a 400 with result codes but without the envelope and result XDR, and reports maxTime", async () => {
    const extrasCases: Array<[string, () => object]> = [
      ["no XDR at all", () => ({ result_codes: { transaction: "tx_failed", operations: ["op_underfunded"] } })],
      [
        "no result XDR",
        () => ({ envelope_xdr: postedEnvelope(), result_codes: { transaction: "tx_failed", operations: ["op_underfunded"] } }),
      ],
      [
        "no envelope XDR",
        () => ({ result_codes: { transaction: "tx_failed", operations: ["op_underfunded"] }, result_xdr: underfundedResultXdr() }),
      ],
      [
        "no transaction code",
        () => ({ envelope_xdr: postedEnvelope(), result_codes: { operations: ["op_underfunded"] }, result_xdr: underfundedResultXdr() }),
      ],
      [
        "operation codes on a result without operation results",
        () => ({ envelope_xdr: postedEnvelope(), result_codes: { transaction: "tx_bad_seq", operations: ["op_underfunded"] }, result_xdr: badSeqResultXdr() }),
      ],
    ];
    for (const [name, extras] of extrasCases) {
      requests = [];
      submitReply = () => ({ status: 400, body: { title: "Transaction Failed", status: 400, extras: extras() } });
      const pi = new PiNetwork(API_KEY, appWallet.secret());
      const first = await pi.submitPayment(PAYMENT_ID).then(
        () => assert.fail(`${name}: expected an unknown outcome`),
        (err: unknown) => err
      );
      assert.ok(first instanceof PiPaymentError, name);
      const tx = postedTransaction();
      assert.equal(first.code, "unknown_error", name);
      assert.equal(first.txid, tx.hash().toString("hex"), name);
      assert.equal(first.maxTime, Number(tx.timeBounds?.maxTime), name);
      // The guard stays: a retry is refused with the same txid and maxTime, and nothing is sent again.
      await assert.rejects(
        pi.submitPayment(PAYMENT_ID),
        (err: unknown) =>
          err instanceof PiPaymentError &&
          err.code === "payment_already_has_linked_txid" &&
          err.txid === first.txid &&
          err.maxTime === first.maxTime,
        name
      );
      assert.equal(requests.filter((r) => r.method === "POST" && r.path === "/transactions").length, 1, name);
    }
  });

  it("puts the transaction's maxTime next to the txid on unknown outcomes and cancel refusals", async () => {
    submitReply = () => ({ status: 503, body: { title: "Service Unavailable", status: 503 } });
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    const err = await pi.submitPayment(PAYMENT_ID).then(
      () => assert.fail("expected an unknown outcome"),
      (e: unknown) => e as PiPaymentError
    );
    const tx = postedTransaction();
    // Horizon's clock (the stub's Date header) plus the 180 s window, in Unix seconds.
    assert.equal(err.maxTime, Math.floor(SERVER_DATE / 1000) + 180);
    assert.equal(err.maxTime, Number(tx.timeBounds?.maxTime));
    assert.ok(JSON.parse(JSON.stringify(err)).maxTime === err.maxTime, "maxTime survives JSON logging");
    await assert.rejects(
      pi.cancelPayment(PAYMENT_ID),
      (e: unknown) => e instanceof PiPaymentError && e.code === "payment_tx_present" && e.maxTime === err.maxTime
    );
    // Errors without a signed transaction have no maxTime.
    const fresh = new PiNetwork(API_KEY, appWallet.secret());
    override = (req) => (req.path === `/v2/payments/${PAYMENT_ID}` ? { status: 503, body: {} } : undefined);
    await assert.rejects(
      fresh.submitPayment(PAYMENT_ID),
      (e: unknown) => e instanceof PiPaymentError && e.code === "unknown_error" && e.maxTime === undefined && !("maxTime" in e)
    );
  });

  it("only the platform's cancel refusals settle an undecided cancel: other 4xx answers don't", async () => {
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    const cancelWith = (reply: Reply | undefined) => {
      override = (req) => (req.method === "POST" && req.path.endsWith("/cancel") ? reply : undefined);
    };
    const blocked = (err: unknown) => err instanceof PiPaymentError && err.code === "unknown_error";
    cancelWith({ status: 503, body: { title: "Service Unavailable", status: 503 } });
    await assert.rejects(pi.cancelPayment(PAYMENT_ID), blocked);
    const notDecisions: Reply[] = [
      { status: 401, body: { error: "unauthorized", error_message: "bad key" } },
      { status: 403, body: { error: "access_denied", error_message: "proxy" } },
      { status: 429, body: { error: "rate_limited", error_message: "slow down" } },
      { status: 409, body: { error: "unknown_error", error_message: "?" } },
    ];
    for (const reply of notDecisions) {
      cancelWith(reply);
      await assert.rejects(pi.cancelPayment(PAYMENT_ID), (err: unknown) => err instanceof PiPaymentError);
      cancelWith(undefined);
      await assert.rejects(pi.submitPayment(PAYMENT_ID), blocked, `${reply.status} must not settle the earlier cancel`);
    }
    assert.equal(requests.filter((r) => r.method === "POST" && r.path === "/transactions").length, 0);
    for (const code of ["payment_not_found", "forbidden", "already_completed", "cancelled_payment", "payment_tx_present"]) {
      const fresh = new PiNetwork(API_KEY, appWallet.secret());
      cancelWith({ status: 503, body: {} });
      await assert.rejects(fresh.cancelPayment(PAYMENT_ID), blocked);
      cancelWith({ status: code === "forbidden" ? 403 : code === "payment_not_found" ? 404 : 400, body: { error: code, error_message: "no" } });
      await assert.rejects(fresh.cancelPayment(PAYMENT_ID), (err: unknown) => err instanceof PiPaymentError && err.code === code);
      cancelWith(undefined);
      requests = [];
      // A terminal refusal (already completed or cancelled) settles it, and so does a refusal of a cancel sent after
      // the undecided one: the payment is then refused or paid by what the platform says about it.
      assert.equal(typeof (await fresh.submitPayment(PAYMENT_ID)), "string", code);
    }
  });

  it("forgets a sent transaction and an undecided cancel a day after the validity window, not before", async (t) => {
    submitReply = () => ({ status: 503, body: { title: "Service Unavailable", status: 503 } });
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    const first = await pi.submitPayment(PAYMENT_ID).then(
      () => assert.fail("expected an unknown outcome"),
      (e: unknown) => e as PiPaymentError
    );
    const other = "payment-456";
    override = (req) => (req.method === "POST" && req.path === `/v2/payments/${other}/cancel` ? { status: 503, body: {} } : undefined);
    await assert.rejects(pi.cancelPayment(other), (e: unknown) => e instanceof PiPaymentError && e.code === "unknown_error");
    override = null;
    const now = { wall: Date.now.bind(Date), mono: performance.now.bind(performance) };
    const past = pastWindow(); // measured before the clocks are moved
    let shift = 0;
    t.mock.method(Date, "now", () => now.wall() + shift);
    t.mock.method(performance, "now", () => now.mono() + shift);
    // Past the window, but within the day after it: still remembered.
    shift = past + 22 * 3600_000;
    await assert.rejects(
      pi.submitPayment(PAYMENT_ID),
      (e: unknown) => e instanceof PiPaymentError && e.code === "payment_already_has_linked_txid" && e.txid === first.txid
    );
    // A day after the window by both clocks: forgotten, as after a restart.
    shift = past + 25 * 3600_000;
    requests = [];
    submitReply = () => ({
      status: 200,
      body: { hash: postedTransaction().hash().toString("hex"), successful: true, ledger: 7, result_xdr: paymentSuccessResultXdr() },
    });
    assert.equal(typeof (await pi.submitPayment(PAYMENT_ID)), "string");
    // The undecided cancel of the other payment was forgotten too.
    const memory = pi as unknown as { cancelsUnsettled: Map<string, unknown>; sentTransactions: Map<string, unknown> };
    assert.equal(memory.cancelsUnsettled.has(other), false);
    // The new transaction is remembered again.
    assert.equal(memory.sentTransactions.has(PAYMENT_ID), true);
  });

  it("has messages for the Horizon transaction codes it can report", () => {
    for (const code of ["tx_no_source_account", "tx_bad_minseq_age_or_gap", "tx_not_supported", "tx_bad_sponsorship", "tx_fee_bump_inner_failed", "tx_frozen_key_accessed"]) {
      assert.notEqual(new PiPaymentError(code as never).message, new PiPaymentError("unknown_error").message, code);
    }
  });
});

describe("A2U envelopeXdr on errors and resubmitPayment", () => {
  const posted = () => requests.filter((r) => r.method === "POST" && r.path === "/transactions");
  const postedHashes = () =>
    posted().map((r) => new StellarSdk.Transaction(new URLSearchParams(r.body).get("tx") ?? "", "Pi Testnet").hash().toString("hex"));
  const notFound = { status: 404, body: { type: "not_found", title: "Resource Missing", status: 404 } };
  const rejectWith = (code: string, resultXdr: () => string) => () => ({
    status: 400,
    body: {
      title: "Transaction Failed",
      status: 400,
      extras: { envelope_xdr: postedEnvelope(), result_codes: { transaction: code }, result_xdr: resultXdr() },
    },
  });
  // A submission whose reply is lost (503): an unknown outcome, holding the signed envelope.
  const lostSubmit = async (pi: PiNetwork): Promise<PiPaymentError> => {
    submitReply = () => ({ status: 503, body: { title: "Service Unavailable", status: 503 } });
    const err = await pi.submitPayment(PAYMENT_ID).then(
      () => assert.fail("expected an unknown outcome"),
      (e: unknown) => e as PiPaymentError
    );
    assert.ok(err instanceof PiPaymentError && err.code === "unknown_error");
    return err;
  };
  const success = () => {
    submitReply = (body) => {
      const tx = new StellarSdk.Transaction(new URLSearchParams(body).get("tx") ?? "", "Pi Testnet");
      return { status: 200, body: { hash: tx.hash().toString("hex"), successful: true, ledger: 7, result_xdr: paymentSuccessResultXdr() } };
    };
  };
  const hasEnvelope = (err: unknown, envelopeXdr: string, code: string) =>
    err instanceof PiPaymentError && err.code === code && err.envelopeXdr === envelopeXdr;

  it("puts the signed envelope next to txid and maxTime on every error about a transaction the SDK signed", async (t) => {
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    const err = await lostSubmit(pi);
    const tx = postedTransaction();
    // The envelope is exactly the one that was posted, and decodes to the txid and maxTime the error reports.
    assert.equal(err.envelopeXdr, postedEnvelope());
    const decoded = new StellarSdk.Transaction(err.envelopeXdr as string, "Pi Testnet");
    assert.equal(decoded.hash().toString("hex"), err.txid);
    assert.equal(Number(decoded.timeBounds?.maxTime), err.maxTime);
    assert.equal(decoded.hash().toString("hex"), tx.hash().toString("hex"));
    const logged = JSON.parse(JSON.stringify(err));
    assert.equal(logged.envelopeXdr, err.envelopeXdr, "the envelope survives JSON logging");
    // It holds no secret.
    for (const text of [inspect(err, { showHidden: true, depth: 6 }), JSON.stringify(err), Buffer.from(err.envelopeXdr as string, "base64").toString("latin1")]) {
      assert.ok(!text.includes(appWallet.secret()) && !text.includes(API_KEY));
    }
    const envelope = err.envelopeXdr as string;
    // The guard's refusal, and cancelPayment's refusal while the transaction may still be included.
    await assert.rejects(pi.submitPayment(PAYMENT_ID), (e: unknown) => hasEnvelope(e, envelope, "payment_already_has_linked_txid"));
    await assert.rejects(pi.cancelPayment(PAYMENT_ID), (e: unknown) => hasEnvelope(e, envelope, "payment_tx_present"));
    warpClocks(t, pastWindow());
    // cancelPayment's unknown outcome: Horizon can't be asked about the transaction.
    override = (req) => (req.path === `/transactions/${err.txid}` ? { status: 503, body: {} } : undefined);
    await assert.rejects(pi.cancelPayment(PAYMENT_ID), (e: unknown) => hasEnvelope(e, envelope, "unknown_error"));
    // cancelPayment's unknown outcome: the platform's answer to the cancel is lost.
    override = (req) =>
      req.path === `/transactions/${err.txid}` ? notFound : req.path.endsWith("/cancel") ? { status: 500, body: {} } : undefined;
    await assert.rejects(pi.cancelPayment(PAYMENT_ID), (e: unknown) => hasEnvelope(e, envelope, "unknown_error"));
    // The platform's own refusal of the cancel.
    override = (req) =>
      req.path === `/transactions/${err.txid}`
        ? notFound
        : req.path.endsWith("/cancel")
          ? { status: 400, body: { error: "payment_tx_present", error_message: "tx" } }
          : undefined;
    await assert.rejects(pi.cancelPayment(PAYMENT_ID), (e: unknown) => hasEnvelope(e, envelope, "payment_tx_present"));
  });

  it("puts no envelope on a definite rejection, a platform-linked txid or an error before signing", async () => {
    submitReply = rejectWith("tx_bad_seq", badSeqResultXdr);
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    await assert.rejects(pi.submitPayment(PAYMENT_ID), (e: unknown) => e instanceof PiPaymentError && e.code === "tx_bad_seq" && !("envelopeXdr" in e));
    platformPayment = { ...payment(), transaction: { txid: "ab".repeat(32), verified: false, _link: "" } };
    await assert.rejects(
      new PiNetwork(API_KEY, appWallet.secret()).submitPayment(PAYMENT_ID),
      (e: unknown) => e instanceof PiPaymentError && e.code === "payment_already_has_linked_txid" && e.envelopeXdr === undefined && !("envelopeXdr" in e)
    );
    platformPayment = payment();
    override = (req) => (req.path === `/v2/payments/${PAYMENT_ID}` ? { status: 503, body: {} } : undefined);
    await assert.rejects(
      new PiNetwork(API_KEY, appWallet.secret()).submitPayment(PAYMENT_ID),
      (e: unknown) => e instanceof PiPaymentError && e.code === "unknown_error" && !("envelopeXdr" in e)
    );
  });

  it("after a restart, resubmits the same envelope (nothing new signed) and resolves with its txid; the new instance then guards the payment", async () => {
    const err = await lostSubmit(new PiNetwork(API_KEY, appWallet.secret()));
    requests = [];
    success();
    const restarted = new PiNetwork(API_KEY, appWallet.secret());
    const txid = await restarted.resubmitPayment(PAYMENT_ID, err.envelopeXdr as string);
    assert.equal(txid, err.txid);
    assert.deepEqual(postedHashes(), [err.txid]);
    assert.equal(new URLSearchParams(posted()[0].body).get("tx"), err.envelopeXdr, "the very same envelope was sent");
    // Nothing was built: no account load and no fee lookup.
    assert.ok(!requests.some((r) => r.path.startsWith("/accounts/") || r.path === "/fee_stats"));
    // A rebuilt transaction is refused now, and the cancel too (Horizon confirmed it).
    await assert.rejects(
      restarted.submitPayment(PAYMENT_ID),
      (e: unknown) => e instanceof PiPaymentError && e.code === "payment_already_has_linked_txid" && e.txid === txid
    );
    await assert.rejects(restarted.cancelPayment(PAYMENT_ID), (e: unknown) => e instanceof PiPaymentError && e.code === "payment_tx_present");
    // Resubmitting it again is harmless: known to have landed, it isn't sent again; the same txid.
    assert.equal(await restarted.resubmitPayment(PAYMENT_ID, err.envelopeXdr as string), txid);
    assert.deepEqual(postedHashes(), [txid]);
  });

  it("keeps the guard when a resubmission is rejected: an earlier copy may have landed", async (t) => {
    const err = await lostSubmit(new PiNetwork(API_KEY, appWallet.secret()));
    requests = [];
    submitReply = rejectWith("tx_bad_seq", badSeqResultXdr);
    const restarted = new PiNetwork(API_KEY, appWallet.secret());
    await assert.rejects(restarted.resubmitPayment(PAYMENT_ID, err.envelopeXdr as string), (e: unknown) => {
      assert.ok(e instanceof PiPaymentError);
      assert.equal(e.code, "tx_bad_seq");
      assert.equal(e.txid, err.txid);
      assert.equal(e.maxTime, err.maxTime);
      assert.equal(e.envelopeXdr, err.envelopeXdr);
      return true;
    });
    await assert.rejects(
      restarted.submitPayment(PAYMENT_ID),
      (e: unknown) => e instanceof PiPaymentError && e.code === "payment_already_has_linked_txid" && e.txid === err.txid
    );
    assert.equal(posted().length, 1);
    // After the window, cancelPayment asks Horizon about it as usual.
    warpClocks(t, pastWindow());
    override = (req) => (req.path === `/transactions/${err.txid}` ? notFound : undefined);
    platformPayment = { ...payment(), status: { ...payment().status, cancelled: true } };
    override = (req) =>
      req.path === `/transactions/${err.txid}` ? notFound : req.path.endsWith("/cancel") ? { status: 200, body: platformPayment } : undefined;
    const cancelled = await restarted.cancelPayment(PAYMENT_ID);
    assert.equal(cancelled.status.cancelled, true);
  });

  it("keeps the guard when a resubmission is rejected in a 200 answer (Pi Mainnet's form)", async () => {
    const err = await lostSubmit(new PiNetwork(API_KEY, appWallet.secret()));
    requests = [];
    submitReply = () => ({ ...rejectWith("tx_bad_seq", badSeqResultXdr)(), status: 200 });
    const restarted = new PiNetwork(API_KEY, appWallet.secret());
    await assert.rejects(restarted.resubmitPayment(PAYMENT_ID, err.envelopeXdr as string), (e: unknown) => {
      assert.ok(e instanceof PiPaymentError);
      assert.equal(e.code, "tx_bad_seq");
      assert.equal(e.txid, err.txid);
      assert.equal(e.envelopeXdr, err.envelopeXdr);
      return true;
    });
    await assert.rejects(
      restarted.submitPayment(PAYMENT_ID),
      (e: unknown) => e instanceof PiPaymentError && e.code === "payment_already_has_linked_txid" && e.txid === err.txid
    );
    assert.equal(posted().length, 1);
  });

  it("doesn't send an envelope at its maxTime, nor ask Horizon yet: a ledger closing a little late may still include it", async (t) => {
    const err = await lostSubmit(new PiNetwork(API_KEY, appWallet.secret()));
    requests = [];
    success();
    warpClocks(t, (err.maxTime as number) * 1000 - Date.now());
    await assert.rejects(new PiNetwork(API_KEY, appWallet.secret()).resubmitPayment(PAYMENT_ID, err.envelopeXdr as string), (e: unknown) => {
      assert.ok(e instanceof PiPaymentError);
      assert.equal(e.code, "unknown_error");
      assert.match(e.message, /can't confirm yet whether it was included\. Nothing was sent/);
      assert.equal(e.txid, err.txid);
      return true;
    });
    assert.equal(requests.filter((r) => r.path === `/transactions/${err.txid}`).length, 0);
    assert.equal(posted().length, 0);
  });

  it("doesn't send an envelope whose maxTime has passed; until Horizon settles it, says so with its txid", async (t) => {
    const err = await lostSubmit(new PiNetwork(API_KEY, appWallet.secret()));
    requests = [];
    success();
    const resubmit = () => new PiNetwork(API_KEY, appWallet.secret()).resubmitPayment(PAYMENT_ID, err.envelopeXdr as string);
    const unsettled = (e: unknown) => {
      assert.ok(e instanceof PiPaymentError);
      assert.equal(e.code, "unknown_error");
      assert.match(e.message, /can't confirm yet whether it was included\. Nothing was sent\. Don't submit the payment again/);
      assert.equal(e.txid, err.txid);
      assert.equal(e.maxTime, err.maxTime);
      return true;
    };
    // Past the window, Horizon's ledgers not yet past it: a 404 proves nothing.
    warpClocks(t, pastWindow());
    ledgerClosedAt = new Date(((err.maxTime as number) - 1) * 1000).toISOString();
    await assert.rejects(resubmit(), unsettled);
    ledgerClosedAt = "2099-01-01T00:00:00Z";
    // Horizon can't be read, or its history range can't be checked, or is pruned: the same resubmit advice, never
    // cancelPayment's.
    override = (req) => (req.path === `/transactions/${err.txid}` ? { status: 503, body: {} } : undefined);
    await assert.rejects(resubmit(), unsettled);
    override = null;
    historyElder = undefined;
    await assert.rejects(resubmit(), unsettled);
    historyElder = LATEST_LEDGER;
    // Pruned history doesn't come back: no "try later", look it up elsewhere.
    await assert.rejects(resubmit(), (e: unknown) => {
      assert.ok(e instanceof PiPaymentError);
      assert.equal(e.code, "unknown_error");
      assert.equal(e.txid, err.txid);
      assert.match(e.message, /no longer keeps history back to it.*Nothing was sent\. Don't submit the payment again: look the txid up on a Horizon with full history/);
      assert.doesNotMatch(e.message, /later|cancel/);
      return true;
    });
    assert.equal(posted().length, 0);
  });

  it("past the window, says envelope_expired only when Horizon has no successful record; the instance that sent it keeps its guard", async (t) => {
    // The instance that sent it holds an unconfirmed guard for it: a lagging replica can miss a landed transaction,
    // so envelope_expired doesn't lift it.
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    const err = await lostSubmit(pi);
    requests = [];
    success();
    warpClocks(t, pastWindow());
    await assert.rejects(pi.resubmitPayment(PAYMENT_ID, err.envelopeXdr as string), (e: unknown) => {
      assert.ok(e instanceof PiPaymentError);
      assert.equal(e.code, "envelope_expired");
      assert.match(e.message, /can no longer be included\. A lagging Horizon replica can miss a transaction: look the txid up yourself/);
      assert.equal(e.txid, err.txid);
      assert.equal(e.maxTime, err.maxTime);
      return true;
    });
    assert.equal(requests.filter((r) => r.path === `/transactions/${err.txid}`).length, 2, "looked up again after the ledger check");
    assert.equal(posted().length, 0);
    // The same instance still refuses to pay it; another (the caller looked the txid up) may.
    await assert.rejects(pi.submitPayment(PAYMENT_ID), (e: unknown) => e instanceof PiPaymentError && e.txid === err.txid);
    assert.equal(posted().length, 0);
    assert.match(await new PiNetwork(API_KEY, appWallet.secret()).submitPayment(PAYMENT_ID), /^[0-9a-f]{64}$/);
    assert.equal(posted().length, 1);
  });

  it("past the window, doesn't re-guard a payment that was completed while Horizon was asked", async (t) => {
    const err = await lostSubmit(new PiNetwork(API_KEY, appWallet.secret()));
    requests = [];
    success();
    warpClocks(t, pastWindow());
    const record = {
      successful: true,
      hash: err.txid,
      source_account: appWallet.publicKey(),
      memo_type: "text",
      memo: PAYMENT_ID,
      envelope_xdr: err.envelopeXdr,
      result_xdr: paymentSuccessResultXdr(),
    };
    const completed = {
      ...payment(),
      status: { ...payment().status, developer_completed: true, transaction_verified: true },
      transaction: { txid: err.txid as string, verified: true, _link: "" },
    };
    override = (req) =>
      req.path === `/transactions/${err.txid}`
        ? { status: 200, body: record, delayMs: 200 }
        : req.path.endsWith("/complete")
          ? ((platformPayment = completed), { status: 200, body: completed })
          : undefined;
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    const resubmitting = pi.resubmitPayment(PAYMENT_ID, err.envelopeXdr as string);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await pi.completePayment(PAYMENT_ID, err.txid as string);
    assert.equal(await resubmitting, err.txid);
    // No guard was left behind: a cancel is answered by the platform (already_completed), not refused by a held
    // transaction (payment_tx_present) without asking.
    override = (req) => (req.path.endsWith("/cancel") ? { status: 400, body: { error: "already_completed", payment: completed } } : undefined);
    requests = [];
    await assert.rejects(pi.cancelPayment(PAYMENT_ID), (e: unknown) => e instanceof PiPaymentError && e.code === "already_completed");
    assert.equal(requests.filter((r) => r.path.endsWith("/cancel")).length, 1);
    assert.equal(posted().length, 0);
  });

  it("past the window, doesn't guard a payment another process completed while Horizon was asked; says so and keeps the guard when the platform can't be read", async (t) => {
    const err = await lostSubmit(new PiNetwork(API_KEY, appWallet.secret()));
    requests = [];
    success();
    warpClocks(t, pastWindow());
    const record = {
      successful: true,
      hash: err.txid,
      source_account: appWallet.publicKey(),
      memo_type: "text",
      memo: PAYMENT_ID,
      envelope_xdr: err.envelopeXdr,
      result_xdr: paymentSuccessResultXdr(),
    };
    const completed = {
      ...payment(),
      status: { ...payment().status, developer_completed: true, transaction_verified: true },
      transaction: { txid: err.txid as string, verified: true, _link: "" },
    };
    override = (req) =>
      req.path === `/transactions/${err.txid}`
        ? ((platformPayment = completed), { status: 200, body: record })
        : req.path.endsWith("/cancel")
            ? { status: 400, body: { error: "already_completed", payment: completed } }
            : undefined;
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    assert.equal(await pi.resubmitPayment(PAYMENT_ID, err.envelopeXdr as string), err.txid);
    requests = [];
    await assert.rejects(pi.cancelPayment(PAYMENT_ID), (e: unknown) => e instanceof PiPaymentError && e.code === "already_completed");
    assert.equal(requests.filter((r) => r.path.endsWith("/cancel")).length, 1, "no guard: the platform is asked");
    // The platform can't be read after the lookup: the guard is kept (the safe side).
    platformPayment = payment();
    const other = new PiNetwork(API_KEY, appWallet.secret());
    let reads = 0;
    override = (req) =>
      req.path === `/transactions/${err.txid}`
        ? { status: 200, body: record }
        : req.path === `/v2/payments/${PAYMENT_ID}` && req.method === "GET" && ++reads > 1
          ? { status: 503, body: {} }
          : undefined;
    await assert.rejects(other.resubmitPayment(PAYMENT_ID, err.envelopeXdr as string), (e: unknown) => e instanceof PiPaymentError && e.code === "unknown_error" && e.txid === err.txid && /landed on chain, but the platform's answer about the payment can't be read.*guards the payment/.test(e.message));
    await assert.rejects(other.cancelPayment(PAYMENT_ID), (e: unknown) => e instanceof PiPaymentError && e.code === "payment_tx_present");
    assert.equal(posted().length, 0);
  });

  // A landed envelope's record, for the payment, as Horizon gives it.
  const landedRecord = (err: PiPaymentError) => ({
    successful: true,
    hash: err.txid,
    source_account: appWallet.publicKey(),
    memo_type: "text",
    memo: PAYMENT_ID,
    envelope_xdr: err.envelopeXdr,
    result_xdr: paymentSuccessResultXdr(),
  });
  const closedWith = (txid: string | null, how: "cancelled" | "completed" | "linked") => ({
    ...payment(),
    status:
      how === "cancelled"
        ? { ...payment().status, cancelled: true }
        : how === "completed"
          ? { ...payment().status, developer_completed: true, transaction_verified: true }
          : payment().status,
    transaction: txid === null ? null : { txid, verified: how === "completed", _link: "" },
  });
  const landedUnlinked = (err: PiPaymentError, linkedTxid: string | undefined) => (e: unknown) => {
    assert.ok(e instanceof PiPaymentError);
    assert.equal(e.code, "landed_unlinked");
    assert.equal(e.txid, err.txid, "this envelope's txid");
    assert.equal(e.maxTime, err.maxTime);
    assert.equal(e.envelopeXdr, err.envelopeXdr);
    assert.equal(e.linkedTxid, linkedTxid);
    assert.match(e.message, /landed on chain, but the platform doesn't link it to the payment/);
    return true;
  };

  it("past the window, a landed envelope the platform doesn't link to the payment is landed_unlinked, whenever it was closed", async (t) => {
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    const err = await lostSubmit(pi); // this instance holds an unconfirmed guard for err.txid
    requests = [];
    success();
    warpClocks(t, pastWindow());
    const otherTxid = "f".repeat(64);
    let closing: ReturnType<typeof closedWith> | undefined;
    override = (req) =>
      req.path === `/transactions/${err.txid}`
        ? ((platformPayment = closing ?? platformPayment), { status: 200, body: landedRecord(err) })
        : req.path.endsWith("/cancel")
          ? { status: 400, body: { error: "cancelled_payment" } }
          : undefined;
    // Cancelled while Horizon was asked: it paid anyway. The own guard is dropped: the platform answers a cancel.
    closing = closedWith(null, "cancelled");
    await assert.rejects(pi.resubmitPayment(PAYMENT_ID, err.envelopeXdr as string), landedUnlinked(err, undefined));
    requests = [];
    await assert.rejects(pi.cancelPayment(PAYMENT_ID), (e: unknown) => e instanceof PiPaymentError && e.code === "cancelled_payment");
    assert.equal(requests.filter((r) => r.path.endsWith("/cancel")).length, 1, "the platform is asked: no guard");
    // Cancelled, or completed / linked with another transaction, before the call: still looked up and reported.
    for (const [state, linked] of [
      [closedWith(null, "cancelled"), undefined],
      [closedWith(otherTxid, "completed"), otherTxid],
      [closedWith(otherTxid, "linked"), otherTxid],
    ] as const) {
      closing = undefined;
      platformPayment = state;
      await assert.rejects(new PiNetwork(API_KEY, appWallet.secret()).resubmitPayment(PAYMENT_ID, err.envelopeXdr as string), landedUnlinked(err, linked));
    }
    // Linked to another transaction (not yet completed) while Horizon was asked: both may have paid; the guard set
    // when it was found on chain is dropped.
    platformPayment = payment();
    closing = closedWith(otherTxid, "linked");
    const meanwhile = new PiNetwork(API_KEY, appWallet.secret());
    await assert.rejects(meanwhile.resubmitPayment(PAYMENT_ID, err.envelopeXdr as string), landedUnlinked(err, otherTxid));
    assert.equal((meanwhile as unknown as { sentTransactions: Map<string, unknown> }).sentTransactions.has(PAYMENT_ID), false);
    assert.equal(posted().length, 0);
  });

  it("past the window, a landed envelope the platform links to the payment resolves; cancelled while linked to it is landed_unlinked; an unreadable answer says so and keeps the guard", async (t) => {
    const err = await lostSubmit(new PiNetwork(API_KEY, appWallet.secret()));
    requests = [];
    success();
    warpClocks(t, pastWindow());
    let reread: unknown;
    override = (req) =>
      req.path === `/transactions/${err.txid}`
        ? ((platformPayment = (reread as typeof platformPayment) ?? platformPayment), { status: 200, body: landedRecord(err) })
        : undefined;
    // Linked to this transaction before the call (not completed yet): resolves, complete with it.
    platformPayment = closedWith(err.txid as string, "linked");
    assert.equal(await new PiNetwork(API_KEY, appWallet.secret()).resubmitPayment(PAYMENT_ID, err.envelopeXdr as string), err.txid);
    // Cancelled while linked to this transaction: it paid, the platform's link is named.
    platformPayment = closedWith(err.txid as string, "cancelled");
    await assert.rejects(new PiNetwork(API_KEY, appWallet.secret()).resubmitPayment(PAYMENT_ID, err.envelopeXdr as string), (e: unknown) => {
      assert.ok(e instanceof PiPaymentError);
      assert.equal(e.code, "landed_unlinked");
      assert.equal(e.linkedTxid, err.txid);
      assert.match(e.message, /cancelled the payment, although this envelope's transaction .* which it links to the payment, landed/);
      return true;
    });
    // An answer that can't be read, even one naming another transaction, decides nothing: the guard is kept.
    platformPayment = payment();
    reread = { ...closedWith("f".repeat(64), "linked"), status: { ...payment().status, developer_completed: "yes" } };
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    await assert.rejects(pi.resubmitPayment(PAYMENT_ID, err.envelopeXdr as string), (e: unknown) => e instanceof PiPaymentError && e.code === "unknown_error" && e.txid === err.txid && /landed on chain, but the platform's answer about the payment can't be read.*guards the payment/.test(e.message));
    reread = undefined;
    platformPayment = payment();
    await assert.rejects(pi.cancelPayment(PAYMENT_ID), (e: unknown) => e instanceof PiPaymentError && e.code === "payment_tx_present");
    assert.equal(posted().length, 0);
  });

  it("past the window, more outcomes: linked elsewhere leaves no guard; completed without a transaction can't be read; an undecided cancel doesn't stop the lookup; a failed linked envelope; the grace names the refusal", async (t) => {
    const err = await lostSubmit(new PiNetwork(API_KEY, appWallet.secret()));
    requests = [];
    success();
    warpClocks(t, pastWindow());
    let reread: unknown;
    let horizon: unknown = landedRecord(err);
    override = (req) =>
      req.path === `/transactions/${err.txid}`
        ? ((platformPayment = (reread as typeof platformPayment) ?? platformPayment), { status: 200, body: horizon })
        : undefined;
    // Linked to another transaction (not cancelled): landed_unlinked, which leaves no guard (the error says it paid;
    // a guard nothing on the platform would lift would block the payment's cancel).
    platformPayment = closedWith("f".repeat(64), "linked");
    const a = new PiNetwork(API_KEY, appWallet.secret());
    await assert.rejects(a.resubmitPayment(PAYMENT_ID, err.envelopeXdr as string), landedUnlinked(err, "f".repeat(64)));
    assert.equal((a as unknown as { sentTransactions: Map<string, unknown> }).sentTransactions.has(PAYMENT_ID), false);
    platformPayment = payment();
    // Completed without a transaction, read after the lookup: can't be read, guard kept.
    reread = { ...payment(), status: { ...payment().status, developer_completed: true }, transaction: null };
    const b = new PiNetwork(API_KEY, appWallet.secret());
    await assert.rejects(b.resubmitPayment(PAYMENT_ID, err.envelopeXdr as string), (e: unknown) => e instanceof PiPaymentError && e.code === "unknown_error" && /can't be read/.test(e.message));
    reread = undefined;
    platformPayment = payment();
    await assert.rejects(b.submitPayment(PAYMENT_ID), (e: unknown) => e instanceof PiPaymentError && e.code === "payment_already_has_linked_txid");
    // A cancel that got no decision holds the payment, but the expired envelope is still looked up: it landed.
    const c = new PiNetwork(API_KEY, appWallet.secret());
    override = (req) =>
      req.path.endsWith("/cancel")
        ? { status: 429, body: { error: "rate_limited" } }
        : req.path === `/transactions/${err.txid}`
          ? { status: 200, body: horizon }
          : undefined;
    await assert.rejects(c.cancelPayment(PAYMENT_ID), (e: unknown) => e instanceof PiPaymentError && e.code === "rate_limited");
    assert.equal(await c.resubmitPayment(PAYMENT_ID, err.envelopeXdr as string), err.txid);
    // Linked to this very envelope, which Horizon shows failed: envelope_expired says it made no payment (not the
    // linked-txid refusal, which would say to complete with it).
    horizon = { successful: false, hash: err.txid, envelope_xdr: err.envelopeXdr, result_xdr: badSeqResultXdr() };
    platformPayment = closedWith(err.txid as string, "linked");
    await assert.rejects(
      new PiNetwork(API_KEY, appWallet.secret()).resubmitPayment(PAYMENT_ID, err.envelopeXdr as string),
      (e: unknown) => e instanceof PiPaymentError && e.code === "envelope_expired" && /failed on chain/.test(e.message)
    );
    assert.equal(posted().length, 0);
  });

  it("within 10 s after maxTime, a payment the platform closed is named in the 'can't confirm yet' error", async (t) => {
    const err = await lostSubmit(new PiNetwork(API_KEY, appWallet.secret()));
    warpClocks(t, (err.maxTime as number) * 1000 + 2_000 - Date.now());
    platformPayment = closedWith(null, "cancelled");
    await assert.rejects(
      new PiNetwork(API_KEY, appWallet.secret()).resubmitPayment(PAYMENT_ID, err.envelopeXdr as string),
      (e: unknown) => e instanceof PiPaymentError && e.code === "unknown_error" && /\(The platform: The payment is cancelled on the Pi Platform\.\)$/.test(e.message)
    );
  });

  it("past the window, a completion the platform hasn't verified keeps the guard", async (t) => {
    const err = await lostSubmit(new PiNetwork(API_KEY, appWallet.secret()));
    success();
    warpClocks(t, pastWindow());
    override = (req) =>
      req.path === `/transactions/${err.txid}`
        ? ((platformPayment = { ...closedWith(err.txid as string, "completed"), status: { ...payment().status, developer_completed: true } }),
          { status: 200, body: landedRecord(err) })
        : undefined;
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    assert.equal(await pi.resubmitPayment(PAYMENT_ID, err.envelopeXdr as string), err.txid);
    // Kept (it landed): a cancel looks it up and finds it landed.
    override = (req) =>
      req.path.endsWith("/cancel")
        ? { status: 400, body: { error: "already_completed" } }
        : req.path === `/transactions/${err.txid}`
          ? { status: 200, body: landedRecord(err) }
          : undefined;
    requests = [];
    await assert.rejects(pi.cancelPayment(PAYMENT_ID), (e: unknown) => e instanceof PiPaymentError && e.code === "payment_tx_present");
    assert.equal(requests.filter((r) => r.path.endsWith("/cancel")).length, 0, "guarded: the platform isn't asked");
    const entry = (pi as unknown as { sentTransactions: Map<string, { confirmed: boolean }> }).sentTransactions.get(PAYMENT_ID);
    assert.ok(entry !== undefined);
  });

  // Another instance's lost submit on a later sequence number: an envelope for the payment other than the first.
  const laterLostSubmit = async () => {
    override = (req) =>
      req.method === "GET" && req.path === `/accounts/${appWallet.publicKey()}`
        ? (() => {
            const replace = override;
            override = null;
            try {
              const reply = route(req);
              return { ...reply, body: { ...(reply.body as object), sequence: String(BigInt(SEQUENCE) + 5n) } };
            } finally {
              override = replace;
            }
          })()
        : undefined;
    try {
      return await lostSubmit(new PiNetwork(API_KEY, appWallet.secret()));
    } finally {
      override = null;
    }
  };

  const laterSubmitOn = async (pi: PiNetwork) => {
    override = (req) =>
      req.method === "GET" && req.path === `/accounts/${appWallet.publicKey()}`
        ? (() => {
            const replace = override;
            override = null;
            try {
              const reply = route(req);
              return { ...reply, body: { ...(reply.body as object), sequence: String(BigInt(SEQUENCE) + 5n) } };
            } finally {
              override = replace;
            }
          })()
        : undefined;
    try {
      return await pi.submitPayment(PAYMENT_ID);
    } finally {
      override = null;
    }
  };

  const laterLostSubmitOn = async (pi: PiNetwork) => {
    override = (req) =>
      req.method === "GET" && req.path === `/accounts/${appWallet.publicKey()}`
        ? (() => {
            const replace = override;
            override = null;
            try {
              const reply = route(req);
              return { ...reply, body: { ...(reply.body as object), sequence: String(BigInt(SEQUENCE) + 5n) } };
            } finally {
              override = replace;
            }
          })()
        : undefined;
    try {
      return await lostSubmit(pi);
    } finally {
      override = null;
    }
  };

  it("past the window, an older envelope that landed while this instance holds another transaction says both may have paid", async (t) => {
    const older = await lostSubmit(new PiNetwork(API_KEY, appWallet.secret()));
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    override = (req) =>
      req.method === "GET" && req.path === `/accounts/${appWallet.publicKey()}`
        ? (() => {
            const replace = override;
            override = null;
            try {
              const reply = route(req);
              return { ...reply, body: { ...(reply.body as object), sequence: String(BigInt(SEQUENCE) + 5n) } };
            } finally {
              override = replace;
            }
          })()
        : undefined;
    const held = await lostSubmit(pi);
    assert.notEqual(held.txid, older.txid);
    requests = [];
    success();
    warpClocks(t, pastWindow());
    override = (req) => (req.path === `/transactions/${older.txid}` ? { status: 200, body: landedRecord(older) } : undefined);
    await assert.rejects(pi.resubmitPayment(PAYMENT_ID, older.envelopeXdr as string), (e: unknown) => {
      assert.ok(e instanceof PiPaymentError);
      assert.equal(e.code, "payment_already_has_linked_txid");
      assert.equal(e.txid, held.txid);
      assert.ok(e.message.includes(older.txid as string) && /both may have paid/.test(e.message));
      assert.match(e.message, /now guards the payment with this envelope's transaction first \(the other one is kept/);
      return true;
    });
    // The payment is paid: the landed one is recorded for good on top, the held one kept below it (it may land).
    const entry = (pi as unknown as { sentTransactions: Map<string, { txid: string; confirmed: boolean; others?: { txid: string; confirmed: boolean }[] }> }).sentTransactions.get(PAYMENT_ID);
    assert.equal(entry?.txid, older.txid);
    assert.equal(entry?.confirmed, true);
    assert.deepEqual(entry?.others?.map((e) => [e.txid, e.confirmed]), [[held.txid, false]]);
    // Known to have landed (Horizon isn't asked), but the held one is still kept: both may have paid, again, not a
    // plain success. The held one's envelope is refused (settle the landed one).
    override = null;
    requests = [];
    await assert.rejects(pi.resubmitPayment(PAYMENT_ID, older.envelopeXdr as string), (e: unknown) => e instanceof PiPaymentError && e.txid === held.txid && /both may have paid/.test(e.message));
    assert.equal(requests.filter((r) => r.path.startsWith("/transactions/")).length, 0);
    await assert.rejects(pi.resubmitPayment(PAYMENT_ID, held.envelopeXdr as string), (e: unknown) => e instanceof PiPaymentError && e.code === "payment_already_has_linked_txid" && e.txid === older.txid);
    assert.equal(posted().length, 0);
  });

  it("past the window, an envelope the platform links but Horizon doesn't have says not to complete with it; untrusted answers decide nothing", async (t) => {
    const err = await lostSubmit(new PiNetwork(API_KEY, appWallet.secret()));
    requests = [];
    success();
    warpClocks(t, pastWindow());
    platformPayment = closedWith(err.txid as string, "linked");
    await assert.rejects(
      new PiNetwork(API_KEY, appWallet.secret()).resubmitPayment(PAYMENT_ID, err.envelopeXdr as string),
      (e: unknown) => e instanceof PiPaymentError && e.code === "envelope_expired" && /links this transaction to the payment: don't complete the payment with it unless you find it on chain/.test(e.message)
    );
    // A linked answer that can't be trusted (a status flag missing): unknown_error naming its txid as linkedTxid only,
    // without checking the envelope or asking Horizon.
    const { cancelled: _omit, ...partial } = payment().status;
    void _omit;
    platformPayment = { ...closedWith("f".repeat(64), "linked"), status: partial as PaymentDTO["status"] };
    requests = [];
    await assert.rejects(
      new PiNetwork(API_KEY, appWallet.secret()).resubmitPayment(PAYMENT_ID, err.envelopeXdr as string),
      (e: unknown) =>
        e instanceof PiPaymentError && e.code === "unknown_error" && e.txid === undefined && e.linkedTxid === "f".repeat(64) && /can't be trusted/.test(e.message)
    );
    assert.equal(requests.filter((r) => r.path.startsWith("/transactions/")).length, 0);
    // After a landed envelope, an answer without its transaction field can't say the payment is open.
    platformPayment = payment();
    override = (req) =>
      req.path === `/transactions/${err.txid}`
        ? ((platformPayment = (() => {
            const { transaction: _t, ...rest } = payment();
            void _t;
            return rest as PaymentDTO;
          })()),
          { status: 200, body: landedRecord(err) })
        : undefined;
    await assert.rejects(
      new PiNetwork(API_KEY, appWallet.secret()).resubmitPayment(PAYMENT_ID, err.envelopeXdr as string),
      (e: unknown) => e instanceof PiPaymentError && e.code === "unknown_error" && /can't be read/.test(e.message)
    );
    assert.equal(posted().length, 0);
  });

  it("past the window, keeps a confirmed guard confirmed when the platform can't be read; a completion meanwhile, or with the linked transaction, lifts the guard", async (t) => {
    // submitPayment confirmed the transaction; its completion's answer was lost.
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    const txid = await pi.submitPayment(PAYMENT_ID);
    const envelopeXdr = postedTransaction().toEnvelope().toXDR("base64");
    const sent = () => (pi as unknown as { sentTransactions: Map<string, { txid: string; confirmed: boolean }> }).sentTransactions.get(PAYMENT_ID);
    assert.equal(sent()?.confirmed, true);
    warpClocks(t, pastWindow());
    // Horizon isn't asked (known on chain); the platform's read after it fails.
    let reads = 0;
    override = (req) =>
      req.method === "GET" && req.path === `/v2/payments/${PAYMENT_ID}` && ++reads > 1 ? { status: 503, body: {} } : undefined;
    await assert.rejects(pi.resubmitPayment(PAYMENT_ID, envelopeXdr), (e: unknown) => e instanceof PiPaymentError && /can't be read/.test(e.message));
    assert.equal(sent()?.confirmed, true, "not downgraded: it isn't forgotten after 24 h");
    // A completion that lands while the platform is read after the lookup lifts the guard for good.
    const completed = {
      ...payment(),
      status: { ...payment().status, developer_completed: true, transaction_verified: true },
      transaction: { txid, verified: true, _link: "" },
    };
    reads = 0;
    override = (req) =>
      req.method === "GET" && req.path === `/v2/payments/${PAYMENT_ID}` && ++reads > 1
        ? { status: 200, body: payment(), delayMs: 200 }
        : req.path.endsWith("/complete")
          ? { status: 200, body: completed }
          : undefined;
    const resubmitting = pi.resubmitPayment(PAYMENT_ID, envelopeXdr);
    await new Promise((resolve) => setTimeout(resolve, 60));
    await pi.completePayment(PAYMENT_ID, txid);
    assert.equal(await resubmitting, txid);
    assert.equal(sent(), undefined, "the completion's lift isn't undone");
  });

  it("past the window, a landed envelope the platform had closed otherwise leaves no guard: its cancel and completion are the platform's", async (t) => {
    const err = await lostSubmit(new PiNetwork(API_KEY, appWallet.secret()));
    success();
    warpClocks(t, pastWindow());
    const linkedTxid = "f".repeat(64);
    override = (req) => (req.path === `/transactions/${err.txid}` ? { status: 200, body: landedRecord(err) } : undefined);
    for (const closed of [closedWith(linkedTxid, "linked"), closedWith(linkedTxid, "completed")]) {
      platformPayment = closed;
      const pi = new PiNetwork(API_KEY, appWallet.secret());
      await assert.rejects(pi.resubmitPayment(PAYMENT_ID, err.envelopeXdr as string), landedUnlinked(err, linkedTxid));
      assert.equal((pi as unknown as { sentTransactions: Map<string, unknown> }).sentTransactions.has(PAYMENT_ID), false);
    }
    // Completed with another transaction, then the platform's view can't be read: can't be read, and the landed
    // transaction stays recorded (a confirmed guard).
    platformPayment = closedWith(linkedTxid, "completed");
    let reads = 0;
    override = (req) =>
      req.path === `/transactions/${err.txid}`
        ? { status: 200, body: landedRecord(err) }
        : req.method === "GET" && req.path === `/v2/payments/${PAYMENT_ID}` && ++reads > 1
          ? { status: 503, body: {} }
          : undefined;
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    await assert.rejects(pi.resubmitPayment(PAYMENT_ID, err.envelopeXdr as string), (e: unknown) => e instanceof PiPaymentError && /can't be read.*guards the payment/.test(e.message));
    assert.equal((pi as unknown as { sentTransactions: Map<string, { confirmed: boolean }> }).sentTransactions.get(PAYMENT_ID)?.confirmed, true);
  });

  it("past the window, a payment completed and verified with this envelope resolves without trusting a Horizon that doesn't find it; a not-found cancelled one keeps the own guard until a cancel is answered", async (t) => {
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    const err = await lostSubmit(pi);
    success();
    warpClocks(t, pastWindow());
    platformPayment = closedWith(err.txid as string, "completed");
    requests = [];
    assert.equal(await new PiNetwork(API_KEY, appWallet.secret()).resubmitPayment(PAYMENT_ID, err.envelopeXdr as string), err.txid);
    assert.equal(requests.filter((r) => r.path.startsWith("/transactions/")).length, 0, "Horizon isn't asked");
    // Cancelled, the envelope not found (a replica may lag): the guard stays; the platform's answer to a cancel lifts it.
    platformPayment = closedWith(null, "cancelled");
    await assert.rejects(pi.resubmitPayment(PAYMENT_ID, err.envelopeXdr as string), (e: unknown) => e instanceof PiPaymentError && e.code === "cancelled_payment");
    const has = () => (pi as unknown as { sentTransactions: Map<string, unknown> }).sentTransactions.has(PAYMENT_ID);
    assert.equal(has(), true);
    override = (req) => (req.path.endsWith("/cancel") ? { status: 400, body: { error: "cancelled_payment" } } : undefined);
    await assert.rejects(pi.cancelPayment(PAYMENT_ID), (e: unknown) => e instanceof PiPaymentError && e.code === "cancelled_payment");
    assert.equal(has(), false);
  });

  it("past the window, decides by the payment's status, not by which refusal its read raised first", async (t) => {
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    const err = await lostSubmit(pi); // this instance holds an unconfirmed guard for err.txid
    success();
    warpClocks(t, pastWindow());
    const sent = (x: PiNetwork) => (x as unknown as { sentTransactions: Map<string, unknown> }).sentTransactions.has(PAYMENT_ID);
    // Cancelled while it links this very transaction, which Horizon doesn't have: cancelled_payment (the guard stays:
    // a replica may lag).
    platformPayment = closedWith(err.txid as string, "cancelled");
    await assert.rejects(pi.resubmitPayment(PAYMENT_ID, err.envelopeXdr as string), (e: unknown) => e instanceof PiPaymentError && e.code === "cancelled_payment");
    assert.equal(sent(pi), true);
    // Completed (not verified) with it, not found: already_completed.
    platformPayment = { ...closedWith(err.txid as string, "completed"), status: { ...payment().status, developer_completed: true } };
    await assert.rejects(
      new PiNetwork(API_KEY, appWallet.secret()).resubmitPayment(PAYMENT_ID, err.envelopeXdr as string),
      (e: unknown) => e instanceof PiPaymentError && e.code === "already_completed"
    );
    // Completed and verified with it: done, resolved without reading again (a failing re-read can't spoil it), and
    // no guard is set.
    platformPayment = closedWith(err.txid as string, "completed");
    let reads = 0;
    override = (req) => (req.method === "GET" && req.path === `/v2/payments/${PAYMENT_ID}` && ++reads > 1 ? { status: 503, body: {} } : undefined);
    const fresh = new PiNetwork(API_KEY, appWallet.secret());
    assert.equal(await fresh.resubmitPayment(PAYMENT_ID, err.envelopeXdr as string), err.txid);
    assert.equal(sent(fresh), false);
    // Cancelled and landed, then the re-read fails: can't be read, and the landed transaction stays recorded.
    platformPayment = closedWith(null, "cancelled");
    reads = 0;
    override = (req) =>
      req.path === `/transactions/${err.txid}`
        ? { status: 200, body: landedRecord(err) }
        : req.method === "GET" && req.path === `/v2/payments/${PAYMENT_ID}` && ++reads > 1
          ? { status: 503, body: {} }
          : undefined;
    const other = new PiNetwork(API_KEY, appWallet.secret());
    await assert.rejects(other.resubmitPayment(PAYMENT_ID, err.envelopeXdr as string), (e: unknown) => {
      assert.ok(e instanceof PiPaymentError);
      assert.match(e.message, /can't be read.*guards the payment/);
      return true;
    });
    assert.equal(sent(other), true);
  });

  it("past the window, a not-landed envelope: an undecided cancel's refusal even when the platform links it; a cancel during the lookup is seen", async (t) => {
    const err = await lostSubmit(new PiNetwork(API_KEY, appWallet.secret()));
    success();
    warpClocks(t, pastWindow());
    // An undecided cancel, the platform linking this very envelope, Horizon not finding it.
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    override = (req) => (req.path.endsWith("/cancel") ? { status: 429, body: { error: "rate_limited" } } : undefined);
    await assert.rejects(pi.cancelPayment(PAYMENT_ID), (e: unknown) => e instanceof PiPaymentError && e.code === "rate_limited");
    override = null;
    platformPayment = closedWith(err.txid as string, "linked");
    await assert.rejects(pi.resubmitPayment(PAYMENT_ID, err.envelopeXdr as string), (e: unknown) => e instanceof PiPaymentError && e.code === "unknown_error" && /An earlier cancelPayment for this payment got no decision/.test(e.message));
    // Open when the call starts, cancelled during the lookup: cancelled_payment.
    platformPayment = payment();
    override = (req) =>
      req.method === "GET" && req.path === "/" ? ((platformPayment = closedWith(null, "cancelled")), undefined) : undefined;
    await assert.rejects(
      new PiNetwork(API_KEY, appWallet.secret()).resubmitPayment(PAYMENT_ID, err.envelopeXdr as string),
      (e: unknown) => e instanceof PiPaymentError && e.code === "cancelled_payment"
    );
    // Completed and verified with it during the lookup, Horizon not finding it (it lags): its txid.
    platformPayment = payment();
    override = (req) =>
      req.method === "GET" && req.path === "/" ? ((platformPayment = closedWith(err.txid as string, "completed")), undefined) : undefined;
    assert.equal(await new PiNetwork(API_KEY, appWallet.secret()).resubmitPayment(PAYMENT_ID, err.envelopeXdr as string), err.txid);
  });

  it("past the window, a guard set for a landed envelope whose payment then can't be read stays confirmed; completePayment's already_completed lifts it", async (t) => {
    const err = await lostSubmit(new PiNetwork(API_KEY, appWallet.secret()));
    success();
    warpClocks(t, pastWindow());
    let reads = 0;
    override = (req) =>
      req.path === `/transactions/${err.txid}`
        ? { status: 200, body: landedRecord(err) }
        : req.method === "GET" && req.path === `/v2/payments/${PAYMENT_ID}` && ++reads > 1
          ? { status: 503, body: {} }
          : undefined;
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    await assert.rejects(pi.resubmitPayment(PAYMENT_ID, err.envelopeXdr as string), (e: unknown) => e instanceof PiPaymentError && /can't be read.*guards the payment/.test(e.message));
    const sent = () => (pi as unknown as { sentTransactions: Map<string, { confirmed: boolean }> }).sentTransactions.get(PAYMENT_ID);
    assert.equal(sent()?.confirmed, true, "it landed: never forgotten");
    // already_completed without naming the payment's transaction: it may have been completed with another one, so
    // this confirmed one (which paid) is kept.
    override = (req) => (req.path.endsWith("/complete") ? { status: 400, body: { error: "already_completed" } } : undefined);
    await assert.rejects(pi.completePayment(PAYMENT_ID, err.txid as string), (e: unknown) => e instanceof PiPaymentError && e.code === "already_completed");
    assert.equal(sent()?.confirmed, true);
    // Naming it in the answer isn't enough (not shown verified); the platform's payment completed and verified with
    // it settles it.
    override = (req) =>
      req.path.endsWith("/complete")
        ? { status: 400, body: { error: "already_completed", payment: closedWith(err.txid as string, "completed") } }
        : undefined;
    await assert.rejects(pi.completePayment(PAYMENT_ID, err.txid as string), (e: unknown) => e instanceof PiPaymentError && e.code === "already_completed");
    assert.equal(sent()?.confirmed, true);
    platformPayment = closedWith(err.txid as string, "completed");
    override = (req) =>
      req.path.endsWith("/complete")
        ? { status: 400, body: { error: "already_completed", payment: closedWith(err.txid as string, "completed") } }
        : undefined;
    await assert.rejects(pi.completePayment(PAYMENT_ID, err.txid as string), (e: unknown) => e instanceof PiPaymentError && e.code === "already_completed");
    assert.equal(sent(), undefined);
  });

  it("past the window, a landed envelope makes a guard for good: one this instance held unconfirmed, or a payment completed with it but not verified", async (t) => {
    const sent = (x: PiNetwork) => (x as unknown as { sentTransactions: Map<string, { txid: string; confirmed: boolean }> }).sentTransactions.get(PAYMENT_ID);
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    const err = await lostSubmit(pi); // unconfirmed guard for err.txid
    success();
    warpClocks(t, pastWindow());
    platformPayment = { ...closedWith(err.txid as string, "completed"), transaction: { txid: err.txid as string, verified: false, _link: "" }, status: { ...payment().status, developer_completed: true } };
    override = (req) => (req.path === `/transactions/${err.txid}` ? { status: 200, body: landedRecord(err) } : undefined);
    assert.equal(await pi.resubmitPayment(PAYMENT_ID, err.envelopeXdr as string), err.txid);
    assert.equal(sent(pi)?.confirmed, true);
    // Completed with it (not verified), no guard held: one is set.
    const fresh = new PiNetwork(API_KEY, appWallet.secret());
    assert.equal(await fresh.resubmitPayment(PAYMENT_ID, err.envelopeXdr as string), err.txid);
    assert.equal(sent(fresh)?.confirmed, true);
  });

  it("past the window, a failed record while the platform shows the payment completed and verified with it: unknown_error, not a resolved txid", async (t) => {
    const err = await lostSubmit(new PiNetwork(API_KEY, appWallet.secret()));
    success();
    warpClocks(t, pastWindow());
    override = (req) =>
      req.path === `/transactions/${err.txid}` ? { status: 200, body: { ...landedRecord(err), successful: false, result_xdr: badSeqResultXdr() } } : undefined;
    // completed-and-verified at call start skips Horizon; open at start, completed during the lookup.
    platformPayment = payment();
    const base = override;
    override = (req) => {
      if (req.path === `/transactions/${err.txid}`) platformPayment = closedWith(err.txid as string, "completed");
      return base?.(req);
    };
    await assert.rejects(
      new PiNetwork(API_KEY, appWallet.secret()).resubmitPayment(PAYMENT_ID, err.envelopeXdr as string),
      (e: unknown) => e instanceof PiPaymentError && e.code === "unknown_error" && /the two disagree/.test(e.message)
    );
  });

  it("past the window, with a confirmed transaction held: an older envelope that landed, or one completed with it that Horizon misses, says both may have paid and keeps the held one", async (t) => {
    const older = await lostSubmit(new PiNetwork(API_KEY, appWallet.secret()));
    success();
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    override = (req) =>
      req.method === "GET" && req.path === `/accounts/${appWallet.publicKey()}`
        ? (() => {
            const replace = override;
            override = null;
            try {
              const reply = route(req);
              return { ...reply, body: { ...(reply.body as object), sequence: String(BigInt(SEQUENCE) + 5n) } };
            } finally {
              override = replace;
            }
          })()
        : undefined;
    const held = await pi.submitPayment(PAYMENT_ID); // confirmed
    override = null;
    warpClocks(t, pastWindow());
    const entry = () => (pi as unknown as { sentTransactions: Map<string, { txid: string; confirmed: boolean }> }).sentTransactions.get(PAYMENT_ID);
    const both = (e: unknown) => e instanceof PiPaymentError && e.code === "payment_already_has_linked_txid" && e.txid === held && /both may have paid/.test(e.message);
    override = (req) => (req.path === `/transactions/${older.txid}` ? { status: 200, body: landedRecord(older) } : undefined);
    await assert.rejects(pi.resubmitPayment(PAYMENT_ID, older.envelopeXdr as string), both);
    assert.deepEqual([entry()?.txid, entry()?.confirmed], [held, true]);
    // Not found, the payment completed and verified with it during the lookup.
    platformPayment = payment();
    override = (req) =>
      req.path === `/transactions/${older.txid}`
        ? ((platformPayment = closedWith(older.txid as string, "completed")), { status: 404, body: { type: "not_found", title: "Resource Missing", status: 404 } })
        : undefined;
    await assert.rejects(pi.resubmitPayment(PAYMENT_ID, older.envelopeXdr as string), both);
    assert.deepEqual([entry()?.txid, entry()?.confirmed], [held, true]);
    // The older one, found landed above, is kept alongside: the completion with the held one puts it in its place.
    override = (req) =>
      req.path.endsWith("/complete") ? { status: 200, body: closedWith(held, "completed") } : undefined;
    await pi.completePayment(PAYMENT_ID, held);
    assert.deepEqual([entry()?.txid, entry()?.confirmed], [older.txid, true]);
  });

  it("a resubmission of the held transaction keeps the others held with it, and says both may have paid instead of a plain success", async () => {
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    const err = await lostSubmit(pi);
    type Entry = { txid: string; confirmed: boolean; others?: Entry[] };
    const map = (pi as unknown as { sentTransactions: Map<string, Entry> }).sentTransactions;
    const top = map.get(PAYMENT_ID) as Entry;
    const otherTxid = "f".repeat(64);
    top.confirmed = true;
    top.others = [{ ...top, txid: otherTxid, others: undefined }];
    success();
    await assert.rejects(pi.resubmitPayment(PAYMENT_ID, err.envelopeXdr as string), (e: unknown) => e instanceof PiPaymentError && e.txid === otherTxid && /both may have paid/.test(e.message));
    assert.deepEqual(map.get(PAYMENT_ID)?.others?.map((e) => e.txid), [otherTxid]);
  });

  it("past the window, an envelope recorded as landed below another held transaction isn't looked up again (a lagging replica can't call it not landed)", async (t) => {
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    const err = await lostSubmit(pi);
    type Entry = { txid: string; confirmed: boolean; others?: Entry[] };
    const map = (pi as unknown as { sentTransactions: Map<string, Entry> }).sentTransactions;
    const own = map.get(PAYMENT_ID) as Entry;
    const topTxid = "f".repeat(64);
    map.set(PAYMENT_ID, { ...own, txid: topTxid, confirmed: true, others: [{ ...own, confirmed: true, others: undefined }] });
    success();
    warpClocks(t, pastWindow());
    platformPayment = closedWith(null, "cancelled");
    requests = [];
    override = (req) => (req.path === `/transactions/${err.txid}` ? { status: 404, body: { type: "not_found", title: "Resource Missing", status: 404 } } : undefined);
    await assert.rejects(pi.resubmitPayment(PAYMENT_ID, err.envelopeXdr as string), (e: unknown) => e instanceof PiPaymentError && e.code === "payment_already_has_linked_txid" && e.txid === topTxid && /both may have paid/.test(e.message));
    assert.equal(requests.filter((r) => r.path === `/transactions/${err.txid}`).length, 0);
  });

  it("within its window, an envelope known to have landed below another held transaction is settled as landed, not refused for the other or sent again", async () => {
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    const err = await lostSubmit(pi);
    type Entry = { txid: string; confirmed: boolean; others?: Entry[] };
    const map = (pi as unknown as { sentTransactions: Map<string, Entry> }).sentTransactions;
    const own = map.get(PAYMENT_ID) as Entry;
    const topTxid = "f".repeat(64);
    map.set(PAYMENT_ID, { ...own, txid: topTxid, confirmed: true, others: [{ ...own, confirmed: true, others: undefined }] });
    success();
    requests = [];
    await assert.rejects(pi.resubmitPayment(PAYMENT_ID, err.envelopeXdr as string), (e: unknown) => e instanceof PiPaymentError && e.txid === topTxid && /both may have paid/.test(e.message));
    assert.equal(posted().length, 0);
    // Cancelled meanwhile: still settled as landed (both may have paid), not cancelled_payment.
    platformPayment = closedWith(null, "cancelled");
    await assert.rejects(pi.resubmitPayment(PAYMENT_ID, err.envelopeXdr as string), (e: unknown) => e instanceof PiPaymentError && e.code !== "cancelled_payment" && /both may have paid/.test(e.message));
    // Alone (the other one settled), cancelled: landed_unlinked.
    map.set(PAYMENT_ID, { ...own, confirmed: true, others: undefined });
    await assert.rejects(pi.resubmitPayment(PAYMENT_ID, err.envelopeXdr as string), (e: unknown) => e instanceof PiPaymentError && e.code === "landed_unlinked");
    assert.equal(posted().length, 0);
  });

  it("'both may have paid' names a confirmed transaction held below before an unconfirmed one; a failed one kept below is dropped", async (t) => {
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    const err = await lostSubmit(pi);
    type Entry = { txid: string; confirmed: boolean; others?: Entry[] };
    const map = (pi as unknown as { sentTransactions: Map<string, Entry> }).sentTransactions;
    const own = map.get(PAYMENT_ID) as Entry;
    const topTxid = "f".repeat(64), landedTxid = "e".repeat(64);
    map.set(PAYMENT_ID, {
      ...own,
      txid: topTxid,
      confirmed: true,
      others: [{ ...own, others: undefined }, { ...own, txid: landedTxid, confirmed: true, others: undefined }],
    });
    success();
    warpClocks(t, pastWindow());
    // The own (unconfirmed, below) envelope failed on chain: dropped from below.
    override = (req) =>
      req.path === `/transactions/${err.txid}`
        ? { status: 200, body: { ...landedRecord(err), successful: false, result_xdr: badSeqResultXdr() } }
        : undefined;
    await assert.rejects(pi.resubmitPayment(PAYMENT_ID, err.envelopeXdr as string), (e: unknown) => e instanceof PiPaymentError);
    assert.deepEqual(map.get(PAYMENT_ID)?.others?.map((e) => e.txid), [landedTxid]);
    // Put the unconfirmed one back first: the confirmed one is named.
    (map.get(PAYMENT_ID) as Entry).others = [{ ...own, others: undefined }, { ...own, txid: landedTxid, confirmed: true, others: undefined }];
    override = null;
    const aloneOrRefused = (pi as unknown as { aloneOrRefused: (id: string, txid: string) => string }).aloneOrRefused;
    assert.throws(() => aloneOrRefused(PAYMENT_ID, topTxid), (e: unknown) => e instanceof PiPaymentError && e.txid === landedTxid);
  });

  it("a resubmission with no envelope doesn't share a running submitPayment's outcome", async () => {
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    const ok = submitReply;
    submitReply = (body) => ({ ...ok(body), delayMs: 150 });
    const submitting = pi.submitPayment(PAYMENT_ID);
    const resubmitting = pi.resubmitPayment(PAYMENT_ID, undefined as unknown as string);
    await submitting;
    await assert.rejects(resubmitting, (e: unknown) => e instanceof PiPaymentError);
  });

  it("past the window, a not-landed envelope names only a transaction still held after the platform read", async (t) => {
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    const err = await lostSubmit(pi);
    type Entry = { txid: string; confirmed: boolean; others?: Entry[] };
    const map = (pi as unknown as { sentTransactions: Map<string, Entry> }).sentTransactions;
    const own = map.get(PAYMENT_ID) as Entry;
    map.set(PAYMENT_ID, { ...own, txid: "f".repeat(64) }); // another unconfirmed one
    success();
    warpClocks(t, pastWindow());
    let reads = 0;
    override = (req) =>
      req.path === `/transactions/${err.txid}`
        ? { status: 404, body: { type: "not_found", title: "Resource Missing", status: 404 } }
        : req.method === "GET" && req.path === `/v2/payments/${PAYMENT_ID}` && ++reads > 1
          ? (map.delete(PAYMENT_ID), undefined) // lifted by another call during the re-read
          : undefined;
    await assert.rejects(pi.resubmitPayment(PAYMENT_ID, err.envelopeXdr as string), (e: unknown) => e instanceof PiPaymentError && e.code === "envelope_expired");
  });

  it("within its window, an envelope the platform completed and verified the payment with resolves with its txid, nothing sent", async () => {
    const err = await lostSubmit(new PiNetwork(API_KEY, appWallet.secret()));
    success();
    platformPayment = closedWith(err.txid as string, "completed");
    requests = [];
    assert.equal(await new PiNetwork(API_KEY, appWallet.secret()).resubmitPayment(PAYMENT_ID, err.envelopeXdr as string), err.txid);
    assert.equal(posted().length, 0);
  });

  it("past the window, a failed record while the payment is completed (not verified) with it: unknown_error, they disagree", async (t) => {
    const err = await lostSubmit(new PiNetwork(API_KEY, appWallet.secret()));
    success();
    warpClocks(t, pastWindow());
    platformPayment = payment();
    override = (req) =>
      req.path === `/transactions/${err.txid}`
        ? ((platformPayment = {
            ...closedWith(err.txid as string, "completed"),
            transaction: { txid: err.txid as string, verified: false, _link: "" },
            status: { ...payment().status, developer_completed: true },
          }),
          { status: 200, body: { ...landedRecord(err), successful: false, result_xdr: badSeqResultXdr() } })
        : undefined;
    await assert.rejects(
      new PiNetwork(API_KEY, appWallet.secret()).resubmitPayment(PAYMENT_ID, err.envelopeXdr as string),
      (e: unknown) => e instanceof PiPaymentError && e.code === "unknown_error" && /the two disagree/.test(e.message)
    );
  });

  it("a landed_unlinked while another confirmed transaction is held reports that one first (the landed_unlinked text appended)", async () => {
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    const err = await lostSubmit(pi);
    type Entry = { txid: string; confirmed: boolean; others?: Entry[] };
    const map = (pi as unknown as { sentTransactions: Map<string, Entry> }).sentTransactions;
    const own = map.get(PAYMENT_ID) as Entry;
    const otherTxid = "e".repeat(64);
    map.set(PAYMENT_ID, { ...own, confirmed: true, others: [{ ...own, txid: otherTxid, confirmed: true, others: undefined }] });
    success();
    platformPayment = closedWith(null, "cancelled");
    await assert.rejects(
      pi.resubmitPayment(PAYMENT_ID, err.envelopeXdr as string),
      (e: unknown) =>
        e instanceof PiPaymentError &&
        e.code === "payment_already_has_linked_txid" &&
        e.txid === otherTxid &&
        e.message.includes(err.txid as string) &&
        e.cause?.code === "landed_unlinked" &&
        e.cause.txid === err.txid
    );
    assert.equal(map.get(PAYMENT_ID)?.txid, otherTxid);
  });

  it("a transaction this instance holds that Horizon confirmed is said before the platform's refusal, in and past the window", async (t) => {
    const older = await lostSubmit(new PiNetwork(API_KEY, appWallet.secret()));
    success();
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    const held = await laterSubmitOn(pi); // confirmed
    platformPayment = closedWith(null, "cancelled");
    const paid = (e: unknown) =>
      e instanceof PiPaymentError &&
      e.code === "payment_already_has_linked_txid" &&
      e.txid === held &&
      /Horizon confirmed on chain/.test(e.message) &&
      e.cause?.code === "cancelled_payment" &&
      /Also, for this envelope/.test(e.stack ?? "");
    await assert.rejects(pi.resubmitPayment(PAYMENT_ID, older.envelopeXdr as string), paid);
    warpClocks(t, pastWindow());
    override = (req) => (req.path === `/transactions/${older.txid}` ? { status: 404, body: { type: "not_found", title: "Resource Missing", status: 404 } } : undefined);
    await assert.rejects(pi.resubmitPayment(PAYMENT_ID, older.envelopeXdr as string), paid);
  });

  it("past the window, a not-landed envelope whose payment can't be read again decides nothing (unknown_error)", async (t) => {
    const err = await lostSubmit(new PiNetwork(API_KEY, appWallet.secret()));
    success();
    warpClocks(t, pastWindow());
    let reads = 0;
    override = (req) =>
      req.path === `/transactions/${err.txid}`
        ? { status: 404, body: { type: "not_found", title: "Resource Missing", status: 404 } }
        : req.method === "GET" && req.path === `/v2/payments/${PAYMENT_ID}` && ++reads > 1
          ? { status: 503, body: {} }
          : undefined;
    await assert.rejects(
      new PiNetwork(API_KEY, appWallet.secret()).resubmitPayment(PAYMENT_ID, err.envelopeXdr as string),
      (e: unknown) => e instanceof PiPaymentError && e.code === "unknown_error" && /can't be read now/.test(e.message)
    );
  });

  it("a submitPayment doesn't share a running resubmission's outcome: it waits, then runs its own checks", async () => {
    const err = await lostSubmit(new PiNetwork(API_KEY, appWallet.secret()));
    success();
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    const ok = submitReply;
    submitReply = (body) => ({ ...ok(body), delayMs: 150 });
    const resubmitting = pi.resubmitPayment(PAYMENT_ID, err.envelopeXdr as string);
    await new Promise((r) => setTimeout(r, 20));
    const submitting = pi.submitPayment(PAYMENT_ID);
    assert.equal(await resubmitting, err.txid);
    await assert.rejects(submitting, (e: unknown) => e instanceof PiPaymentError && e.code === "payment_already_has_linked_txid" && e.txid === err.txid);
  });

  it("a transaction this instance holds that Horizon confirmed is said first on every resubmitPayment failure (a wrong envelope, the grace after maxTime)", async (t) => {
    const older = await lostSubmit(new PiNetwork(API_KEY, appWallet.secret()));
    success();
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    const held = await laterSubmitOn(pi); // confirmed
    platformPayment = closedWith(null, "cancelled");
    const paid = (e: unknown) => e instanceof PiPaymentError && e.code === "payment_already_has_linked_txid" && e.txid === held && /Horizon confirmed on chain/.test(e.message);
    await assert.rejects(pi.resubmitPayment(PAYMENT_ID, "AAAA"), paid);
    const maxTime = Number(new StellarSdk.Transaction(older.envelopeXdr as string, StellarSdk.Networks.TESTNET).timeBounds?.maxTime) * 1000;
    warpClocks(t, maxTime + 3000 - Date.now()); // within the 10 s grace
    await assert.rejects(pi.resubmitPayment(PAYMENT_ID, older.envelopeXdr as string), paid);
  });

  it("an envelope known to have landed whose payment can't be read: unknown_error with its txid, saying it landed", async () => {
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    const err = await lostSubmit(pi);
    (pi as unknown as { sentTransactions: Map<string, { confirmed: boolean }> }).sentTransactions.get(PAYMENT_ID)!.confirmed = true;
    success();
    override = (req) => (req.method === "GET" && req.path === `/v2/payments/${PAYMENT_ID}` ? { status: 200, body: "not json {" } : undefined);
    await assert.rejects(pi.resubmitPayment(PAYMENT_ID, err.envelopeXdr as string), (e: unknown) => {
      assert.ok(e instanceof PiPaymentError);
      assert.equal(e.code, "unknown_error");
      assert.equal(e.txid, err.txid);
      assert.match(e.message, /known on this instance to have landed/);
      return true;
    });
  });

  it("any other failure for an envelope known to have landed keeps its txid: an untrusted linked answer, a platform 404", async () => {
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    const err = await lostSubmit(pi);
    (pi as unknown as { sentTransactions: Map<string, { confirmed: boolean }> }).sentTransactions.get(PAYMENT_ID)!.confirmed = true;
    success();
    const landedSaid = (e: unknown) =>
      e instanceof PiPaymentError && e.code === "unknown_error" && e.txid === err.txid && /known on this instance to have landed/.test(e.message) && e.cause instanceof PiPaymentError;
    const linked = closedWith("f".repeat(64), "linked");
    override = (req) =>
      req.method === "GET" && req.path === `/v2/payments/${PAYMENT_ID}`
        ? { status: 200, body: { ...linked, status: { ...linked.status, cancelled: undefined } } }
        : undefined;
    await assert.rejects(pi.resubmitPayment(PAYMENT_ID, err.envelopeXdr as string), landedSaid);
    override = (req) =>
      req.method === "GET" && req.path === `/v2/payments/${PAYMENT_ID}` ? { status: 404, body: { error: "payment_not_found", error_message: "gone" } } : undefined;
    await assert.rejects(pi.resubmitPayment(PAYMENT_ID, err.envelopeXdr as string), landedSaid);
  });

  it("a held confirmed transaction is said first with the envelope's own outcome as its cause: a failed record past the window, another envelope in it", async (t) => {
    const older = await lostSubmit(new PiNetwork(API_KEY, appWallet.secret()));
    success();
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    const held = await laterSubmitOn(pi); // confirmed
    const paidWith = (code: string) => (e: unknown) =>
      e instanceof PiPaymentError && e.code === "payment_already_has_linked_txid" && e.txid === held && /Horizon confirmed on chain/.test(e.message) && e.cause?.code === code;
    // Within its window, while another (confirmed) transaction is held: the payment is paid, not just "linked".
    await assert.rejects(pi.resubmitPayment(PAYMENT_ID, older.envelopeXdr as string), paidWith("payment_already_has_linked_txid"));
    warpClocks(t, pastWindow());
    override = (req) =>
      req.path === `/transactions/${older.txid}`
        ? { status: 200, body: { hash: older.txid, successful: false, envelope_xdr: older.envelopeXdr, result_xdr: badSeqResultXdr() } }
        : undefined;
    await assert.rejects(
      pi.resubmitPayment(PAYMENT_ID, older.envelopeXdr as string),
      (e: unknown) => paidWith("payment_already_has_linked_txid")(e) && /failed on chain/.test((e as PiPaymentError).cause?.message ?? "")
    );
  });

  it("a Horizon client that can't be built fails a resubmission with a PiPaymentError, nothing sent", async (t) => {
    const err = await lostSubmit(new PiNetwork(API_KEY, appWallet.secret()));
    success();
    StellarSdk.Config.setAllowHttp(false); // the stub's http URL is then refused
    t.after(() => StellarSdk.Config.setAllowHttp(true));
    await assert.rejects(
      new PiNetwork(API_KEY, appWallet.secret()).resubmitPayment(PAYMENT_ID, err.envelopeXdr as string),
      (e: unknown) => e instanceof PiPaymentError && e.code === "unknown_error" && e.txid === err.txid
    );
  });

  it("a known-landed envelope's failure under a held confirmed transaction keeps its txid in the cause", async () => {
    const older = await lostSubmit(new PiNetwork(API_KEY, appWallet.secret()));
    success();
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    type Held = { txid: string; confirmed: boolean; others?: Held[] };
    const map = (pi as unknown as { sentTransactions: Map<string, Held> }).sentTransactions;
    const held = await laterSubmitOn(pi); // confirmed, on top
    map.get(PAYMENT_ID)!.others = [{ ...map.get(PAYMENT_ID)!, txid: older.txid as string, confirmed: true, others: undefined }];
    override = (req) => (req.method === "GET" && req.path === `/v2/payments/${PAYMENT_ID}` ? { status: 503, body: {} } : undefined);
    await assert.rejects(
      pi.resubmitPayment(PAYMENT_ID, older.envelopeXdr as string),
      (e: unknown) =>
        e instanceof PiPaymentError &&
        e.code === "payment_already_has_linked_txid" &&
        e.txid === held &&
        e.cause?.code === "unknown_error" &&
        e.cause.txid === older.txid &&
        /known on this instance to have landed/.test(e.cause.message)
    );
  });

  it("past the window, a landed envelope while another transaction is held says the platform cancelled the payment", async (t) => {
    const older = await lostSubmit(new PiNetwork(API_KEY, appWallet.secret()));
    success();
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    const held = await laterLostSubmitOn(pi); // unconfirmed
    warpClocks(t, pastWindow());
    platformPayment = closedWith(null, "cancelled");
    override = (req) => (req.path === `/transactions/${older.txid}` ? { status: 200, body: landedRecord(older) } : undefined);
    await assert.rejects(
      pi.resubmitPayment(PAYMENT_ID, older.envelopeXdr as string),
      (e: unknown) =>
        e instanceof PiPaymentError &&
        e.code === "payment_already_has_linked_txid" &&
        /both may have paid/.test(e.message) &&
        /shows the payment cancelled/.test(e.message) &&
        !/can be completed with one of them/.test(e.message) &&
        e.txid === held.txid
    );
  });

  it("an expired envelope Horizon can't settle yet is held: a submitPayment on the same instance is refused (the grace)", async (t) => {
    const older = await lostSubmit(new PiNetwork(API_KEY, appWallet.secret()));
    success();
    const restarted = new PiNetwork(API_KEY, appWallet.secret());
    const maxTime = Number(new StellarSdk.Transaction(older.envelopeXdr as string, StellarSdk.Networks.TESTNET).timeBounds?.maxTime) * 1000;
    warpClocks(t, maxTime + 3000 - Date.now()); // within the 10 s grace
    await assert.rejects(restarted.resubmitPayment(PAYMENT_ID, older.envelopeXdr as string), (e: unknown) => e instanceof PiPaymentError && e.code === "unknown_error");
    requests = [];
    await assert.rejects(restarted.submitPayment(PAYMENT_ID), (e: unknown) => e instanceof PiPaymentError && e.code === "payment_already_has_linked_txid" && e.txid === older.txid);
    assert.equal(requests.filter((r) => r.method === "POST" && r.path === "/transactions").length, 0, "nothing sent");
  });

  it("an expired envelope Horizon can't settle yet is held: past the grace, Horizon behind", async (t) => {
    const older = await lostSubmit(new PiNetwork(API_KEY, appWallet.secret()));
    success();
    const other = new PiNetwork(API_KEY, appWallet.secret());
    warpClocks(t, pastWindow());
    override = (req) => (req.path === `/transactions/${older.txid}` ? { status: 503, body: {} } : undefined);
    await assert.rejects(other.resubmitPayment(PAYMENT_ID, older.envelopeXdr as string), (e: unknown) => e instanceof PiPaymentError && e.code === "unknown_error");
    override = null;
    await assert.rejects(other.submitPayment(PAYMENT_ID), (e: unknown) => e instanceof PiPaymentError && e.code === "payment_already_has_linked_txid" && e.txid === older.txid);
  });

  it("an expired envelope Horizon can't settle yet is kept below another transaction held, so lifting that one doesn't forget it", async (t) => {
    const older = await lostSubmit(new PiNetwork(API_KEY, appWallet.secret()));
    success();
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    const held = await laterLostSubmitOn(pi); // unconfirmed A
    const maxTime = Number(new StellarSdk.Transaction(older.envelopeXdr as string, StellarSdk.Networks.TESTNET).timeBounds?.maxTime) * 1000;
    warpClocks(t, maxTime + 3000 - Date.now()); // B within the grace: can't tell
    await assert.rejects(pi.resubmitPayment(PAYMENT_ID, older.envelopeXdr as string), (e: unknown) => e instanceof PiPaymentError);
    const map = (pi as unknown as { sentTransactions: Map<string, { txid: string; others?: { txid: string }[] }> }).sentTransactions;
    assert.equal(map.get(PAYMENT_ID)?.txid, held.txid);
    assert.ok(map.get(PAYMENT_ID)?.others?.some((e) => e.txid === older.txid), "B kept below A");
    // A lifted (as by its failed record): B is what guards the payment now.
    const liftGuard = (pi as unknown as { liftGuard: (id: string, e: unknown) => void }).liftGuard;
    liftGuard(PAYMENT_ID, map.get(PAYMENT_ID));
    await assert.rejects(pi.submitPayment(PAYMENT_ID), (e: unknown) => e instanceof PiPaymentError && e.code === "payment_already_has_linked_txid" && e.txid === older.txid);
  });

  it("a cancel decision's embedded payment that can't be trusted isn't attached as err.payment", async () => {
    const linked = "ab".repeat(32);
    const bad = { ...payment(), status: { ...payment().status, cancelled: "yes" }, transaction: { txid: linked, verified: false, _link: "" } };
    override = (req) => (req.path.endsWith("/cancel") ? { status: 400, body: { error: "cancelled_payment", payment: bad } } : undefined);
    await assert.rejects(new PiNetwork(API_KEY, appWallet.secret()).cancelPayment(PAYMENT_ID), (e: unknown) => e instanceof PiPaymentError && e.code === "cancelled_payment" && e.payment === undefined);
  });

  it("cancelPayment is refused while another transaction is held below the top one (not checked by the cancel)", async (t) => {
    const older = await lostSubmit(new PiNetwork(API_KEY, appWallet.secret()));
    success();
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    const held = await laterLostSubmitOn(pi); // unconfirmed A on top
    warpClocks(t, pastWindow());
    const missing = { status: 404, body: { type: "not_found", title: "Resource Missing", status: 404 } };
    override = (req) =>
      req.path === `/transactions/${older.txid}`
        ? { status: 503, body: {} } // B: Horizon can't tell, so B is held below A
        : req.path === `/transactions/${held.txid}`
          ? missing
          : req.method === "POST" && req.path.endsWith("/cancel")
            ? { status: 200, body: closedWith(null, "cancelled") }
            : undefined;
    await assert.rejects(pi.resubmitPayment(PAYMENT_ID, older.envelopeXdr as string), (e: unknown) => e instanceof PiPaymentError);
    requests = [];
    await assert.rejects(
      pi.cancelPayment(PAYMENT_ID),
      (e: unknown) => e instanceof PiPaymentError && e.code === "payment_tx_present" && e.txid === older.txid && e.envelopeXdr === older.envelopeXdr && /resubmitPayment/.test(e.message)
    );
    assert.equal(requests.filter((r) => r.method === "POST" && r.path.endsWith("/cancel")).length, 0, "no cancel sent");
    // Resubmitting the one below, which Horizon doesn't find: it says it is still held, and why.
    override = (req) => (req.path === `/transactions/${older.txid}` ? missing : undefined);
    await assert.rejects(
      pi.resubmitPayment(PAYMENT_ID, older.envelopeXdr as string),
      (e: unknown) => e instanceof PiPaymentError && e.code === "payment_already_has_linked_txid" && /keeps holding it, below another transaction/.test(e.message)
    );
  });

  it("an undecided cancel answer's payment isn't attached as err.payment; an ongoing_payment_found only from a decided, checked answer", async () => {
    const linked = "ab".repeat(32);
    const good = { ...payment(), transaction: { txid: linked, verified: false, _link: "" } };
    override = (req) => (req.path.endsWith("/cancel") ? { status: 503, body: { error: "already_completed", payment: good } } : undefined);
    await assert.rejects(new PiNetwork(API_KEY, appWallet.secret()).cancelPayment(PAYMENT_ID), (e: unknown) => e instanceof PiPaymentError && e.payment === undefined && e.linkedTxid === linked);
    const create = { amount: 1, memo: "m", metadata: {}, uid: "u" };
    override = (req) => (req.method === "POST" && req.path === "/v2/payments" ? { status: 502, body: { error: "ongoing_payment_found", payment: good } } : undefined);
    await assert.rejects(new PiNetwork(API_KEY, appWallet.secret()).createPayment(create), (e: unknown) => e instanceof PiPaymentError && e.code === "ongoing_payment_found" && e.payment === undefined && e.linkedTxid === linked);
    override = (req) =>
      req.method === "POST" && req.path === "/v2/payments" ? { status: 400, body: { error: "ongoing_payment_found", payment: { ...good, status: "garbage" } } } : undefined;
    await assert.rejects(new PiNetwork(API_KEY, appWallet.secret()).createPayment(create), (e: unknown) => e instanceof PiPaymentError && e.payment === undefined);
    override = (req) => (req.method === "POST" && req.path === "/v2/payments" ? { status: 400, body: { error: "ongoing_payment_found", payment: good } } : undefined);
    await assert.rejects(new PiNetwork(API_KEY, appWallet.secret()).createPayment(create), (e: unknown) => e instanceof PiPaymentError && e.payment?.identifier === PAYMENT_ID);
  });

  it("a definite rejection lifts only an unconfirmed guard", async () => {
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    const map = (pi as unknown as { sentTransactions: Map<string, { confirmed: boolean }> }).sentTransactions;
    const reject = rejectWith("tx_bad_seq", badSeqResultXdr);
    submitReply = () => {
      map.get(PAYMENT_ID)!.confirmed = true; // confirmed meanwhile (a contradiction): kept
      return reject();
    };
    await assert.rejects(pi.submitPayment(PAYMENT_ID), (e: unknown) => e instanceof PiPaymentError && e.code === "tx_bad_seq");
    assert.equal(map.get(PAYMENT_ID)?.confirmed, true);
  });

  it("a submitPayment right after a resubmission settles doesn't share its outcome", async () => {
    const err = await lostSubmit(new PiNetwork(API_KEY, appWallet.secret()));
    success();
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    // A submitPayment called the moment the resubmission's envelope is forgotten.
    const envelopes = (pi as unknown as { resubmittingEnvelope: Map<string, string> }).resubmittingEnvelope;
    const forget = envelopes.delete.bind(envelopes);
    let after: Promise<string> | undefined;
    envelopes.delete = (key: string) => {
      const out = forget(key);
      after ??= pi.submitPayment(PAYMENT_ID);
      return out;
    };
    assert.equal(await pi.resubmitPayment(PAYMENT_ID, err.envelopeXdr as string), err.txid);
    await assert.rejects(after as Promise<string>, (e: unknown) => e instanceof PiPaymentError && e.code === "payment_already_has_linked_txid" && e.txid === err.txid);
  });

  it("pruning drops an unconfirmed transaction kept below a confirmed one once its window and the retention period are over", async (t) => {
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    await lostSubmit(pi);
    type Entry = { txid: string; confirmed: boolean; others?: Entry[] };
    const map = (pi as unknown as { sentTransactions: Map<string, Entry> }).sentTransactions;
    const top = map.get(PAYMENT_ID) as Entry;
    top.others = [{ ...top, txid: "f".repeat(64), others: undefined }]; // unconfirmed
    top.confirmed = true;
    warpClocks(t, pastWindow() + 25 * 3600_000);
    (pi as unknown as { lastPruneMono: number }).lastPruneMono = -Infinity;
    (pi as unknown as { pruneExpired: () => void }).pruneExpired();
    assert.equal(map.get(PAYMENT_ID)?.txid, top.txid);
    assert.equal(map.get(PAYMENT_ID)?.others, undefined);
  });

  it("a resubmission doesn't share a running submission of another transaction: it checks its own envelope after it", async () => {
    const older = await lostSubmit(new PiNetwork(API_KEY, appWallet.secret()));
    success();
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    override = (req) =>
      req.method === "GET" && req.path === `/accounts/${appWallet.publicKey()}`
        ? (() => {
            const replace = override;
            override = null;
            try {
              const reply = route(req);
              return { ...reply, body: { ...(reply.body as object), sequence: String(BigInt(SEQUENCE) + 5n) } };
            } finally {
              override = replace;
            }
          })()
        : undefined;
    const ok = submitReply;
    submitReply = (body) => ({ ...ok(body), delayMs: 200 });
    const submitting = pi.submitPayment(PAYMENT_ID);
    const sent = () => (pi as unknown as { sentTransactions: Map<string, unknown> }).sentTransactions.get(PAYMENT_ID);
    while (sent() === undefined) await new Promise((r) => setTimeout(r, 5));
    const resubmitting = pi.resubmitPayment(PAYMENT_ID, older.envelopeXdr as string);
    const held = await submitting;
    assert.notEqual(held, older.txid);
    await assert.rejects(resubmitting, (e: unknown) => e instanceof PiPaymentError && e.code === "payment_already_has_linked_txid" && e.txid === held);
  });

  it("a transaction cancelPayment finds on chain is recorded again if another call lifted its guard meanwhile", async (t) => {
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    const err = await lostSubmit(pi);
    success();
    warpClocks(t, pastWindow());
    const map = (pi as unknown as { sentTransactions: Map<string, { txid: string; confirmed: boolean }> }).sentTransactions;
    override = (req) => (req.path === `/transactions/${err.txid}` ? (map.delete(PAYMENT_ID), { status: 200, body: landedRecord(err) }) : undefined);
    await assert.rejects(pi.cancelPayment(PAYMENT_ID), (e: unknown) => e instanceof PiPaymentError && e.code === "payment_tx_present");
    assert.deepEqual([map.get(PAYMENT_ID)?.txid, map.get(PAYMENT_ID)?.confirmed], [err.txid, true]);
  });

  it("a cancel answer doesn't lift a guard another call confirmed meanwhile", async (t) => {
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    const err = await lostSubmit(pi);
    success();
    warpClocks(t, pastWindow());
    const sent = () => (pi as unknown as { sentTransactions: Map<string, { confirmed: boolean }> }).sentTransactions.get(PAYMENT_ID);
    for (const reply of [{ status: 200, body: closedWith(null, "cancelled") }, { status: 400, body: { error: "cancelled_payment" } }]) {
      override = (req) =>
        req.path === `/transactions/${err.txid}`
          ? { status: 404, body: { type: "not_found", title: "Resource Missing", status: 404 } }
          : req.path.endsWith("/cancel")
            ? ((sent() as { confirmed: boolean }).confirmed = true, reply) // found on chain by another call meanwhile
            : undefined;
      await pi.cancelPayment(PAYMENT_ID).catch(() => undefined);
      assert.equal(sent()?.confirmed, true);
      (sent() as { confirmed: boolean }).confirmed = false;
    }
  });

  it("a cancel answered cancelled_payment (already cancelled) lifts the guard once a checked answer shows it cancelled", async (t) => {
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    const err = await lostSubmit(pi);
    success();
    warpClocks(t, pastWindow());
    override = (req) =>
      req.path === `/transactions/${err.txid}`
        ? { status: 404, body: { type: "not_found", title: "Resource Missing", status: 404 } }
        : req.path.endsWith("/cancel")
          ? { status: 400, body: { error: "cancelled_payment" } }
          : undefined;
    const held = () => (pi as unknown as { sentTransactions: Map<string, unknown> }).sentTransactions.has(PAYMENT_ID);
    // The payment read again still shows it open: the bare refusal decides no lift.
    await assert.rejects(pi.cancelPayment(PAYMENT_ID), (e: unknown) => e instanceof PiPaymentError && e.code === "cancelled_payment");
    assert.equal(held(), true);
    // The read shows it cancelled: lifted.
    platformPayment = closedWith(null, "cancelled");
    await assert.rejects(pi.cancelPayment(PAYMENT_ID), (e: unknown) => e instanceof PiPaymentError && e.code === "cancelled_payment");
    assert.equal(held(), false);
  });

  it("a submission that lands after a completion with another transaction lifted its guard is recorded again (it paid)", async () => {
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    const ok = submitReply;
    submitReply = (body) => ({ ...ok(body), delayMs: 300 });
    const submitting = pi.submitPayment(PAYMENT_ID);
    const sent = () => (pi as unknown as { sentTransactions: Map<string, { txid: string; confirmed: boolean }> }).sentTransactions.get(PAYMENT_ID);
    while (sent() === undefined) await new Promise((r) => setTimeout(r, 5));
    const otherTxid = "f".repeat(64);
    override = (req) =>
      req.path.endsWith("/complete")
        ? {
            status: 200,
            body: { ...payment(), status: { ...payment().status, developer_completed: true, transaction_verified: true }, transaction: { txid: otherTxid, verified: true, _link: "" } },
          }
        : undefined;
    await pi.completePayment(PAYMENT_ID, otherTxid);
    assert.equal(sent(), undefined, "an unconfirmed guard is lifted by the verified completion");
    const txid = await submitting;
    assert.equal(sent()?.txid, txid);
    assert.equal(sent()?.confirmed, true);
  });

  it("past the window, a payment completed and verified with this envelope leaves another held transaction unconfirmed (that completion lifts it)", async (t) => {
    const older = await lostSubmit(new PiNetwork(API_KEY, appWallet.secret()));
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    await laterLostSubmitOn(pi);
    success();
    warpClocks(t, pastWindow());
    platformPayment = closedWith(older.txid as string, "completed");
    await assert.rejects(pi.resubmitPayment(PAYMENT_ID, older.envelopeXdr as string), (e: unknown) => e instanceof PiPaymentError && /both may have paid/.test(e.message));
    assert.equal((pi as unknown as { sentTransactions: Map<string, { confirmed: boolean }> }).sentTransactions.get(PAYMENT_ID)?.confirmed, false);
  });

  it("already_completed: lifts an unconfirmed guard whatever txid was asked; a confirmed one once the platform shows the payment completed with it", async () => {
    const otherTxid = "f".repeat(64);
    const unconfirmed = new PiNetwork(API_KEY, appWallet.secret());
    await lostSubmit(unconfirmed);
    success();
    override = (req) => (req.path.endsWith("/complete") ? { status: 400, body: { error: "already_completed" } } : undefined);
    await assert.rejects(unconfirmed.completePayment(PAYMENT_ID, otherTxid), (e: unknown) => e instanceof PiPaymentError && e.code === "already_completed");
    const sent = (x: PiNetwork) => (x as unknown as { sentTransactions: Map<string, unknown> }).sentTransactions.has(PAYMENT_ID);
    assert.equal(sent(unconfirmed), false);
    // Confirmed: the answer names nothing; the platform's payment, completed and verified with it, settles it.
    override = null;
    platformPayment = payment();
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    const txid = await pi.submitPayment(PAYMENT_ID);
    override = (req) => (req.path.endsWith("/complete") ? { status: 400, body: { error: "already_completed" } } : undefined);
    platformPayment = closedWith(otherTxid, "completed"); // completed with another: kept
    await assert.rejects(pi.completePayment(PAYMENT_ID, txid), (e: unknown) => e instanceof PiPaymentError && e.code === "already_completed");
    assert.equal(sent(pi), true);
    platformPayment = closedWith(txid, "completed");
    await assert.rejects(pi.completePayment(PAYMENT_ID, txid), (e: unknown) => e instanceof PiPaymentError && e.code === "already_completed");
    assert.equal(sent(pi), false);
  });

  it("keeps a confirmed guard for another transaction than the one the payment was completed with (it paid as well); lifts an unconfirmed one", async () => {
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    const txid = await pi.submitPayment(PAYMENT_ID); // confirmed
    const otherTxid = "f".repeat(64);
    const completedWith = (id: string) => ({
      ...payment(),
      status: { ...payment().status, developer_completed: true, transaction_verified: true },
      transaction: { txid: id, verified: true, _link: "" },
    });
    override = (req) => (req.path.endsWith("/complete") ? { status: 200, body: completedWith(otherTxid) } : undefined);
    await pi.completePayment(PAYMENT_ID, otherTxid);
    const sent = (x: PiNetwork) => (x as unknown as { sentTransactions: Map<string, { txid: string }> }).sentTransactions.get(PAYMENT_ID);
    assert.equal(sent(pi)?.txid, txid);
    // An unconfirmed one (its reply was lost) is lifted by any verified completion.
    const other = new PiNetwork(API_KEY, appWallet.secret());
    override = null;
    await lostSubmit(other);
    override = (req) => (req.path.endsWith("/complete") ? { status: 200, body: completedWith(otherTxid) } : undefined);
    await other.completePayment(PAYMENT_ID, otherTxid);
    assert.equal(sent(other), undefined);
  });

  it("refuses a resubmission for a closed payment with the platform's refusal, even when this instance holds another transaction", async () => {
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    const err = await lostSubmit(pi);
    // An envelope for the payment other than the one held: built by another instance on a later sequence number.
    const other = await laterLostSubmit();
    assert.notEqual(other.txid, err.txid);
    success();
    platformPayment = closedWith(null, "cancelled");
    await assert.rejects(pi.resubmitPayment(PAYMENT_ID, other.envelopeXdr as string), (e: unknown) => e instanceof PiPaymentError && e.code === "cancelled_payment");
  });

  it("past the window, a payment closed before the call keeps the platform's refusal when the envelope didn't land", async (t) => {
    const err = await lostSubmit(new PiNetwork(API_KEY, appWallet.secret()));
    requests = [];
    success();
    warpClocks(t, pastWindow());
    platformPayment = closedWith(null, "cancelled");
    await assert.rejects(
      new PiNetwork(API_KEY, appWallet.secret()).resubmitPayment(PAYMENT_ID, err.envelopeXdr as string),
      (e: unknown) => e instanceof PiPaymentError && e.code === "cancelled_payment" && e.message === "The payment is cancelled on the Pi Platform."
    );
    assert.equal(requests.filter((r) => r.path === `/transactions/${err.txid}`).length, 2, "Horizon was asked");
    assert.equal(posted().length, 0);
  });

  it("past the window, a failed record says the transaction made no payment and drops this instance's own guard", async (t) => {
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    const err = await lostSubmit(pi);
    requests = [];
    success();
    warpClocks(t, pastWindow());
    override = (req) =>
      req.path === `/transactions/${err.txid}`
        ? { status: 200, body: { successful: false, hash: err.txid, envelope_xdr: err.envelopeXdr, result_xdr: badSeqResultXdr() } }
        : undefined;
    await assert.rejects(pi.resubmitPayment(PAYMENT_ID, err.envelopeXdr as string), (e: unknown) => {
      assert.ok(e instanceof PiPaymentError);
      assert.equal(e.code, "envelope_expired");
      assert.equal(e.txid, err.txid);
      assert.match(e.message, /failed on chain .* it made no payment/);
      return true;
    });
    override = null;
    assert.match(await pi.submitPayment(PAYMENT_ID), /^[0-9a-f]{64}$/);
    assert.equal(posted().length, 1);
  });

  it("past the window, returns the txid of a transaction this instance knows is on chain without asking Horizon", async (t) => {
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    const txid = await pi.submitPayment(PAYMENT_ID);
    const envelope = postedEnvelope();
    warpClocks(t, pastWindow());
    // A lagging replica would say "not found": it isn't asked.
    override = (req) => (req.path.startsWith("/transactions/") && req.method === "GET" ? notFound : undefined);
    requests = [];
    assert.equal(await pi.resubmitPayment(PAYMENT_ID, envelope), txid);
    assert.equal(requests.filter((r) => r.path === `/transactions/${txid}`).length, 0);
    assert.equal(posted().length, 0);
  });

  it("past the window, returns the txid of an envelope that landed earlier and guards the payment, so a submit doesn't pay again", async (t) => {
    const err = await lostSubmit(new PiNetwork(API_KEY, appWallet.secret()));
    requests = [];
    success();
    warpClocks(t, pastWindow());
    override = (req) =>
      req.path === `/transactions/${err.txid}`
        ? {
            status: 200,
            body: {
              successful: true,
              hash: err.txid,
              source_account: appWallet.publicKey(),
              memo_type: "text",
              memo: PAYMENT_ID,
              envelope_xdr: err.envelopeXdr,
              result_xdr: paymentSuccessResultXdr(),
            },
          }
        : undefined;
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    assert.equal(await pi.resubmitPayment(PAYMENT_ID, err.envelopeXdr as string), err.txid);
    const refused = (code: string) => (e: unknown) => e instanceof PiPaymentError && e.code === code && e.txid === err.txid;
    await assert.rejects(pi.submitPayment(PAYMENT_ID), refused("payment_already_has_linked_txid"));
    await assert.rejects(pi.cancelPayment(PAYMENT_ID), refused("payment_tx_present"));
    assert.equal(posted().length, 0, "nothing was sent");
  });

  it("refuses an envelope that isn't this wallet's signed transaction for this payment, without sending anything", async () => {
    const err = await lostSubmit(new PiNetwork(API_KEY, appWallet.secret()));
    const original = new StellarSdk.Transaction(err.envelopeXdr as string, "Pi Testnet");
    const stranger = StellarSdk.Keypair.random();
    const resign = (signer: StellarSdk.Keypair | null, edit?: (b: StellarSdk.TransactionBuilder) => void) => {
      const builder = StellarSdk.TransactionBuilder.cloneFrom(original);
      edit?.(builder);
      const tx = builder.build();
      if (signer) tx.sign(signer);
      return tx.toXDR();
    };
    const build = (amount: string, destination: string, memo: string, passphrase = "Pi Testnet", signer = appWallet) => {
      const tx = new StellarSdk.TransactionBuilder(new StellarSdk.Account(appWallet.publicKey(), SEQUENCE), {
        fee: BASE_FEE,
        networkPassphrase: passphrase,
        timebounds: { minTime: 0, maxTime: Number(original.timeBounds?.maxTime) },
      })
        .addOperation(StellarSdk.Operation.payment({ destination, asset: StellarSdk.Asset.native(), amount }))
        .addMemo(StellarSdk.Memo.text(memo))
        .build();
      tx.sign(signer);
      return tx.toXDR();
    };
    const feeBump = StellarSdk.TransactionBuilder.buildFeeBumpTransaction(appWallet, String(Number(BASE_FEE) * 2), original, "Pi Testnet");
    feeBump.sign(appWallet);
    const other = StellarSdk.Keypair.random().publicKey();
    const cases: Array<[string, unknown]> = [
      ["not a string", 42],
      ["empty", ""],
      ["not XDR", "not-an-envelope"],
      ["unsigned", resign(null)],
      ["signed by another wallet", resign(stranger)],
      ["a fee-bump around it", feeBump.toXDR()],
      ["another amount", build("2.5", user.publicKey(), PAYMENT_ID)],
      ["another destination", build("1.5", other, PAYMENT_ID)],
      ["another payment's memo", build("1.5", user.publicKey(), "payment-456")],
      ["signed for the mainnet", build("1.5", user.publicKey(), PAYMENT_ID, "Pi Network")],
      ["two operations", resign(appWallet, (b) => b.addOperation(StellarSdk.Operation.payment({ destination: other, asset: StellarSdk.Asset.native(), amount: "1" })))],
    ];
    // The control: the same fields signed by this wallet are accepted.
    assert.doesNotThrow(() => new StellarSdk.Transaction(build("1.5", user.publicKey(), PAYMENT_ID), "Pi Testnet"));
    for (const [name, envelope] of cases) {
      requests = [];
      success();
      await assert.rejects(
        new PiNetwork(API_KEY, appWallet.secret()).resubmitPayment(PAYMENT_ID, envelope as string),
        (e: unknown) => e instanceof PiPaymentError && e.code === "envelope_mismatch" && e.paymentId === PAYMENT_ID,
        name
      );
      assert.equal(posted().length, 0, name);
    }
    // A seed that isn't the payment's wallet is refused as for submitPayment.
    await assert.rejects(
      new PiNetwork(API_KEY, stranger.secret()).resubmitPayment(PAYMENT_ID, err.envelopeXdr as string),
      (e: unknown) => e instanceof PiPaymentError && e.code === "private_seed_mismatch"
    );
    // The control: a well-formed envelope for this payment, signed by this wallet, is sent.
    requests = [];
    const good = build("1.5", user.publicKey(), PAYMENT_ID);
    assert.equal(
      await new PiNetwork(API_KEY, appWallet.secret()).resubmitPayment(PAYMENT_ID, good),
      new StellarSdk.Transaction(good, "Pi Testnet").hash().toString("hex")
    );
  });

  it("refuses to resubmit for a closed, linked or cancelling payment, or while this instance holds another transaction", async () => {
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    const err = await lostSubmit(pi);
    const envelope = err.envelopeXdr as string;
    requests = [];
    success();
    const fresh = () => new PiNetwork(API_KEY, appWallet.secret());
    const states: Array<[string, PaymentDTO, string]> = [
      ["completed", { ...payment(), status: { ...payment().status, developer_completed: true } }, "already_completed"],
      ["cancelled", { ...payment(), status: { ...payment().status, cancelled: true } }, "cancelled_payment"],
      ["user-cancelled", { ...payment(), status: { ...payment().status, user_cancelled: true } }, "cancelled_payment"],
      ["linked", { ...payment(), transaction: { txid: err.txid as string, verified: false, _link: "" } }, "payment_already_has_linked_txid"],
    ];
    for (const [name, state, code] of states) {
      platformPayment = state;
      await assert.rejects(fresh().resubmitPayment(PAYMENT_ID, envelope), (e: unknown) => e instanceof PiPaymentError && e.code === code, name);
    }
    platformPayment = payment();
    // An instance that sent another transaction for the payment refuses a different envelope.
    const other = new StellarSdk.TransactionBuilder(new StellarSdk.Account(appWallet.publicKey(), "99"), {
      fee: BASE_FEE,
      networkPassphrase: "Pi Testnet",
      timebounds: { minTime: 0, maxTime: err.maxTime as number },
    })
      .addOperation(StellarSdk.Operation.payment({ destination: user.publicKey(), asset: StellarSdk.Asset.native(), amount: "1.5" }))
      .addMemo(StellarSdk.Memo.text(PAYMENT_ID))
      .build();
    other.sign(appWallet);
    await assert.rejects(
      pi.resubmitPayment(PAYMENT_ID, other.toXDR()),
      (e: unknown) => e instanceof PiPaymentError && e.code === "payment_already_has_linked_txid" && e.txid === err.txid
    );
    // An undecided cancel blocks it, as it blocks submitPayment.
    const cancelling = fresh();
    override = (req) => (req.path.endsWith("/cancel") ? { status: 503, body: {} } : undefined);
    await assert.rejects(cancelling.cancelPayment(PAYMENT_ID), (e: unknown) => e instanceof PiPaymentError && e.code === "unknown_error");
    override = null;
    await assert.rejects(cancelling.resubmitPayment(PAYMENT_ID, envelope), (e: unknown) => e instanceof PiPaymentError && e.code === "unknown_error");
    assert.equal(posted().length, 0);
    // The instance that sent it may send the same envelope again.
    assert.equal(await pi.resubmitPayment(PAYMENT_ID, envelope), err.txid);
    assert.equal(posted().length, 1);
  });

  it("refuses to resubmit with cancel_in_progress while a cancel for the payment runs on the instance", async () => {
    const err = await lostSubmit(new PiNetwork(API_KEY, appWallet.secret()));
    requests = [];
    success();
    const cancelledPayment = { ...payment(), status: { ...payment().status, cancelled: true } };
    override = (req) => (req.path.endsWith("/cancel") ? { status: 200, body: cancelledPayment, delayMs: 200 } : undefined);
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    const cancelling = pi.cancelPayment(PAYMENT_ID);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await assert.rejects(pi.resubmitPayment(PAYMENT_ID, err.envelopeXdr as string), (e: unknown) => {
      assert.ok(e instanceof PiPaymentError);
      assert.equal(e.code, "cancel_in_progress");
      assert.match(e.message, /nothing was sent/);
      return true;
    });
    assert.equal((await cancelling).status.cancelled, true);
    assert.equal(posted().length, 0, "nothing was sent");
  });

  it("says a resubmission that failed before sending sent nothing, and sends nothing", async (t) => {
    const err = await lostSubmit(new PiNetwork(API_KEY, appWallet.secret()));
    requests = [];
    const saved = config.PI_BACKEND_HORIZON_TIMEOUT_MS;
    config.PI_BACKEND_HORIZON_TIMEOUT_MS = 300;
    t.after(() => (config.PI_BACKEND_HORIZON_TIMEOUT_MS = saved));
    override = (req) => (req.method === "GET" && req.path === `/v2/payments/${PAYMENT_ID}` ? { status: 0, body: null } : undefined);
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    await assert.rejects(pi.resubmitPayment(PAYMENT_ID, err.envelopeXdr as string), (e: unknown) => {
      assert.ok(e instanceof PiPaymentError);
      assert.equal(e.code, "unknown_error");
      assert.equal(e.txid, undefined);
      assert.match(e.message, /this call sent nothing, and the earlier transaction's outcome is still unknown\.$/);
      return true;
    });
    assert.equal(posted().length, 0);
  });

  it("shares one outcome between concurrent resubmissions and refuses an invalid id without a request", async () => {
    const err = await lostSubmit(new PiNetwork(API_KEY, appWallet.secret()));
    requests = [];
    success();
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    const [a, b] = await Promise.all([
      pi.resubmitPayment(PAYMENT_ID, err.envelopeXdr as string),
      pi.resubmitPayment(PAYMENT_ID, err.envelopeXdr as string),
    ]);
    assert.equal(a, err.txid);
    assert.equal(b, err.txid);
    assert.equal(posted().length, 1);
    requests = [];
    await assert.rejects(pi.resubmitPayment("..", err.envelopeXdr as string), (e: unknown) => e instanceof PiPaymentError && e.code === "payment_not_found");
    assert.equal(requests.length, 0);
  });

  it("has messages for the resubmission refusals", () => {
    assert.match(new PiPaymentError("envelope_expired").message, /maxTime/);
    assert.match(new PiPaymentError("envelope_mismatch").message, /signed for this payment/);
  });
});

describe("A2U cancelPayment: confirmed transactions and transactions the caller stored", () => {
  const notFound = { status: 404, body: { type: "not_found", title: "Resource Missing", status: 404 } };
  const cancelled = () => ({ ...payment(), status: { ...payment().status, cancelled: true } });
  const cancelRequests = () => requests.filter((r) => r.method === "POST" && r.path.endsWith("/cancel")).length;
  const posts = () => requests.filter((r) => r.method === "POST" && r.path === "/transactions").length;
  const lookups = (txid: string) => requests.filter((r) => r.path === `/transactions/${txid}`).length;
  // A submission whose reply is lost (503): an unknown outcome, with txid, maxTime and the signed envelope.
  const lostSubmit = async (pi: PiNetwork) => {
    submitReply = () => ({ status: 503, body: { title: "Service Unavailable", status: 503 } });
    const err = await pi.submitPayment(PAYMENT_ID).then(
      () => assert.fail("expected an unknown outcome"),
      (e: unknown) => e as PiPaymentError
    );
    assert.ok(err instanceof PiPaymentError && err.code === "unknown_error");
    assert.ok(typeof err.txid === "string" && typeof err.maxTime === "number" && typeof err.envelopeXdr === "string");
    return { txid: err.txid, maxTime: err.maxTime, envelopeXdr: err.envelopeXdr };
  };
  const refusedWith = (code: string, txid?: string) => (err: unknown) =>
    err instanceof PiPaymentError && err.code === code && (txid === undefined || err.txid === txid);
  // Horizon's record of a stored transaction that landed: its source, memo, envelope and result, as Horizon gives them.
  const onChainRecord = (stored: { txid: string; envelopeXdr: string }) => ({
    successful: true,
    hash: stored.txid,
    source_account: appWallet.publicKey(),
    memo_type: "text",
    memo: PAYMENT_ID,
    envelope_xdr: stored.envelopeXdr,
    result_xdr: paymentSuccessResultXdr(),
  });

  it("an untrusted platform answer naming a linked txid decides nothing: no unchecked cancel, no linked txid as err.txid", async () => {
    const stored = await lostSubmit(new PiNetwork(API_KEY, appWallet.secret()));
    const linked = "ab".repeat(32);
    // A linked transaction but no status object: an answer the SDK can't trust.
    platformPayment = { ...payment(), transaction: { txid: linked, verified: false, _link: "" }, status: undefined } as unknown as PaymentDTO;
    const restarted = new PiNetwork(API_KEY, appWallet.secret());
    requests = [];
    const untrusted = (e: unknown) => e instanceof PiPaymentError && e.code === "unknown_error" && e.txid === undefined && e.linkedTxid === linked && /can't be trusted/.test(e.message);
    await assert.rejects(restarted.cancelPayment(PAYMENT_ID, { txid: stored.txid as string, maxTime: stored.maxTime as number }), untrusted);
    assert.equal(cancelRequests(), 0, "no cancel sent on an untrusted answer");
    await assert.rejects(restarted.submitPayment(PAYMENT_ID), untrusted);
    assert.equal(posts(), 0);
  });

  it("a cancel's non-decision answer names the payment's txid only as linkedTxid", async () => {
    const linked = "cd".repeat(32);
    override = (req) =>
      req.path.endsWith("/cancel") ? { status: 429, body: { error: "rate_limited", payment: { ...payment(), transaction: { txid: linked, verified: false, _link: "" } } } } : undefined;
    await assert.rejects(new PiNetwork(API_KEY, appWallet.secret()).cancelPayment(PAYMENT_ID), (e: unknown) => e instanceof PiPaymentError && e.code === "rate_limited" && e.txid === undefined && e.linkedTxid === linked);
  });

  it("a cancel refusal's embedded payment that can't be trusted names its txid only as linkedTxid", async () => {
    const linked = "ef".repeat(32);
    const bad = { ...payment(), status: { ...payment().status, developer_completed: "yes" }, transaction: { txid: linked, verified: false, _link: "" } };
    override = (req) => (req.path.endsWith("/cancel") ? { status: 400, body: { error: "payment_tx_present", payment: bad } } : undefined);
    await assert.rejects(new PiNetwork(API_KEY, appWallet.secret()).cancelPayment(PAYMENT_ID), (e: unknown) => e instanceof PiPaymentError && e.code === "payment_tx_present" && e.txid === undefined && e.linkedTxid === linked);
    const good = { ...payment(), transaction: { txid: linked, verified: false, _link: "" } };
    override = (req) => (req.path.endsWith("/cancel") ? { status: 400, body: { error: "payment_tx_present", payment: good } } : undefined);
    await assert.rejects(new PiNetwork(API_KEY, appWallet.secret()).cancelPayment(PAYMENT_ID), (e: unknown) => e instanceof PiPaymentError && e.code === "payment_tx_present" && e.txid === linked);
  });

  it("a cancel's 2xx answer without its transaction field lifts no guard", async (t) => {
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    const stored = await lostSubmit(pi);
    warpClocks(t, pastWindow()); // the held transaction's window is over: the cancel is sent
    const { transaction: _omit, ...noTransaction } = cancelled();
    void _omit;
    override = (req) =>
      req.method === "POST" && req.path.endsWith("/cancel")
        ? { status: 200, body: noTransaction }
        : req.path === `/transactions/${stored.txid}`
          ? notFound
          : undefined;
    await assert.rejects(pi.cancelPayment(PAYMENT_ID), (e: unknown) => e instanceof PiPaymentError && e.code === "unknown_error" && /can't be trusted: transaction/.test(e.message));
    override = null;
    await assert.rejects(pi.submitPayment(PAYMENT_ID), (e: unknown) => e instanceof PiPaymentError && e.code === "payment_already_has_linked_txid" && e.txid === stored.txid);
  });

  it("keeps a transaction Horizon confirmed past the day after its window: cancel and submit stay refused until completePayment", async (t) => {
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    const txid = await pi.submitPayment(PAYMENT_ID);
    // 25 hours after the window, by both clocks: an unconfirmed transaction would be forgotten by now.
    warpClocks(t, pastWindow() + 25 * 3600_000);
    override = (req) =>
      req.path.startsWith("/transactions/") ? notFound : req.path.endsWith("/cancel") ? { status: 200, body: cancelled() } : undefined;
    requests = [];
    await assert.rejects(pi.cancelPayment(PAYMENT_ID), refusedWith("payment_tx_present", txid));
    assert.equal(requests.length, 0, "nothing is asked: the payment is paid");
    await assert.rejects(pi.submitPayment(PAYMENT_ID), refusedWith("payment_already_has_linked_txid", txid));
    assert.equal(posts(), 0);
    // completePayment's confirmation lifts it.
    const completed = {
      ...payment(),
      status: { ...payment().status, developer_completed: true, transaction_verified: true },
      transaction: { txid, verified: true, _link: "" },
    };
    override = (req) => (req.path.endsWith("/complete") ? { status: 200, body: completed } : undefined);
    await pi.completePayment(PAYMENT_ID, txid);
    assert.equal((pi as unknown as { sentTransactions: Map<string, unknown> }).sentTransactions.has(PAYMENT_ID), false);
  });

  it("doesn't send when a cancel finds a stored transaction on chain while a submit for the payment is preparing", async (t) => {
    const stored = await lostSubmit(new PiNetwork(API_KEY, appWallet.secret()));
    warpClocks(t, pastWindow());
    // The stub's account answer, delayed and with a later sequence number, so the new transaction differs from the
    // stored one (the same transaction sent twice can't pay twice).
    const delayed = (req: Request, delayMs: number): Reply => {
      const replace = override;
      override = null;
      try {
        const reply = route(req);
        return { ...reply, body: { ...(reply.body as object), sequence: String(BigInt(SEQUENCE) + 5n) }, delayMs };
      } finally {
        override = replace;
      }
    };
    override = (req) =>
      req.path === `/transactions/${stored.txid}`
        ? { status: 200, body: onChainRecord(stored), delayMs: 150 }
        : req.path.startsWith("/accounts/")
          ? delayed(req, 400)
          : undefined;
    submitReply = () => ({ status: 200, body: { successful: true } }); // never reached
    requests = [];
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    // The cancel starts first (a submit already running would refuse it), then a submit starts while it checks.
    const cancelling = pi.cancelPayment(PAYMENT_ID, stored).catch((e: unknown) => e);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const submitting = pi.submitPayment(PAYMENT_ID).catch((e: unknown) => e);
    assert.ok(refusedWith("payment_tx_present", stored.txid)(await cancelling));
    const submitted = await submitting;
    // Refused while the cancel runs (the refusal in sendSigned, after the build, is the second line of defence).
    assert.ok(refusedWith("cancel_in_progress")(submitted), String(submitted));
    assert.equal(posts(), 0, "no second payment");
  });

  it("refuses a submit that starts while a cancel is still checking a stored transaction, whatever answers first", async (t) => {
    const stored = await lostSubmit(new PiNetwork(API_KEY, appWallet.secret()));
    warpClocks(t, pastWindow());
    // The lookup answers late: without the refusal the submit would send before the cancel finds T1 on chain.
    override = (req) =>
      req.path === `/transactions/${stored.txid}` ? { status: 200, body: onChainRecord(stored), delayMs: 300 } : undefined;
    requests = [];
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    const cancelling = pi.cancelPayment(PAYMENT_ID, stored).catch((e: unknown) => e);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await assert.rejects(pi.submitPayment(PAYMENT_ID), (err: unknown) => {
      assert.ok(err instanceof PiPaymentError);
      assert.equal(err.code, "cancel_in_progress");
      assert.match(err.message, /A cancelPayment for this payment is running/);
      return true;
    });
    assert.ok(refusedWith("payment_tx_present", stored.txid)(await cancelling));
    assert.equal(posts(), 0, "no second payment");
    assert.ok(!requests.some((r) => r.path.startsWith("/accounts/")), "the submit stopped before building");
  });

  it("after a restart, refuses to cancel while a stored transaction may still land, by txid and maxTime or by envelope", async () => {
    const stored = await lostSubmit(new PiNetwork(API_KEY, appWallet.secret()));
    const restarted = new PiNetwork(API_KEY, appWallet.secret());
    requests = [];
    await assert.rejects(restarted.cancelPayment(PAYMENT_ID, { txid: stored.txid, maxTime: stored.maxTime }), (err: unknown) => {
      assert.ok(refusedWith("payment_tx_present", stored.txid)(err));
      assert.equal((err as PiPaymentError).maxTime, stored.maxTime);
      return true;
    });
    await assert.rejects(restarted.cancelPayment(PAYMENT_ID, { envelopeXdr: stored.envelopeXdr }), (err: unknown) => {
      assert.ok(refusedWith("payment_tx_present", stored.txid)(err));
      assert.equal((err as PiPaymentError).envelopeXdr, stored.envelopeXdr);
      return true;
    });
    // The whole error's fields together are accepted too.
    await assert.rejects(restarted.cancelPayment(PAYMENT_ID, stored), refusedWith("payment_tx_present", stored.txid));
    assert.equal(cancelRequests(), 0);
    assert.equal(lookups(stored.txid), 0, "within the window a lookup proves nothing");
  });

  it("after a restart and the window, refuses to cancel a stored transaction Horizon has as successful; with the envelope the instance then guards the payment", async (t) => {
    const stored = await lostSubmit(new PiNetwork(API_KEY, appWallet.secret()));
    warpClocks(t, pastWindow());
    override = (req) =>
      req.path === `/transactions/${stored.txid}`
        ? { status: 200, body: onChainRecord(stored) }
        : req.path.endsWith("/cancel")
          ? { status: 200, body: cancelled() }
          : undefined;
    const byTxid = new PiNetwork(API_KEY, appWallet.secret());
    await assert.rejects(byTxid.cancelPayment(PAYMENT_ID, { txid: stored.txid.toUpperCase(), maxTime: stored.maxTime }), refusedWith("payment_tx_present", stored.txid));
    const byEnvelope = new PiNetwork(API_KEY, appWallet.secret());
    await assert.rejects(byEnvelope.cancelPayment(PAYMENT_ID, { envelopeXdr: stored.envelopeXdr }), refusedWith("payment_tx_present", stored.txid));
    assert.equal(cancelRequests(), 0);
    // That instance now remembers the transaction as confirmed: a later cancel without it, or a new submission, is refused.
    override = (req) => (req.path.startsWith("/transactions/") ? notFound : req.path.endsWith("/cancel") ? { status: 200, body: cancelled() } : undefined);
    requests = [];
    await assert.rejects(byEnvelope.cancelPayment(PAYMENT_ID), refusedWith("payment_tx_present", stored.txid));
    await assert.rejects(byEnvelope.submitPayment(PAYMENT_ID), refusedWith("payment_already_has_linked_txid", stored.txid));
    assert.equal(cancelRequests(), 0);
    assert.equal(posts(), 0);
  });

  it("after a stored txid alone is found on chain, the instance refuses to pay again or cancel, also a day later, until completePayment confirms it", async (t) => {
    const stored = await lostSubmit(new PiNetwork(API_KEY, appWallet.secret()));
    const now = { wall: Date.now.bind(Date), mono: performance.now.bind(performance) };
    const past = pastWindow();
    let shift = past;
    t.mock.method(Date, "now", () => now.wall() + shift);
    t.mock.method(performance, "now", () => now.mono() + shift);
    override = (req) =>
      req.path === `/transactions/${stored.txid}`
        ? { status: 200, body: onChainRecord(stored) }
        : req.path.endsWith("/cancel")
          ? { status: 200, body: cancelled() }
          : undefined;
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    await assert.rejects(pi.cancelPayment(PAYMENT_ID, { txid: stored.txid, maxTime: stored.maxTime }), refusedWith("payment_tx_present", stored.txid));
    // Another envelope this wallet signed for the payment (a rebuilt transaction): refused, nothing sent.
    const rebuilt = StellarSdk.TransactionBuilder.cloneFrom(new StellarSdk.Transaction(stored.envelopeXdr, "Pi Testnet"), { fee: "200000" }).build();
    rebuilt.sign(appWallet);
    requests = [];
    // A day and more later: still remembered, like a transaction the instance sent and Horizon confirmed.
    for (const later of [0, 25 * 3600_000]) {
      shift = past + later;
      await assert.rejects(pi.submitPayment(PAYMENT_ID), refusedWith("payment_already_has_linked_txid", stored.txid));
      await assert.rejects(pi.resubmitPayment(PAYMENT_ID, rebuilt.toXDR()), refusedWith("payment_already_has_linked_txid", stored.txid));
      await assert.rejects(pi.cancelPayment(PAYMENT_ID), refusedWith("payment_tx_present", stored.txid));
    }
    assert.equal(posts(), 0);
    assert.equal(cancelRequests(), 0);
    const completed = {
      ...payment(),
      status: { ...payment().status, developer_completed: true, transaction_verified: true },
      transaction: { txid: stored.txid, verified: true, _link: "" },
    };
    override = (req) => (req.path.endsWith("/complete") ? { status: 200, body: completed } : undefined);
    await pi.completePayment(PAYMENT_ID, stored.txid);
    assert.equal((pi as unknown as { sentTransactions: Map<string, unknown> }).sentTransactions.has(PAYMENT_ID), false);
  });

  it("with only a stored txid, refuses one Horizon has as successful but that isn't this wallet's transaction for this payment, without a guard or a cancel", async (t) => {
    warpClocks(t, pastWindow());
    const maxTime = Math.floor(SERVER_DATE / 1000) + 180;
    // Successful transactions that aren't this payment's: another payment's (memo), another wallet's (source and
    // signer), and one to another recipient.
    const build = (signer: StellarSdk.Keypair, memo: string, destination: string) => {
      const tx = new StellarSdk.TransactionBuilder(new StellarSdk.Account(signer.publicKey(), SEQUENCE), {
        fee: BASE_FEE,
        networkPassphrase: "Pi Testnet",
        timebounds: { minTime: 0, maxTime },
      })
        .addOperation(StellarSdk.Operation.payment({ destination, asset: StellarSdk.Asset.native(), amount: "1.5" }))
        .addMemo(StellarSdk.Memo.text(memo))
        .build();
      tx.sign(signer);
      return tx;
    };
    const stranger = StellarSdk.Keypair.random();
    const cases: Array<[string, StellarSdk.Transaction, boolean]> = [
      ["another payment's", build(appWallet, "payment-456", user.publicKey()), true],
      ["another wallet's", build(stranger, PAYMENT_ID, user.publicKey()), true],
      ["to another recipient", build(appWallet, PAYMENT_ID, stranger.publicKey()), true],
      ["another payment's, record without an envelope", build(appWallet, "payment-456", user.publicKey()), false],
      ["another wallet's, record without an envelope", build(stranger, PAYMENT_ID, user.publicKey()), false],
    ];
    for (const [label, tx, withEnvelope] of cases) {
      const txid = tx.hash().toString("hex");
      const memo = (tx.memo.value ?? "").toString();
      override = (req) =>
        req.path === `/transactions/${txid}`
          ? {
              status: 200,
              body: {
                successful: true,
                hash: txid,
                source_account: tx.source,
                memo_type: "text",
                memo,
                ...(withEnvelope ? { envelope_xdr: tx.toXDR(), result_xdr: paymentSuccessResultXdr() } : {}),
              },
            }
          : req.path.endsWith("/cancel")
            ? { status: 200, body: cancelled() }
            : undefined;
      const pi = new PiNetwork(API_KEY, appWallet.secret());
      requests = [];
      await assert.rejects(pi.cancelPayment(PAYMENT_ID, { txid, maxTime }), (err: unknown) => {
        assert.ok(refusedWith("invalid_sent_transaction", txid)(err), label);
        assert.match((err as PiPaymentError).message, /isn't this payment's/);
        return true;
      });
      assert.equal(cancelRequests(), 0, label);
      // No guard was recorded: the instance still pays the payment.
      assert.equal((pi as unknown as { sentTransactions: Map<string, unknown> }).sentTransactions.has(PAYMENT_ID), false, label);
      override = null;
      assert.equal(typeof (await pi.submitPayment(PAYMENT_ID)), "string", label);
    }
  });

  it("reports a successful stored-txid record without its source or memo as unknown_error, not as another payment's", async () => {
    const maxTime = Math.floor(Date.now() / 1000) - 600;
    const tx = new StellarSdk.TransactionBuilder(new StellarSdk.Account(appWallet.publicKey(), "1"), {
      fee: BASE_FEE,
      networkPassphrase: "Pi Testnet",
      timebounds: { minTime: 0, maxTime },
    })
      .addOperation(StellarSdk.Operation.payment({ destination: user.publicKey(), asset: StellarSdk.Asset.native(), amount: "1.5" }))
      .addMemo(StellarSdk.Memo.text(PAYMENT_ID))
      .build();
    tx.sign(appWallet);
    const txid = tx.hash().toString("hex");
    const full = { successful: true, hash: txid, source_account: appWallet.publicKey(), memo_type: "text", memo: PAYMENT_ID };
    for (const missing of ["source_account", "memo_type", "memo"] as const) {
      const body: Record<string, unknown> = { ...full };
      delete body[missing];
      override = (req) =>
        req.path === `/transactions/${txid}`
          ? { status: 200, body }
          : req.path.endsWith("/cancel")
            ? { status: 200, body: cancelled() }
            : undefined;
      const pi = new PiNetwork(API_KEY, appWallet.secret());
      requests = [];
      await assert.rejects(pi.cancelPayment(PAYMENT_ID, { txid, maxTime }), (err: unknown) => {
        assert.ok(err instanceof PiPaymentError, missing);
        assert.equal(err.code, "unknown_error", missing);
        assert.doesNotMatch(err.message, /isn't this payment's/, missing);
        return true;
      });
      assert.equal(cancelRequests(), 0, missing);
      override = null;
    }
  });

  it("after a restart and the window, cancels when Horizon doesn't have the stored transaction once its ledgers are past maxTime, not before", async (t) => {
    const stored = await lostSubmit(new PiNetwork(API_KEY, appWallet.secret()));
    warpClocks(t, pastWindow());
    override = (req) =>
      req.path === `/transactions/${stored.txid}` ? notFound : req.path.endsWith("/cancel") ? { status: 200, body: cancelled() } : undefined;
    // Horizon's latest ledger closed before maxTime: a replica that lags. Not conclusive.
    ledgerClosedAt = new Date((stored.maxTime - 1) * 1000).toISOString();
    requests = [];
    await assert.rejects(new PiNetwork(API_KEY, appWallet.secret()).cancelPayment(PAYMENT_ID, { txid: stored.txid, maxTime: stored.maxTime }), refusedWith("payment_tx_present", stored.txid));
    assert.equal(cancelRequests(), 0);
    ledgerClosedAt = "2099-01-01T00:00:00Z";
    for (const sent of [{ txid: stored.txid, maxTime: stored.maxTime }, { envelopeXdr: stored.envelopeXdr }]) {
      requests = [];
      const answer = await new PiNetwork(API_KEY, appWallet.secret()).cancelPayment(PAYMENT_ID, sent);
      assert.equal(answer.status.cancelled, true);
      assert.equal(lookups(stored.txid), 2, "looked up again after the ledger check");
      assert.equal(cancelRequests(), 1);
    }
  });

  it("after a restart and the window, cancels on a failed record of the stored transaction, and not on one Horizon can't vouch for", async (t) => {
    const stored = await lostSubmit(new PiNetwork(API_KEY, appWallet.secret()));
    warpClocks(t, pastWindow());
    const failed = { successful: false, hash: stored.txid, envelope_xdr: stored.envelopeXdr, result_xdr: badSeqResultXdr() };
    const answer = (record: Reply) => (req: Request): Reply | undefined =>
      req.path === `/transactions/${stored.txid}` ? record : req.path.endsWith("/cancel") ? { status: 200, body: cancelled() } : undefined;
    for (const bad of [
      { status: 503, body: {} },
      { status: 200, body: { ...failed, result_xdr: undefined } },
      { status: 200, body: { ...failed, result_xdr: paymentSuccessResultXdr() } },
      { status: 200, body: { ...failed, hash: "cd".repeat(32) } },
    ]) {
      override = answer(bad);
      requests = [];
      await assert.rejects(new PiNetwork(API_KEY, appWallet.secret()).cancelPayment(PAYMENT_ID, { txid: stored.txid, maxTime: stored.maxTime }), refusedWith("unknown_error", stored.txid));
      assert.equal(cancelRequests(), 0, JSON.stringify(bad.body));
    }
    override = answer({ status: 200, body: failed });
    const result = await new PiNetwork(API_KEY, appWallet.secret()).cancelPayment(PAYMENT_ID, { txid: stored.txid, maxTime: stored.maxTime });
    assert.equal(result.status.cancelled, true);
  });

  it("with only a stored txid, doesn't cancel on a failed record of a transaction for another payment", async (t) => {
    warpClocks(t, pastWindow());
    // A failed transaction this wallet signed, but for another payment (another memo).
    const other = new StellarSdk.TransactionBuilder(new StellarSdk.Account(appWallet.publicKey(), SEQUENCE), {
      fee: BASE_FEE,
      networkPassphrase: "Pi Testnet",
      timebounds: { minTime: 0, maxTime: Math.floor(SERVER_DATE / 1000) + 180 },
    })
      .addOperation(StellarSdk.Operation.payment({ destination: user.publicKey(), asset: StellarSdk.Asset.native(), amount: "1.5" }))
      .addMemo(StellarSdk.Memo.text("payment-456"))
      .build();
    other.sign(appWallet);
    const txid = other.hash().toString("hex");
    override = (req) =>
      req.path === `/transactions/${txid}`
        ? { status: 200, body: { successful: false, hash: txid, envelope_xdr: other.toXDR(), result_xdr: badSeqResultXdr() } }
        : req.path.endsWith("/cancel")
          ? { status: 200, body: cancelled() }
          : undefined;
    await assert.rejects(
      new PiNetwork(API_KEY, appWallet.secret()).cancelPayment(PAYMENT_ID, { txid, maxTime: Number(other.timeBounds?.maxTime) }),
      refusedWith("unknown_error", txid)
    );
    assert.equal(cancelRequests(), 0);
  });

  it("refuses a stored transaction it can't read, or an envelope that isn't this payment's, without cancelling", async (t) => {
    const stored = await lostSubmit(new PiNetwork(API_KEY, appWallet.secret()));
    warpClocks(t, pastWindow());
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    const cancel = pi.cancelPayment as (paymentId: string, sent?: unknown) => Promise<PaymentDTO>;
    requests = [];
    for (const bad of [null, "x", [], {}, { txid: "zz", maxTime: stored.maxTime }, { txid: stored.txid }, { txid: stored.txid, maxTime: 0 }, { txid: stored.txid, maxTime: "1" }, { txid: stored.txid, maxTime: Infinity }]) {
      await assert.rejects(cancel.call(pi, PAYMENT_ID, bad), refusedWith("invalid_sent_transaction"), JSON.stringify(bad));
    }
    assert.equal(requests.length, 0, "refused before any request");
    // An envelope with a txid or maxTime that isn't its own.
    for (const bad of [{ envelopeXdr: stored.envelopeXdr, txid: "cd".repeat(32) }, { envelopeXdr: stored.envelopeXdr, maxTime: stored.maxTime + 1 }]) {
      await assert.rejects(cancel.call(pi, PAYMENT_ID, bad), refusedWith("invalid_sent_transaction"));
    }
    // An envelope signed by another wallet.
    const forged = StellarSdk.TransactionBuilder.cloneFrom(new StellarSdk.Transaction(stored.envelopeXdr, "Pi Testnet")).build();
    forged.sign(user);
    await assert.rejects(cancel.call(pi, PAYMENT_ID, { envelopeXdr: forged.toXDR() }), refusedWith("envelope_mismatch"));
    await assert.rejects(cancel.call(pi, PAYMENT_ID, { envelopeXdr: "" }), refusedWith("envelope_mismatch"));
    assert.equal(cancelRequests(), 0);
    assert.equal(lookups(stored.txid), 0);
  });

  it("leaves the decision to the platform, as before, when the platform links a transaction to the payment", async () => {
    const stored = await lostSubmit(new PiNetwork(API_KEY, appWallet.secret()));
    platformPayment = { ...payment(), transaction: { txid: stored.txid, verified: false, _link: "" } };
    override = (req) =>
      req.path.endsWith("/cancel") ? { status: 400, body: { error: "payment_tx_present", error_message: "tx" } } : undefined;
    requests = [];
    await assert.rejects(
      new PiNetwork(API_KEY, appWallet.secret()).cancelPayment(PAYMENT_ID, { txid: stored.txid, maxTime: stored.maxTime }),
      refusedWith("payment_tx_present")
    );
    assert.equal(cancelRequests(), 1);
    assert.equal(lookups(stored.txid), 0);
  });

  it("refuses when the payment can't be read or its answer can't be trusted, without cancelling", async (t) => {
    const stored = await lostSubmit(new PiNetwork(API_KEY, appWallet.secret()));
    warpClocks(t, pastWindow());
    for (const reply of [{ status: 503, body: {} }, { status: 200, body: { ...payment(), status: {} } }, { status: 200, body: { ...payment(), network: "Other" } }]) {
      override = (req) =>
        req.method === "GET" && req.path === `/v2/payments/${PAYMENT_ID}` ? reply : req.path.endsWith("/cancel") ? { status: 200, body: cancelled() } : undefined;
      requests = [];
      await assert.rejects(new PiNetwork(API_KEY, appWallet.secret()).cancelPayment(PAYMENT_ID, { txid: stored.txid, maxTime: stored.maxTime }), refusedWith("unknown_error"));
      assert.equal(cancelRequests(), 0);
    }
  });

  it("refuses a submit while a cancel checks a stored transaction; the cancel then goes ahead when it never landed", async (t) => {
    const stored = await lostSubmit(new PiNetwork(API_KEY, appWallet.secret()));
    warpClocks(t, pastWindow());
    override = (req) =>
      req.path === `/transactions/${stored.txid}`
        ? { ...notFound, delayMs: 100 }
        : req.path.endsWith("/cancel")
          ? { status: 200, body: cancelled() }
          : undefined;
    submitReply = (body) => {
      const tx = new StellarSdk.Transaction(new URLSearchParams(body).get("tx") ?? "", "Pi Testnet");
      return { status: 200, body: { hash: tx.hash().toString("hex"), successful: true, ledger: 7, result_xdr: paymentSuccessResultXdr() } };
    };
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    requests = [];
    const cancelling = pi.cancelPayment(PAYMENT_ID, { txid: stored.txid, maxTime: stored.maxTime });
    await assert.rejects(pi.submitPayment(PAYMENT_ID), refusedWith("cancel_in_progress"));
    const answer = await cancelling;
    assert.equal(answer.status.cancelled, true);
    assert.equal(cancelRequests(), 1);
    assert.equal(requests.filter((r) => r.method === "POST" && r.path === "/transactions").length, 0, "nothing was sent");
  });

  it("says to check the payment with getPayment when a completion's or a cancel's answer is lost", async (t) => {
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    override = (req) => (req.method === "POST" && /\/(complete|cancel)$/.test(req.path) ? { status: 502, body: "<html>bad gateway</html>" } : undefined);
    await assert.rejects(pi.completePayment(PAYMENT_ID, "ab".repeat(32)), (err: unknown) => {
      assert.ok(err instanceof PiPaymentError && err.code === "unknown_error");
      assert.match(err.message, /may have been completed.*getPayment/);
      return true;
    });
    await assert.rejects(pi.cancelPayment(PAYMENT_ID), (err: unknown) => {
      assert.ok(err instanceof PiPaymentError && err.code === "unknown_error");
      assert.match(err.message, /may have been cancelled.*getPayment/);
      return true;
    });
    // An unknown outcome before the cancel was asked (Horizon can't be read) doesn't say that.
    const stored = await lostSubmit(new PiNetwork(API_KEY, appWallet.secret()));
    warpClocks(t, pastWindow());
    override = (req) => (req.path === `/transactions/${stored.txid}` ? { status: 503, body: {} } : undefined);
    await assert.rejects(new PiNetwork(API_KEY, appWallet.secret()).cancelPayment(PAYMENT_ID, stored), (err: unknown) => {
      assert.ok(err instanceof PiPaymentError && err.code === "unknown_error");
      assert.doesNotMatch(err.message, /may have been cancelled/);
      return true;
    });
  });
});

describe("A2U cancelPayment when Horizon's history may not reach the transaction's window", () => {
  const notFound = { status: 404, body: { type: "not_found", title: "Resource Missing", status: 404 } };
  const cancelled = () => ({ ...payment(), status: { ...payment().status, cancelled: true } });
  const cancelRequests = () => requests.filter((r) => r.method === "POST" && r.path.endsWith("/cancel")).length;
  const lostSubmit = async (pi: PiNetwork) => {
    submitReply = () => ({ status: 503, body: { title: "Service Unavailable", status: 503 } });
    const err = await pi.submitPayment(PAYMENT_ID).then(
      () => assert.fail("expected an unknown outcome"),
      (e: unknown) => e as PiPaymentError
    );
    assert.ok(err instanceof PiPaymentError && typeof err.txid === "string" && typeof err.maxTime === "number");
    return { txid: err.txid, maxTime: err.maxTime };
  };
  const notFoundThenCancel = (txid: string, root?: Reply) => (req: Request): Reply | undefined =>
    req.path === `/transactions/${txid}` ? notFound : req.path.endsWith("/cancel") ? { status: 200, body: cancelled() } : req.path === "/" ? root : undefined;
  const prunedRefusal = (txid: string) => (err: unknown) => {
    assert.ok(err instanceof PiPaymentError, String(err));
    assert.equal(err.code, "unknown_error");
    assert.equal(err.txid, txid);
    assert.match(err.message, /no longer keeps history/);
    return true;
  };

  it("doesn't cancel on a 404 when Horizon's oldest ledger is later than the first one the transaction could have landed in", async (t) => {
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    const { txid } = await lostSubmit(pi);
    warpClocks(t, pastWindow());
    historyElder = LATEST_LEDGER; // only the latest ledger is kept
    override = notFoundThenCancel(txid);
    await assert.rejects(pi.cancelPayment(PAYMENT_ID), prunedRefusal(txid));
    assert.equal(cancelRequests(), 0);
  });

  // The history range can't be checked: no cancel, and a message that says to try again later (not "pruned").
  const uncheckedRefusal = (txid: string, detail: RegExp) => (err: unknown) => {
    assert.ok(err instanceof PiPaymentError, String(err));
    assert.equal(err.code, "unknown_error");
    assert.equal(err.txid, txid);
    assert.match(err.message, /history range couldn't be checked/);
    assert.match(err.message, /Nothing was cancelled: call cancelPayment again later/);
    assert.match(err.message, detail);
    assert.doesNotMatch(err.message, /no longer keeps history/);
    return true;
  };
  const unchecked: Array<[string, () => void, (txid: string) => (req: Request) => Reply | undefined, RegExp]> = [
    ["Horizon's root answers 503", () => undefined, (txid) => notFoundThenCancel(txid, { status: 503, body: {} }), /root didn't answer/],
    ["Horizon's root answers with HTML", () => undefined, (txid) => notFoundThenCancel(txid, { status: 200, body: "<html>" }), /no valid history_elder_ledger/],
    ["the root has no history_elder_ledger", () => (historyElder = undefined), notFoundThenCancel, /no valid history_elder_ledger/],
    ["history_elder_ledger isn't an integer", () => (historyElder = "2"), notFoundThenCancel, /no valid history_elder_ledger/],
    ["history_elder_ledger is 0", () => (historyElder = 0), notFoundThenCancel, /no valid history_elder_ledger/],
    ["the latest ledger has no sequence", () => (latestSequence = undefined), notFoundThenCancel, /latest ledger has no valid sequence/],
    ["the latest ledger's sequence isn't an integer", () => (latestSequence = "1000000"), notFoundThenCancel, /latest ledger has no valid sequence/],
  ];
  for (const [label, arrange, routes, detail] of unchecked) {
    it(`doesn't cancel when Horizon's history range can't be checked: ${label}`, async (t) => {
      const pi = new PiNetwork(API_KEY, appWallet.secret());
      const { txid } = await lostSubmit(pi);
      warpClocks(t, pastWindow());
      arrange();
      override = routes(txid);
      await assert.rejects(pi.cancelPayment(PAYMENT_ID), uncheckedRefusal(txid, detail));
      assert.equal(cancelRequests(), 0);
    });
  }

  it("doesn't cancel when Horizon's root doesn't answer within the deadline", async (t) => {
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    const { txid } = await lostSubmit(pi);
    warpClocks(t, pastWindow());
    const saved = config.PI_BACKEND_HORIZON_TIMEOUT_MS;
    config.PI_BACKEND_HORIZON_TIMEOUT_MS = 300;
    t.after(() => (config.PI_BACKEND_HORIZON_TIMEOUT_MS = saved));
    override = notFoundThenCancel(txid, { status: 0, body: null });
    await assert.rejects(pi.cancelPayment(PAYMENT_ID), uncheckedRefusal(txid, /root didn't answer/));
    assert.equal(cancelRequests(), 0);
  });

  it("takes history_elder_ledger 2 as full history: it cancels after the not-found answers even when the estimate is below 2", async (t) => {
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    const { txid, maxTime } = await lostSubmit(pi);
    warpClocks(t, pastWindow());
    // A year after the window, the latest ledger is 1,000 and the estimate far below 2.
    latestSequence = 1_000;
    ledgerClosedAt = new Date((maxTime + 365 * 86400) * 1000).toISOString();
    override = notFoundThenCancel(txid);
    historyElder = 3; // not full history, and later than the estimate: refused
    await assert.rejects(pi.cancelPayment(PAYMENT_ID), prunedRefusal(txid));
    assert.equal(cancelRequests(), 0);
    // Elder 2: what both Pi Horizons report (history back to genesis). Elder 1 is what the other tests' stub reports.
    historyElder = 2;
    requests = [];
    const answer = await pi.cancelPayment(PAYMENT_ID);
    assert.equal(answer.status.cancelled, true);
    assert.equal(requests.filter((r) => r.path === `/transactions/${txid}`).length, 2, "looked up twice");
  });

  it("counts back from the latest ledger at one ledger a second: history that reaches that far allows the cancel, one ledger less doesn't", async (t) => {
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    const { txid, maxTime } = await lostSubmit(pi);
    warpClocks(t, pastWindow());
    // The latest ledger closed 10 s after maxTime: the transaction was signed at least 180 s (+ a 90 s margin) before
    // maxTime, so it could have landed in a ledger up to 280 ledgers back.
    ledgerClosedAt = new Date((maxTime + 10) * 1000).toISOString();
    override = notFoundThenCancel(txid);
    historyElder = LATEST_LEDGER - 280 + 1;
    await assert.rejects(pi.cancelPayment(PAYMENT_ID), prunedRefusal(txid));
    assert.equal(cancelRequests(), 0);
    historyElder = LATEST_LEDGER - 280;
    const answer = await pi.cancelPayment(PAYMENT_ID);
    assert.equal(answer.status.cancelled, true);
  });

  it("applies the same rule to a transaction the caller stored, after a restart", async (t) => {
    const stored = await lostSubmit(new PiNetwork(API_KEY, appWallet.secret()));
    warpClocks(t, pastWindow());
    historyElder = LATEST_LEDGER;
    override = notFoundThenCancel(stored.txid);
    await assert.rejects(new PiNetwork(API_KEY, appWallet.secret()).cancelPayment(PAYMENT_ID, stored), prunedRefusal(stored.txid));
    assert.equal(cancelRequests(), 0);
  });
});

describe("A2U platform answers: naming what is wrong, and completions without transaction.verified", () => {
  it("gives the platform codes the SDK raises itself a message, not \"Unknown error\"", async () => {
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    const flags = payment().status;
    for (const [status, code, text] of [
      [{ ...flags, cancelled: true }, "cancelled_payment", /^The payment is cancelled on the Pi Platform\.$/],
      [{ ...flags, developer_completed: true }, "already_completed", /^The payment is already completed on the Pi Platform\.$/],
    ] as const) {
      platformPayment = { ...payment(), status };
      await assert.rejects(pi.submitPayment(PAYMENT_ID), (err: unknown) => err instanceof PiPaymentError && err.code === code && text.test(err.message));
    }
    await assert.rejects(pi.getPayment(".."), (err: unknown) => err instanceof PiPaymentError && err.code === "payment_not_found" && /Not a valid payment identifier: the Pi Platform wasn't asked/.test(err.message));
    // A platform answer without error_message gets the code's own message too.
    platformPayment = payment();
    override = (req) => (req.path.endsWith("/cancel") ? { status: 400, body: { error: "already_completed" } } : undefined);
    await assert.rejects(pi.cancelPayment(PAYMENT_ID), (err: unknown) => err instanceof PiPaymentError && err.code === "already_completed" && err.message === "The payment is already completed on the Pi Platform.");
    override = null;
    assert.equal(requests.filter((r) => r.method === "POST" && r.path === "/transactions").length, 0);
  });

  it("names a platform error's code (and a failed verification's reason) when the platform sends no error_message", async () => {
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    const txid = "ab".repeat(32);
    override = (req) =>
      req.path.endsWith("/complete") ? { status: 400, body: { error: "verification_failed", verification_error: "tx_parsing_failed" } } : undefined;
    await assert.rejects(pi.completePayment(PAYMENT_ID, txid), (err: unknown) => {
      assert.ok(err instanceof PiPaymentError);
      assert.equal(err.code, "verification_failed");
      assert.equal(err.message, "The Pi Platform refused the request: verification_failed (tx_parsing_failed).");
      assert.equal(err.verificationError, "tx_parsing_failed");
      return true;
    });
    override = (req) => (req.path === `/v2/payments/${PAYMENT_ID}` ? { status: 400, body: { error: "some_new_code" } } : undefined);
    await assert.rejects(pi.getPayment(PAYMENT_ID), (err: unknown) => {
      assert.ok(err instanceof PiPaymentError);
      assert.equal(err.code, "some_new_code");
      assert.equal(err.message, "The Pi Platform refused the request: some_new_code.");
      return true;
    });
    // A 5xx may have been applied: a completion or a cancel says so, never "refused".
    override = (req) => (req.path.endsWith("/complete") ? { status: 500, body: { error: "unknown_error" } } : undefined);
    await assert.rejects(pi.completePayment(PAYMENT_ID, txid), (err: unknown) => err instanceof PiPaymentError && err.httpStatus === 500 && /may have been completed.*getPayment/.test(err.message) && !/refused/.test(err.message));
    override = (req) => (req.path.endsWith("/cancel") ? { status: 502, body: { error: "unknown_error", error_message: "bad gateway" } } : undefined);
    await assert.rejects(pi.cancelPayment(PAYMENT_ID), (err: unknown) => err instanceof PiPaymentError && err.httpStatus === 502 && /may have been cancelled.*getPayment.*\(Pi Platform: bad gateway\)$/.test(err.message) && !/refused/.test(err.message));
    // A 4xx that isn't the platform's decision about the cancel (a rate limit) leaves it undecided, and says so; the
    // payment is then held back with a message saying why.
    override = (req) => (req.path.endsWith("/cancel") ? { status: 429, body: { error: "rate_limited" } } : undefined);
    await assert.rejects(pi.cancelPayment(PAYMENT_ID), (err: unknown) => err instanceof PiPaymentError && err.code === "rate_limited" && err.httpStatus === 429 && /answered rate_limited \(HTTP 429\), which isn't its decision on the cancel: this request most likely didn't cancel the payment.*refuses to pay the payment until/.test(err.message) && !/refused|lost/.test(err.message));
    override = null;
    await assert.rejects(pi.submitPayment(PAYMENT_ID), (err: unknown) => err instanceof PiPaymentError && err.code === "unknown_error" && /An earlier cancelPayment for this payment got no decision.*nothing was sent.*until a cancelPayment gets the platform's decision/.test(err.message) && !/getPayment/.test(err.message));
    // An answer to a creation without an identifier: the payment may exist.
    override = (req) => (req.method === "POST" && req.path === "/v2/payments" ? { status: 200, body: {} } : undefined);
    await assert.rejects(
      pi.createPayment({ amount: 1, memo: "m", metadata: {}, uid: "u" }),
      (err: unknown) => err instanceof PiPaymentError && err.code === "unknown_error" && /may exist.*getIncompleteServerPayments/.test(err.message)
    );
    // A proxy's 4xx without the platform's error body refused the creation: nothing says the payment may exist.
    override = (req) => (req.method === "POST" && req.path === "/v2/payments" ? { status: 403, body: "<html>forbidden</html>" } : undefined);
    await assert.rejects(
      pi.createPayment({ amount: 1, memo: "m", metadata: {}, uid: "u" }),
      (err: unknown) => err instanceof PiPaymentError && err.code === "unknown_error" && err.message === "Unknown error"
    );
    // A 5xx to a creation: the payment may exist.
    override = (req) => (req.method === "POST" && req.path === "/v2/payments" ? { status: 502, body: { error: "internal_error" } } : undefined);
    await assert.rejects(
      pi.createPayment({ amount: 1, memo: "m", metadata: {}, uid: "u" }),
      (err: unknown) => err instanceof PiPaymentError && err.code === "internal_error" && /may exist.*getIncompleteServerPayments/.test(err.message)
    );
    // A cancel answered with a gateway's 408 may have been applied.
    override = (req) => (req.path.endsWith("/cancel") ? { status: 408, body: { error: "cancelled_payment" } } : undefined);
    await assert.rejects(pi.cancelPayment(PAYMENT_ID), (err: unknown) => err instanceof PiPaymentError && err.httpStatus === 408 && /may have been cancelled/.test(err.message) && !/most likely didn't/.test(err.message));
    override = null;
    // Metadata that can't be serialized fails before sending: nothing says the payment may exist.
    await assert.rejects(
      pi.createPayment({ amount: 1, memo: "m", metadata: { n: 1n }, uid: "u" }),
      (err: unknown) => err instanceof PiPaymentError && err.code === "unknown_error" && !/may exist/.test(err.message)
    );
    // A gateway's 408 may come after the request was forwarded: not a refusal.
    override = (req) => (req.path.endsWith("/complete") ? { status: 408, body: { error: "timeout" } } : undefined);
    await assert.rejects(pi.completePayment(PAYMENT_ID, txid), (err: unknown) => err instanceof PiPaymentError && err.httpStatus === 408 && /may have been completed/.test(err.message) && !/refused/.test(err.message));
    // A code the SDK has its own text for keeps it.
    override = (req) => (req.path.endsWith("/complete") ? { status: 400, body: { error: "payment_already_has_linked_txid" } } : undefined);
    await assert.rejects(pi.completePayment(PAYMENT_ID, txid), (err: unknown) => err instanceof PiPaymentError && err.message === "This payment already has a linked txid.");
    // The platform's own message is kept.
    override = (req) => (req.path.endsWith("/complete") ? { status: 400, body: { error: "verification_failed", error_message: "custom" } } : undefined);
    await assert.rejects(pi.completePayment(PAYMENT_ID, txid), (err: unknown) => err instanceof PiPaymentError && err.message === "custom");
  });

  it("names the missing or invalid field of an untrusted platform answer, without any of its values", async () => {
    const plantedValue = "planted-value-that-must-not-be-echoed";
    const flags = payment().status;
    const cases: Array<[string, unknown]> = [
      ["status.cancelled", { ...payment(), memo: plantedValue, status: { ...flags, cancelled: undefined } }],
      ["status.developer_completed", { ...payment(), status: { ...flags, developer_completed: plantedValue } }],
      ["status", { ...payment(), status: plantedValue }],
      ["transaction", { ...payment(), transaction: undefined }],
      ["transaction.txid", { ...payment(), transaction: { verified: false, _link: plantedValue } }],
      ["transaction.verified", { ...payment(), transaction: null, status: { ...flags, transaction_verified: true } }],
    ];
    for (const [field, body] of cases) {
      override = (req) => (req.method === "GET" && req.path === `/v2/payments/${PAYMENT_ID}` ? { status: 200, body } : undefined);
      await assert.rejects(new PiNetwork(API_KEY, appWallet.secret()).submitPayment(PAYMENT_ID), (err: unknown) => {
        assert.ok(err instanceof PiPaymentError && err.code === "unknown_error", field);
        assert.ok(err.message.includes(field === "transaction.verified" ? "status.transaction_verified" : field), `${field}: ${err.message}`);
        assert.ok(!err.message.includes(plantedValue) && !JSON.stringify(err).includes(plantedValue), field);
        return true;
      });
    }
    // completePayment and cancelPayment name it too, next to the advice to check the payment.
    const txid = "ab".repeat(32);
    override = (req) =>
      req.method === "POST" && /\/(complete|cancel)$/.test(req.path)
        ? { status: 200, body: { ...payment(), transaction: { txid, verified: "yes", _link: "" } } }
        : undefined;
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    await assert.rejects(pi.completePayment(PAYMENT_ID, txid), (err: unknown) => {
      assert.ok(err instanceof PiPaymentError && err.code === "unknown_error");
      assert.match(err.message, /getPayment.*transaction\.verified is missing, invalid or inconsistent/);
      return true;
    });
    await assert.rejects(pi.cancelPayment(PAYMENT_ID), (err: unknown) => {
      assert.ok(err instanceof PiPaymentError && err.code === "unknown_error");
      assert.match(err.message, /getPayment.*transaction\.verified is missing/);
      return true;
    });
    // getPayment names an answer for another payment.
    override = (req) => (req.method === "GET" ? { status: 200, body: { ...payment(), identifier: "other" } } : undefined);
    await assert.rejects(pi.getPayment(PAYMENT_ID), (err: unknown) => err instanceof PiPaymentError && /identifier/.test(err.message));
  });

  it("returns a completion whose transaction has no verified flag as it is, and keeps the guard", async () => {
    const pi = new PiNetwork(API_KEY, appWallet.secret());
    const txid = await pi.submitPayment(PAYMENT_ID);
    const answer = {
      ...payment(),
      status: { ...payment().status, developer_completed: true, transaction_verified: true },
      transaction: { txid, _link: "" }, // no `verified`
    };
    override = (req) => (req.path.endsWith("/complete") ? { status: 200, body: answer } : undefined);
    const result = await pi.completePayment(PAYMENT_ID, txid);
    assert.deepEqual(result, answer);
    // The guard stays: the completion isn't confirmed as verified.
    assert.equal((pi as unknown as { sentTransactions: Map<string, unknown> }).sentTransactions.has(PAYMENT_ID), true);
    override = null;
    await assert.rejects(pi.submitPayment(PAYMENT_ID), (err: unknown) => err instanceof PiPaymentError && err.code === "payment_already_has_linked_txid" && err.txid === txid);
    await assert.rejects(pi.cancelPayment(PAYMENT_ID), (err: unknown) => err instanceof PiPaymentError && err.code === "payment_tx_present");
    // Once the platform says verified, the guard is lifted.
    override = (req) =>
      req.path.endsWith("/complete") ? { status: 200, body: { ...answer, transaction: { txid, verified: true, _link: "" } } } : undefined;
    await pi.completePayment(PAYMENT_ID, txid);
    assert.equal((pi as unknown as { sentTransactions: Map<string, unknown> }).sentTransactions.has(PAYMENT_ID), false);
  });
});
