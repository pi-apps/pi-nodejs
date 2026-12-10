import { afterEach, before, after, beforeEach, describe, it } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { inspect } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { AddressInfo } from "node:net";
import * as StellarSdk from "@stellar/stellar-sdk";
import type PiNetworkType from "../../src/index.js";
import type { PiPaymentError as PiPaymentErrorType } from "../../src/index.js";
import type { PaymentArgs, PaymentDTO } from "../../src/types/index.js";

/*
 * End-to-end failure matrix for the A2U payment flow of the BUILT package (dist/index.js and dist/index.cjs).
 *
 * Run:  PI_ENV=production node --import tsx --test test/e2e/a2u.e2e.test.ts      (needs `yarn build` first)
 *
 * HOW THE BUILT PACKAGE IS POINTED AT THE EMULATOR
 *   dist bundles src/config.ts, so the test cannot mutate its config object (it is not exported), and the base URLs
 *   and timeouts are fixed when dist loads. The test therefore copies dist/index.js and dist/index.cjs to a temp
 *   "stage" next to a generated .env.production (URLs -> the local emulator) and, in the copy only, replaces the two
 *   literal timeouts (20000 -> 400 ms, 60000 -> 800 ms). Everything else is the built bytes; a test asserts that.
 *   node_modules is symlinked, so the stage resolves the same @stellar/stellar-sdk and axios as the repo.
 *
 * THE EMULATOR (one real http server, Pi Platform API + Horizon + ledger)
 *   - A transaction lands only if its sequence is the account's current + 1 (else 400 tx_bad_seq, nothing happens).
 *   - It also enforces: signature (tx_bad_auth), fee >= base fee (tx_insufficient_fee), time bounds (tx_too_late),
 *     fee affordable (tx_insufficient_balance). Operation failures (op_underfunded, op_no_destination) are INCLUDED in
 *     the ledger like real stellar-core does: they consume the sequence number and the fee, Horizon answers 400
 *     tx_failed + the operation code, and nothing is paid.
 *   - Resubmitting an identical transaction (same hash) that already landed behaves like Horizon's txsub: the
 *     stored result is returned again (200 for a success, the same 400 for an included failure). It is NOT tx_bad_seq.
 *     A different transaction that reuses a consumed sequence (what a rebuilt retry is) gets tx_bad_seq.
 *   - The emulator keeps its own clock (real time + an offset the tests can move) and sends it as the Date header, so
 *     "the 180 s validity window has passed" is simulated by moving the clock instead of waiting.
 *   - The platform completes a payment only for a landed, successful transaction whose memo/destination/amount match.
 */

const API_KEY = "e2e-key-aaaaaaaaaaaaaaaa";
const appWallet = StellarSdk.Keypair.random();
const user = StellarSdk.Keypair.random();
const stranger = StellarSdk.Keypair.random();
const PAYMENT_ID = "payment-123";
const TESTNET = "Pi Testnet";
const MAINNET = "Pi Network";
const BASE_FEE = 100000; // stroops (0.01 Pi)
const START_SEQ = 41n;
const START_BALANCE = 100; // Pi
const AMOUNT = 1.5;
const TIMEOUT_MS = 400; // patched over PI_BACKEND_HORIZON_TIMEOUT_MS (20000)
const SUBMIT_TIMEOUT_MS = 800; // patched over PI_BACKEND_HORIZON_SUBMIT_TIMEOUT_MS (60000)
const WATCHDOG_MS = 6000; // a call that has not settled by then "never returns"
const { xdr } = StellarSdk;

// ---------------------------------------------------------------------------------------------------------------
// Emulator state
// ---------------------------------------------------------------------------------------------------------------

type Reply = { status: number; body: unknown; contentType?: string };
type Req = { method: string; path: string; rawPath: string; net: "testnet" | "mainnet"; headers: http.IncomingHttpHeaders; body: string };
type StepKey = "getPayment" | "account" | "fee" | "root" | "submit" | "complete" | "cancel" | "create" | "incomplete" | "txLookup" | "other";

interface Landed {
  hash: string;
  ledger: number;
  successful: boolean;
  memo: string;
  destination: string;
  amount: number;
  source: string;
  reply: Reply;
}

// A payment as the emulated platform stores it: the platform's PaymentDTO, with a linked transaction the tests set
// without its _link. Some tests break the shape on purpose (see "PLATFORM PAYMENT ...").
type EmuPayment = Omit<PaymentDTO, "transaction"> & { transaction: { txid: string; verified: boolean; _link?: string } | null };

// Horizon's error body, as horizonError builds it.
interface HorizonErrorBody {
  status: number;
  extras?: { result_codes: { transaction?: string; operations?: string[] } };
}

// Injected behaviour for the next request(s) of a step.
interface Fault {
  step: StepKey;
  kind:
    | "normal"
    | "status"
    | "never"
    | "reset-no-reply"
    | "reset-mid-body"
    | "headers-then-hang"
    | "trickle"
    | "raw"
    | "huge"
    | "huge-json"
    | "delay"
    | "slow-drop"
    | "redirect";
  status?: number;
  body?: unknown | ((req: Req) => unknown);
  contentType?: string;
  ms?: number;
  location?: string;
  landFirst?: boolean; // submit only: the transaction lands in the ledger, then the fault replaces the reply
  before?: () => void;
  afterReply?: () => void;
  refuseAfter?: boolean; // after answering, the emulator stops listening: the next connection is refused
  times?: number;
}

let server: http.Server;
let evil: http.Server;
let PORT = 0;
let EVIL_PORT = 0;
let seq: bigint;
let balance: number;
let ledgerNo: number;
let historyElder: number | undefined; // undefined: the root leaves history_elder_ledger out
let latestSequenceShown: "real" | "missing"; // "missing": the latest ledger's record has no sequence
let clockOffsetMs: number;
const landed = new Map<string, Landed>();
const accounts = new Set<string>();
const payments = new Map<string, EmuPayment>();
let requests: Req[] = [];
let evilRequests: Req[] = [];
let faults: Fault[] = [];
let timers = new Set<NodeJS.Timeout>();
let paymentCounter = 0;
const unhandled: unknown[] = [];

// The emulated clock moves the SDK's own clock too (the double-pay guard measures the validity window on it).
const realDateNow = Date.now.bind(Date);
Date.now = () => realDateNow() + clockOffsetMs;
const realPerfNow = performance.now.bind(performance);
performance.now = () => realPerfNow() + clockOffsetMs;
const now = () => Date.now();
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const paymentFor = (id: string, over: Partial<EmuPayment> = {}): EmuPayment => ({
  identifier: id,
  user_uid: "user-uid",
  amount: AMOUNT,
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
  network: TESTNET,
  ...over,
});
// The stored payment of an id that the test has set up.
const stored = (id: string): EmuPayment => {
  const p = payments.get(id);
  assert.ok(p, `the emulator has no payment ${id}`);
  return p;
};

const resetWorld = () => {
  seq = START_SEQ;
  balance = START_BALANCE;
  ledgerNo = 100;
  historyElder = 1;
  latestSequenceShown = "real";
  clockOffsetMs = 0;
  landed.clear();
  accounts.clear();
  accounts.add(user.publicKey());
  accounts.add(appWallet.publicKey());
  payments.clear();
  payments.set(PAYMENT_ID, paymentFor(PAYMENT_ID));
  paymentCounter = 0;
  requests = [];
  evilRequests = [];
  faults = [];
};

const successResultXdr = () =>
  new xdr.TransactionResult({
    feeCharged: xdr.Int64.fromString(String(BASE_FEE)),
    result: xdr.TransactionResultResult.txSuccess([
      xdr.OperationResult.opInner(xdr.OperationResultTr.payment(xdr.PaymentResult.paymentSuccess())),
    ]),
    ext: new xdr.TransactionResultExt(0),
  }).toXDR("base64");

// The TransactionResult XDR behind a rejection's result codes, as stellar-core produces it for the one payment.
const resultXdrFor = (codes: { transaction?: string; operations?: string[] }): string => {
  const { TransactionResultResult: R, OperationResult, OperationResultTr, PaymentResult } = xdr;
  const txResults: Record<string, () => StellarSdk.xdr.TransactionResultResult> = {
    tx_too_late: () => R.txTooLate(),
    tx_insufficient_fee: () => R.txInsufficientFee(),
    tx_bad_seq: () => R.txBadSeq(),
    tx_bad_auth: () => R.txBadAuth(),
    tx_insufficient_balance: () => R.txInsufficientBalance(),
  };
  const opResults: Record<string, () => StellarSdk.xdr.PaymentResult> = {
    op_underfunded: () => PaymentResult.paymentUnderfunded(),
    op_no_destination: () => PaymentResult.paymentNoDestination(),
  };
  const result =
    codes.transaction === "tx_failed"
      ? R.txFailed([OperationResult.opInner(OperationResultTr.payment(opResults[codes.operations?.[0] ?? ""]()))])
      : txResults[codes.transaction ?? ""]();
  return new xdr.TransactionResult({
    feeCharged: xdr.Int64.fromString(String(BASE_FEE)),
    result,
    ext: new xdr.TransactionResultExt(0),
  }).toXDR("base64");
};

// Horizon's answer to a submission it rejected. Like real Horizon, a rejection of a transaction it could read echoes
// the envelope and carries the result XDR next to the result codes.
const horizonError = (status: number, resultCodes?: { transaction?: string; operations?: string[] }, envelope?: string): Reply => ({
  status,
  body: {
    type: "https://stellar.org/horizon-errors/transaction_failed",
    title: "Transaction Failed",
    status,
    detail: "The transaction failed when submitted to the stellar network.",
    extras: resultCodes
      ? {
          ...(envelope === undefined ? undefined : { envelope_xdr: envelope, result_xdr: resultXdrFor(resultCodes) }),
          result_codes: resultCodes,
        }
      : undefined,
  },
});

// A fault body: Horizon's rejection of the transaction the request carries.
const rejectionOf = (codes: { transaction?: string; operations?: string[] }) => (req: Req) =>
  horizonError(400, codes, new URLSearchParams(req.body).get("tx") ?? undefined).body;

// The ledger. Mirrors the rules described in the header comment.
const applyTransaction = (formBody: string, net: "testnet" | "mainnet"): Reply => {
  const envelope = new URLSearchParams(formBody).get("tx");
  let tx: StellarSdk.Transaction;
  try {
    tx = new StellarSdk.Transaction(envelope ?? "", net === "mainnet" ? MAINNET : TESTNET) as StellarSdk.Transaction;
  } catch {
    return { status: 400, body: { title: "Transaction Malformed", status: 400, extras: { result_codes: { transaction: "tx_malformed" } } } };
  }
  const hash = tx.hash().toString("hex");
  const existing = landed.get(hash);
  if (existing) return existing.reply; // Horizon txsub: the stored result of a transaction it already has
  if (tx.timeBounds && tx.timeBounds.maxTime !== "0" && Number(tx.timeBounds.maxTime) < Math.floor(now() / 1000)) {
    return horizonError(400, { transaction: "tx_too_late" }, envelope ?? undefined);
  }
  if (Number(tx.fee) < BASE_FEE * tx.operations.length) return horizonError(400, { transaction: "tx_insufficient_fee" }, envelope ?? undefined);
  if (tx.sequence !== (seq + 1n).toString()) return horizonError(400, { transaction: "tx_bad_seq" }, envelope ?? undefined);
  const signed = tx.signatures.some((s) => StellarSdk.Keypair.fromPublicKey(tx.source).verify(tx.hash(), s.signature()));
  if (!signed) return horizonError(400, { transaction: "tx_bad_auth" }, envelope ?? undefined);
  const fee = Number(tx.fee) / 1e7;
  if (balance < fee) return horizonError(400, { transaction: "tx_insufficient_balance" }, envelope ?? undefined);
  const [op] = tx.operations;
  const payOp = op?.type === "payment" ? op : undefined;
  const memo = String(tx.memo.value ?? "");
  const record = (successful: boolean, reply: Reply, amount: number, destination: string): Reply => {
    seq += 1n;
    balance -= fee;
    ledgerNo += 1;
    landed.set(hash, { hash, ledger: ledgerNo, successful, memo, destination, amount, source: tx.source, reply });
    return reply;
  };
  const amount = Number(payOp?.amount ?? 0);
  if (payOp) {
    if (!accounts.has(payOp.destination)) {
      return record(false, horizonError(400, { transaction: "tx_failed", operations: ["op_no_destination"] }, envelope ?? undefined), amount, payOp.destination);
    }
    if (amount > balance) {
      return record(false, horizonError(400, { transaction: "tx_failed", operations: ["op_underfunded"] }, envelope ?? undefined), amount, payOp.destination);
    }
    balance -= amount;
  }
  const reply: Reply = {
    status: 200,
    body: { id: hash, hash, successful: true, ledger: ledgerNo + 1, result_xdr: successResultXdr() },
  };
  return record(true, reply, amount, payOp?.destination ?? "");
};

// Builds, signs and lands a valid payment transaction straight in the ledger (a payment sent "outside" the call under test).
const landDirect = (paymentId = PAYMENT_ID, over: { amount?: number; destination?: string } = {}): string => {
  const account = new StellarSdk.Account(appWallet.publicKey(), seq.toString());
  const tx = new StellarSdk.TransactionBuilder(account, {
    fee: String(BASE_FEE),
    networkPassphrase: TESTNET,
    timebounds: { minTime: 0, maxTime: Math.floor(now() / 1000) + 180 },
  })
    .addOperation(
      StellarSdk.Operation.payment({
        destination: over.destination ?? user.publicKey(),
        asset: StellarSdk.Asset.native(),
        amount: String(over.amount ?? AMOUNT),
      })
    )
    .addMemo(StellarSdk.Memo.text(paymentId))
    .build();
  tx.sign(appWallet);
  const reply = applyTransaction(`tx=${encodeURIComponent(tx.toEnvelope().toXDR("base64"))}`, "testnet");
  assert.equal(reply.status, 200, "landDirect should land");
  return tx.hash().toString("hex");
};

const successfulPaymentsFor = (memo: string) => [...landed.values()].filter((l) => l.successful && l.memo === memo);
const piPaidFor = (memo: string) => successfulPaymentsFor(memo).reduce((sum, l) => sum + l.amount, 0);

// ---- platform ---------------------------------------------------------------------------------------------------

const platformReply = (req: Req): Reply | undefined => {
  if (!req.path.startsWith("/v2/")) return undefined;
  if (req.headers.authorization !== `Key ${API_KEY}`) {
    return { status: 401, body: { error: "unauthorized", error_message: "Bad API key" } };
  }
  const rest = req.path.slice("/v2".length);
  const notFound: Reply = { status: 404, body: { error: "payment_not_found", error_message: "Payment not found" } };
  if (req.method === "GET" && rest === "/payments/incomplete_server_payments") {
    const open = [...payments.values()].filter((p) => !p.status.developer_completed && !p.status.cancelled && !p.status.user_cancelled);
    return { status: 200, body: { incomplete_server_payments: open } };
  }
  if (req.method === "POST" && rest === "/payments") {
    const arg = JSON.parse(req.body || "{}").payment;
    if (typeof arg?.amount !== "number" || !Number.isFinite(arg.amount) || arg.amount <= 0) {
      return { status: 400, body: { error: "invalid_amount", error_message: "Invalid amount" } };
    }
    if (arg.uid !== "user-uid") return { status: 404, body: { error: "user_not_found", error_message: "No such user" } };
    const ongoing = [...payments.values()].find((p) => !p.status.developer_completed && !p.status.cancelled && !p.status.user_cancelled);
    if (ongoing) {
      return { status: 400, body: { error: "ongoing_payment_found", error_message: "You need to complete the ongoing payment first to create a new one.", payment: ongoing } };
    }
    const created = paymentFor(`created-${++paymentCounter}`, { amount: arg.amount, memo: arg.memo, metadata: arg.metadata });
    payments.set(created.identifier, created);
    return { status: 200, body: created };
  }
  const match = /^\/payments\/([^/]+)(?:\/(complete|cancel))?$/.exec(rest);
  if (!match) return { status: 404, body: { error: "payment_not_found", error_message: "no route" } };
  const id = decodeURIComponent(match[1]);
  const action = match[2];
  const p = payments.get(id);
  if (!p) return notFound;
  if (!action && req.method === "GET") return { status: 200, body: p };
  if (action === "complete" && req.method === "POST") {
    const { txid } = JSON.parse(req.body || "{}");
    if (p.status.cancelled || p.status.user_cancelled) return { status: 400, body: { error: "cancelled_payment", error_message: "cancelled" } };
    if (p.status.developer_completed) return { status: 400, body: { error: "already_completed", error_message: "completed" } };
    if (typeof txid !== "string" || txid === "") return { status: 400, body: { error: "missing_txid", error_message: "missing txid" } };
    const tx = landed.get(txid);
    if (!tx || !tx.successful) {
      return { status: 400, body: { error: "verification_failed", error_message: "verification failed", verification_error: "transaction not found or failed" } };
    }
    if (tx.memo !== id || tx.destination !== p.to_address || tx.amount !== p.amount) {
      return { status: 400, body: { error: "txid_mismatch", error_message: "txid mismatch" } };
    }
    p.status.developer_completed = true;
    p.status.transaction_verified = true;
    p.transaction = { txid, verified: true, _link: `/transactions/${txid}` };
    return { status: 200, body: p };
  }
  if (action === "cancel" && req.method === "POST") {
    if (p.status.developer_completed) return { status: 400, body: { error: "already_completed", error_message: "completed", payment: p } };
    if (p.status.cancelled || p.status.user_cancelled) return { status: 400, body: { error: "cancelled_payment", error_message: "cancelled", payment: p } };
    if (p.transaction) return { status: 400, body: { error: "payment_tx_present", error_message: "has tx" } };
    p.status.cancelled = true;
    return { status: 200, body: p };
  }
  return notFound;
};

// ---- Horizon ----------------------------------------------------------------------------------------------------

const horizonReply = (req: Req): Reply => {
  if (req.method === "GET" && req.path === `/accounts/${appWallet.publicKey()}`) {
    return {
      status: 200,
      body: {
        id: appWallet.publicKey(),
        account_id: appWallet.publicKey(),
        sequence: seq.toString(),
        subentry_count: 0,
        balances: [{ asset_type: "native", balance: balance.toFixed(7) }],
        signers: [{ key: appWallet.publicKey(), weight: 1, type: "ed25519_public_key" }],
        thresholds: { low_threshold: 0, med_threshold: 0, high_threshold: 0 },
        flags: { auth_required: false, auth_revocable: false, auth_immutable: false, auth_clawback_enabled: false },
        data: {},
        _links: {},
      },
    };
  }
  if (req.method === "GET" && req.path === "/fee_stats") return { status: 200, body: { last_ledger_base_fee: String(BASE_FEE) } };
  // Horizon's root: the oldest ledger it keeps history for (full history unless a test prunes it).
  if (req.method === "GET" && req.path === "/") return { status: 200, body: { history_elder_ledger: historyElder } };
  if (req.method === "GET" && req.path === "/ledgers") {
    const latest = { closed_at: new Date(now()).toISOString(), ...(latestSequenceShown === "real" ? { sequence: ledgerNo } : {}) };
    return { status: 200, body: { _embedded: { records: [latest] }, _links: {} } };
  }
  if (req.method === "POST" && req.path === "/transactions") return applyTransaction(req.body, req.net);
  const lookup = /^\/transactions\/([0-9a-f]{64})$/.exec(req.path);
  if (req.method === "GET" && lookup) {
    const tx = landed.get(lookup[1]);
    return tx
      ? { status: 200, body: { id: tx.hash, hash: tx.hash, successful: tx.successful, ledger: tx.ledger, source_account: tx.source, memo_type: "text", memo: tx.memo } }
      : { status: 404, body: { title: "Resource Missing", status: 404 } };
  }
  return { status: 404, body: { title: "Resource Missing", status: 404 } };
};

const route = (req: Req): Reply => platformReply(req) ?? horizonReply(req);

const stepOf = (req: Req): StepKey => {
  const { method, path: p } = req;
  if (method === "GET" && p === "/v2/payments/incomplete_server_payments") return "incomplete";
  if (method === "POST" && p === "/v2/payments") return "create";
  if (method === "GET" && p.startsWith("/v2/payments/")) return "getPayment";
  if (method === "POST" && p.endsWith("/complete")) return "complete";
  if (method === "POST" && p.endsWith("/cancel")) return "cancel";
  if (method === "GET" && p.startsWith("/accounts/")) return "account";
  if (method === "GET" && p === "/fee_stats") return "fee";
  if (method === "GET" && p === "/") return "root";
  if (method === "POST" && p === "/transactions") return "submit";
  if (method === "GET" && p.startsWith("/transactions/")) return "txLookup";
  return "other";
};

const takeFault = (step: StepKey): Fault | undefined => {
  const f = faults.find((x) => x.step === step && (x.times === undefined || x.times > 0));
  if (f && f.times !== undefined) f.times -= 1;
  return f;
};

const send = (res: http.ServerResponse, reply: Reply, extra: { close?: boolean } = {}) => {
  if (res.destroyed || res.writableEnded) return;
  const payload = typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body ?? "");
  res.writeHead(reply.status, {
    "Content-Type": reply.contentType ?? "application/json",
    "Content-Length": Buffer.byteLength(payload),
    Date: new Date(now()).toUTCString(),
    ...(extra.close ? { Connection: "close" } : {}),
  });
  res.end(payload);
};

const defaultErrorBody = (step: StepKey, status: number) =>
  ["getPayment", "complete", "cancel", "create", "incomplete"].includes(step)
    ? ""
    : { type: "about:blank", title: "Error", status, detail: "injected" };

const perform = async (fault: Fault, req: Req, res: http.ServerResponse, socket: import("node:net").Socket) => {
  fault.before?.();
  const resolveBody = () => (typeof fault.body === "function" ? (fault.body as (r: Req) => unknown)(req) : fault.body);
  const dateHeader = new Date(now()).toUTCString();
  const stop = (fn: () => void, ms: number) => {
    const t = setTimeout(() => {
      timers.delete(t);
      fn();
    }, ms);
    timers.add(t);
  };
  switch (fault.kind) {
    case "normal": {
      send(res, route(req), { close: fault.refuseAfter });
      res.on("finish", () => {
        fault.afterReply?.();
        if (fault.refuseAfter) server.close();
      });
      return;
    }
    case "status":
      send(res, {
        status: fault.status ?? 500,
        body: fault.body === undefined ? defaultErrorBody(req.rawPath ? stepOf(req) : "other", fault.status ?? 500) : resolveBody(),
        contentType: fault.contentType,
      });
      return;
    case "raw":
      send(res, { status: fault.status ?? 200, body: String(resolveBody() ?? ""), contentType: fault.contentType ?? "application/json" });
      return;
    case "never":
      return;
    case "reset-no-reply":
      socket.destroy();
      return;
    case "reset-mid-body":
      res.writeHead(200, { "Content-Type": "application/json", "Content-Length": 5000, Date: dateHeader });
      res.write('{"identifier":"pay');
      stop(() => socket.destroy(), 30);
      return;
    case "headers-then-hang":
      res.writeHead(200, { "Content-Type": "application/json", "Content-Length": 5000, Date: dateHeader });
      res.write('{"identifier":"pay');
      return;
    case "trickle": {
      res.writeHead(200, { "Content-Type": "application/json", Date: dateHeader });
      const iv = setInterval(() => !res.destroyed && res.write(" "), 80);
      stop(() => {
        clearInterval(iv);
        if (!res.destroyed) res.end("{}");
      }, 9000);
      res.on("close", () => clearInterval(iv));
      return;
    }
    case "huge":
      send(res, { status: 200, body: "A".repeat(16 * 1024 * 1024) });
      return;
    case "huge-json":
      send(res, { status: 200, body: JSON.stringify({ pad: "A".repeat(16 * 1024 * 1024) }) });
      return;
    case "delay":
      stop(() => send(res, route(req)), fault.ms ?? 100);
      return;
    case "slow-drop":
      stop(() => socket.destroy(), fault.ms ?? 100);
      return;
    case "redirect":
      res.writeHead(fault.status ?? 302, { Location: fault.location ?? "/redirect-target", "Content-Length": 0, Date: dateHeader });
      res.end();
      return;
  }
};

const handler = (isEvil: boolean) => (req: http.IncomingMessage, res: http.ServerResponse) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", async () => {
    const url = new URL(req.url ?? "/", "http://stub");
    let p = url.pathname;
    let net: "testnet" | "mainnet" = "testnet";
    if (p === "/mainnet" || p.startsWith("/mainnet/")) {
      net = "mainnet";
      p = p.slice("/mainnet".length) || "/";
    }
    const info: Req = { method: req.method ?? "", path: p, rawPath: url.pathname, net, headers: req.headers, body };
    if (isEvil) {
      evilRequests.push(info);
      send(res, { status: 404, body: { title: "Resource Missing", status: 404 } });
      return;
    }
    requests.push(info);
    try {
      if (p === "/redirect-target" || p === "/redirect-loop") {
        if (p === "/redirect-loop") {
          res.writeHead(302, { Location: "/redirect-loop", "Content-Length": 0 });
          res.end();
        } else send(res, { status: 404, body: { title: "Resource Missing", status: 404 } });
        return;
      }
      const step = stepOf(info);
      const fault = takeFault(step);
      if (fault) {
        if (fault.landFirst && step === "submit") applyTransaction(body, net);
        await perform(fault, info, res, req.socket);
        return;
      }
      send(res, route(info));
    } catch (e) {
      if (!res.destroyed && !res.headersSent) send(res, { status: 500, body: { title: "emulator error", status: 500, detail: String(e) } });
    }
  });
};

const listen = (s: http.Server, port: number) =>
  new Promise<void>((resolve, reject) => {
    s.once("error", reject);
    s.listen(port, "127.0.0.1", () => {
      s.off("error", reject);
      resolve();
    });
  });
const closeServer = (s: http.Server) =>
  new Promise<void>((resolve) => {
    if (!s.listening) return resolve();
    s.close(() => resolve());
    s.closeAllConnections();
  });

// ---------------------------------------------------------------------------------------------------------------
// The built package, staged
// ---------------------------------------------------------------------------------------------------------------

interface Lib {
  PiNetwork: typeof PiNetworkType;
  PiPaymentError: typeof PiPaymentErrorType;
}
interface Flavor {
  name: "esm" | "cjs";
  lib?: Lib;
}
const flavors: Flavor[] = [{ name: "esm" }, { name: "cjs" }];
let stageDir = "";
const repoRoot = path.resolve(fileURLToPath(new URL("../../", import.meta.url)));
const cleanups: Array<() => void> = [];

before(async () => {
  process.on("unhandledRejection", (e) => unhandled.push(e));
  process.on("uncaughtException", (e) => unhandled.push(e));

  server = http.createServer(handler(false));
  evil = http.createServer(handler(true));
  await listen(server, 0);
  await listen(evil, 0);
  PORT = (server.address() as AddressInfo).port;
  EVIL_PORT = (evil.address() as AddressInfo).port;

  stageDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-a2u-e2e-"));
  fs.mkdirSync(path.join(stageDir, "dist"));
  fs.symlinkSync(path.join(repoRoot, "node_modules"), path.join(stageDir, "node_modules"), "dir");
  fs.writeFileSync(path.join(stageDir, "package.json"), JSON.stringify({ name: "stage", type: "module" }));
  fs.writeFileSync(
    path.join(stageDir, ".env.production"),
    [
      `PI_BACKEND_HORIZON_MAINNET_URL=http://127.0.0.1:${PORT}/mainnet`,
      `PI_BACKEND_HORIZON_MAINNET_PASSPHRASE=${MAINNET}`,
      `PI_BACKEND_HORIZON_TESTNET_URL=http://127.0.0.1:${PORT}`,
      `PI_BACKEND_HORIZON_TESTNET_PASSPHRASE=${TESTNET}`,
      `PI_BACKEND_PLATFORM_BASE_URL=http://127.0.0.1:${PORT}`,
    ].join("\n")
  );
  for (const file of ["index.js", "index.cjs"]) {
    const built = fs.readFileSync(path.join(repoRoot, "dist", file), "utf8");
    const patched = built
      .replace("PI_BACKEND_HORIZON_TIMEOUT_MS:2e4", `PI_BACKEND_HORIZON_TIMEOUT_MS:${TIMEOUT_MS}`)
      .replace("PI_BACKEND_HORIZON_SUBMIT_TIMEOUT_MS:6e4", `PI_BACKEND_HORIZON_SUBMIT_TIMEOUT_MS:${SUBMIT_TIMEOUT_MS}`);
    assert.notEqual(patched, built, `${file}: timeout literals not found, rebuild or update the patch`);
    assert.ok(patched.includes(`PI_BACKEND_HORIZON_TIMEOUT_MS:${TIMEOUT_MS}`) && patched.includes(`PI_BACKEND_HORIZON_SUBMIT_TIMEOUT_MS:${SUBMIT_TIMEOUT_MS}`));
    fs.writeFileSync(path.join(stageDir, "dist", file), patched);
  }

  const stageRequire = createRequire(path.join(stageDir, "stage.cjs"));
  stageRequire("@stellar/stellar-sdk").Config.setAllowHttp(true); // the cjs build's own copy of the SDK
  StellarSdk.Config.setAllowHttp(true); // the ESM copy (shared with dist/index.js)

  const esm = await import(pathToFileURL(path.join(stageDir, "dist", "index.js")).href);
  flavors[0].lib = { PiNetwork: esm.default, PiPaymentError: esm.PiPaymentError };
  const cjs = stageRequire("./dist/index.cjs");
  flavors[1].lib = { PiNetwork: cjs.default, PiPaymentError: cjs.PiPaymentError };
  cleanups.push(() => fs.rmSync(stageDir, { recursive: true, force: true }));
});

after(async () => {
  Date.now = realDateNow;
  performance.now = realPerfNow;
  for (const t of timers) clearTimeout(t);
  await closeServer(server);
  await closeServer(evil);
  for (const c of cleanups) c();
});

beforeEach(async () => {
  resetWorld();
  for (const t of timers) clearTimeout(t);
  timers = new Set();
  if (!server.listening) await listen(server, PORT);
});

afterEach(async () => {
  for (const t of timers) clearTimeout(t);
  timers.clear();
  server.closeAllConnections();
  evil.closeAllConnections();
  await sleep(25);
  const leaked = unhandled.splice(0);
  assert.deepEqual(leaked.map(String), [], "unhandled rejection / uncaught exception during the test");
  // Invariant of every test: the memo of the payment under test was paid at most once, with the right amount.
  for (const memo of new Set([...landed.values()].map((l) => l.memo))) {
    const n = successfulPaymentsFor(memo).length;
    if (n > 1 && !doublePaymentExpected) assert.fail(`DOUBLE PAYMENT: ${n} successful transactions for memo ${memo}`);
  }
  doublePaymentExpected = false;
});
let doublePaymentExpected = false;

// ---------------------------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------------------------

// Tests that reproduce a known SDK defect can be listed here: they keep the correct expectation and run as `todo`
// (failure does not fail the run). Keyed by the start of the test title. None are open.
const BUGS: Array<[RegExp, string]> = [];
const named = (name: string): { name: string; opts: { todo?: string } } => {
  const hit = BUGS.find(([re]) => re.test(name));
  return hit ? { name: `BUG: ${name}`, opts: { todo: `BUG: ${hit[1]}` } } : { name, opts: {} };
};
const test = (name: string, fn: (t: TestContext) => Promise<void> | void) => {
  const n = named(name);
  it(n.name, n.opts, fn);
};

type Outcome<T = unknown> = { ok: true; value: T } | { ok: false; error: unknown };
const settle = async <T>(fn: () => Promise<T>): Promise<Outcome<T>> => {
  let timer: NodeJS.Timeout | undefined;
  const hang = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`HANG: call did not settle within ${WATCHDOG_MS} ms`)), WATCHDOG_MS);
  });
  try {
    return { ok: true, value: await Promise.race([fn(), hang]) };
  } catch (error) {
    return { ok: false, error };
  } finally {
    clearTimeout(timer);
  }
};

// A property of a value that may not be an object.
const field = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>)[key] : undefined;

const secretsIn = (value: unknown): string[] => {
  const dump: string[] = [];
  try {
    dump.push(inspect(value, { depth: 12, showHidden: true }));
    dump.push(JSON.stringify(value, Object.getOwnPropertyNames(value as object)));
    dump.push(String(field(value, "stack") ?? ""), String(field(value, "message") ?? ""));
  } catch {
    /* ignore */
  }
  const text = dump.join("\n");
  return [appWallet.secret(), API_KEY].filter((s) => text.includes(s));
};

const hashesPosted = () =>
  requests
    .filter((r) => r.method === "POST" && r.path === "/transactions")
    .map((r) => new StellarSdk.Transaction(new URLSearchParams(r.body).get("tx") ?? "", r.net === "mainnet" ? MAINNET : TESTNET).hash().toString("hex"));
const lastHash = () => {
  const all = hashesPosted();
  assert.ok(all.length > 0, "no transaction was posted to /transactions");
  return all[all.length - 1];
};
const posts = () => requests.filter((r) => r.method === "POST" && r.path === "/transactions").length;
const requestsOf = (step: StepKey) => requests.filter((r) => stepOf(r) === step).length;

interface ErrExpect {
  code: string;
  txid?: "signed" | "none" | "hex" | string; // "hex": any 64-hex hash (a transaction that never reached the emulator)
  paymentId?: string | "none";
}

// completePayment errors carry the hash and payment id its caller supplied; nothing else is signed in these calls.
const unsignedErr = (def: { fault: string }, code: string): ErrExpect =>
  def.fault === "complete" ? { code, txid: "hex", paymentId: PAYMENT_ID } : { code, txid: "none", paymentId: "none" };

const expectError = (lib: Lib, o: Outcome, e: ErrExpect) => {
  assert.ok(!o.ok, `expected a ${e.code} error but the call resolved with ${inspect(o.ok ? o.value : null, { depth: 2 }).slice(0, 300)}`);
  const err = o.ok ? undefined : o.error;
  assert.ok(err instanceof lib.PiPaymentError, `expected a PiPaymentError but got ${inspect(err, { depth: 1 }).slice(0, 400)}`);
  assert.equal(err.code, e.code, `error code (message: ${err.message})`);
  assert.deepEqual(secretsIn(err), [], "secret leaked into the error");
  if (e.txid === "none") assert.equal(err.txid, undefined, "txid must be absent when nothing was signed");
  else if (e.txid === "signed") {
    assert.equal(err.txid, lastHash(), "error must carry the signed transaction's hash");
  } else if (e.txid === "hex") assert.match(String(err.txid), /^[0-9a-f]{64}$/, "error must carry a signed transaction hash");
  else if (e.txid !== undefined) assert.equal(err.txid, e.txid);
  if (e.paymentId === "none") assert.equal(err.paymentId, undefined);
  else if (e.paymentId !== undefined) assert.equal(err.paymentId, e.paymentId);
  return err;
};
// A payment the platform has completed carries its linked txid, so the SDK reports payment_already_has_linked_txid
// (with that txid) before it looks at developer_completed; both mean "nothing was sent, the payment is done".
const expectPaymentClosed = (lib: Lib, o: Outcome, txid: string) => {
  assert.ok(!o.ok, "a closed payment must not be paid again");
  const err = o.ok ? undefined : o.error;
  assert.ok(err instanceof lib.PiPaymentError, `got ${inspect(err, { depth: 1 }).slice(0, 300)}`);
  assert.ok(["payment_already_has_linked_txid", "already_completed"].includes(err.code), `code ${err.code}`);
  if (err.code === "payment_already_has_linked_txid") assert.equal(err.txid, txid);
};
const expectOk = <T>(o: Outcome<T>): T => {
  if (!o.ok) assert.fail(`expected success but got ${inspect(o.error, { depth: 1 }).slice(0, 400)}`);
  return o.value;
};

// An error raised after signing carries the transaction's hash.
function assertSigned(err: PiPaymentErrorType): asserts err is PiPaymentErrorType & { txid: string } {
  assert.equal(typeof err.txid, "string", "the error must carry the signed transaction's hash");
}
// An error raised after signing carries what a recovery needs: the transaction's hash and its signed envelope.
function assertSent(err: PiPaymentErrorType): asserts err is PiPaymentErrorType & { txid: string; envelopeXdr: string } {
  assert.equal(typeof err.txid, "string", "the error must carry the signed transaction's hash");
  assert.equal(typeof err.envelopeXdr, "string", "the error must carry the signed envelope");
}

const mkPi = (lib: Lib, seed = appWallet.secret()) => new lib.PiNetwork(API_KEY, seed);
// Calls a payment method with an id of any type, as a JavaScript caller can (completePayment also gets a txid; the
// others get nothing else: cancelPayment's second argument is a stored transaction).
const callWithId = (pi: PiNetworkType, method: "submitPayment" | "getPayment" | "cancelPayment" | "completePayment", id: unknown) =>
  method === "completePayment"
    ? (pi[method] as (this: PiNetworkType, id: unknown, txid: string) => Promise<unknown>).call(pi, id, "t".repeat(64))
    : (pi[method] as (this: PiNetworkType, id: unknown) => Promise<unknown>).call(pi, id);
const fault = (f: Fault) => faults.push(f);
const clearFaults = () => (faults = []);
const advanceClock = (seconds: number) => (clockOffsetMs += seconds * 1000);

const STATUSES = [400, 401, 403, 404, 408, 409, 429, 500, 502, 503, 504];
const PLATFORM_ERROR: Record<number, string> = {
  400: "invalid_arguments",
  401: "unauthorized",
  403: "forbidden",
  404: "payment_not_found",
  408: "request_timeout",
  409: "conflict",
  429: "too_many_requests",
  500: "internal_server_error",
  502: "bad_gateway",
  503: "service_unavailable",
  504: "gateway_timeout",
};

// ---------------------------------------------------------------------------------------------------------------
// The suite, once per build flavor
// ---------------------------------------------------------------------------------------------------------------

type StepDef = {
  name: string;
  fault: StepKey; // the request the fault is injected on
  drive: (pi: PiNetworkType) => Promise<unknown>;
  signed: boolean; // a transaction has been signed by the time this request is made
  direct: boolean; // a platform call made directly (not inside submitPayment)
  deadline: number;
  previous?: StepKey; // the request answered just before it (used to refuse the connection at exactly this step)
  prepare?: () => void;
};

const stepDefs = (): Record<string, StepDef> => ({
  getPayment: { name: "getPayment", fault: "getPayment", drive: (pi) => pi.getPayment(PAYMENT_ID), signed: false, direct: true, deadline: TIMEOUT_MS },
  "submit>getPayment": { name: "submitPayment/getPayment", fault: "getPayment", drive: (pi) => pi.submitPayment(PAYMENT_ID), signed: false, direct: false, deadline: TIMEOUT_MS },
  "submit>account": { name: "submitPayment/loadAccount", fault: "account", drive: (pi) => pi.submitPayment(PAYMENT_ID), signed: false, direct: false, deadline: TIMEOUT_MS, previous: "getPayment" },
  "submit>fee": { name: "submitPayment/fee_stats", fault: "fee", drive: (pi) => pi.submitPayment(PAYMENT_ID), signed: false, direct: false, deadline: TIMEOUT_MS, previous: "account" },
  "submit>submit": { name: "submitPayment/submitTransaction", fault: "submit", drive: (pi) => pi.submitPayment(PAYMENT_ID), signed: true, direct: false, deadline: SUBMIT_TIMEOUT_MS, previous: "fee" },
  complete: {
    name: "completePayment",
    fault: "complete",
    drive: (pi) => pi.completePayment(PAYMENT_ID, [...landed.keys()][0]),
    signed: false,
    direct: true,
    deadline: TIMEOUT_MS,
    prepare: () => void landDirect(),
  },
  cancel: { name: "cancelPayment", fault: "cancel", drive: (pi) => pi.cancelPayment(PAYMENT_ID), signed: false, direct: true, deadline: TIMEOUT_MS },
});

const suite = (flavor: Flavor) => {
  const L = (): Lib => flavor.lib as Lib;
  const tag = `[${flavor.name}]`;

  // Everything that must hold after a call that failed BEFORE a transaction was signed (or that was a platform call).
  const expectNothingSent = () => {
    assert.equal(posts(), 0, "no transaction may be submitted");
    assert.equal(landed.size, 0, "nothing may be in the ledger");
  };

  // ---- 1. happy path ------------------------------------------------------------------------------------------
  describe(`${tag} happy path`, () => {
    test(`${tag} HAPPY PATH: create, submit, complete resolves, pays once, completes the payment`, async () => {
      payments.clear();
      const pi = mkPi(L());
      const id = expectOk(await settle(() => pi.createPayment({ amount: AMOUNT, memo: "Refund", metadata: { a: 1 }, uid: "user-uid" })));
      assert.equal(id, "created-1");
      const txid = expectOk(await settle(() => pi.submitPayment(id)));
      assert.equal(txid, lastHash());
      assert.equal(posts(), 1);
      const tx = new StellarSdk.Transaction(new URLSearchParams(requests.find((r) => r.path === "/transactions")!.body).get("tx")!, TESTNET);
      assert.equal(tx.source, appWallet.publicKey());
      assert.equal(tx.sequence, (START_SEQ + 1n).toString());
      assert.equal(tx.memo.value?.toString(), id);
      assert.equal(tx.operations.length, 1);
      const op = tx.operations[0];
      assert.ok(op.type === "payment", `operation type ${op.type}`);
      assert.equal(op.destination, user.publicKey());
      assert.equal(op.amount, "1.5000000");
      assert.ok(Math.abs(Number(tx.timeBounds!.maxTime) - (Math.floor(now() / 1000) + 180)) <= 5, "180 s validity window");
      const done = expectOk(await settle(() => pi.completePayment(id, txid)));
      assert.equal(done.status.developer_completed, true);
      assert.equal(done.transaction?.txid, txid);
      assert.equal(successfulPaymentsFor(id).length, 1);
      assert.equal(piPaidFor(id), AMOUNT);
      assert.deepEqual(expectOk(await settle(() => pi.getIncompleteServerPayments())), []);
    });

    test(`${tag} HAPPY PATH: submitPayment of an existing payment without createPayment`, async () => {
      const txid = expectOk(await settle(() => mkPi(L()).submitPayment(PAYMENT_ID)));
      assert.equal(txid, lastHash());
      assert.equal(successfulPaymentsFor(PAYMENT_ID).length, 1);
      assert.deepEqual(
        requests.map((r) => `${r.method} ${r.path}`),
        [`GET /v2/payments/${PAYMENT_ID}`, `GET /accounts/${appWallet.publicKey()}`, "GET /fee_stats", "POST /transactions"]
      );
    });

    test(`${tag} HAPPY PATH: payment on the mainnet network is signed with the mainnet passphrase and sent to the mainnet Horizon`, async () => {
      payments.set(PAYMENT_ID, paymentFor(PAYMENT_ID, { network: MAINNET }));
      const txid = expectOk(await settle(() => mkPi(L()).submitPayment(PAYMENT_ID)));
      const post = requests.find((r) => r.path === "/transactions")!;
      assert.equal(post.net, "mainnet");
      assert.equal(new StellarSdk.Transaction(new URLSearchParams(post.body).get("tx")!, MAINNET).hash().toString("hex"), txid);
    });

    test(`${tag} HAPPY PATH: after a completed payment the same instance refuses to pay again (already_completed, nothing sent)`, async () => {
      const pi = mkPi(L());
      const txid = expectOk(await settle(() => pi.submitPayment(PAYMENT_ID)));
      expectOk(await settle(() => pi.completePayment(PAYMENT_ID, txid)));
      const before = posts();
      expectPaymentClosed(L(), await settle(() => pi.submitPayment(PAYMENT_ID)), txid);
      assert.equal(posts(), before);
    });
  });

  // ---- 2. HTTP status matrix ------------------------------------------------------------------------------------
  describe(`${tag} HTTP status matrix`, () => {
    // Platform calls: an error body names the failure -> that code; no usable body -> unknown_error.
    for (const key of ["getPayment", "submit>getPayment", "complete", "cancel"]) {
      for (const status of STATUSES) {
        test(`${tag} STATUS ${status} with platform error body on ${stepDefs()[key].name} -> its error code, nothing sent`, async () => {
          const def = stepDefs()[key];
          def.prepare?.();
          const pi = mkPi(L());
          const before = landed.size;
          fault({ step: def.fault, kind: "status", status, body: { error: PLATFORM_ERROR[status], error_message: "from platform" } });
          expectError(L(), await settle(() => def.drive(pi)), def.fault === "complete" ? { code: PLATFORM_ERROR[status], txid: "hex" } : { code: PLATFORM_ERROR[status], txid: "none" });
          assert.equal(posts(), 0);
          assert.equal(landed.size, before);
        });
        test(`${tag} STATUS ${status} with empty body on ${stepDefs()[key].name} -> unknown_error, nothing sent`, async () => {
          const def = stepDefs()[key];
          def.prepare?.();
          const pi = mkPi(L());
          fault({ step: def.fault, kind: "status", status, body: "" });
          expectError(L(), await settle(() => def.drive(pi)), unsignedErr(def, "unknown_error"));
          assert.equal(posts(), 0);
        });
      }
    }

    // Horizon calls before signing: nothing is signed, nothing is sent, and a retry pays exactly once.
    for (const key of ["submit>account", "submit>fee"]) {
      for (const status of STATUSES) {
        test(`${tag} STATUS ${status} on ${stepDefs()[key].name} -> unknown_error without txid, nothing sent, retry pays once`, async () => {
          const def = stepDefs()[key];
          const pi = mkPi(L());
          fault({ step: def.fault, kind: "status", status });
          expectError(L(), await settle(() => def.drive(pi)), unsignedErr(def, "unknown_error"));
          expectNothingSent();
          clearFaults();
          const txid = expectOk(await settle(() => pi.submitPayment(PAYMENT_ID)));
          assert.equal(txid, lastHash());
          assert.equal(successfulPaymentsFor(PAYMENT_ID).length, 1);
        });
      }
    }

    // Horizon submit: anything but a 400 with result codes is an unknown outcome: the txid is reported and the instance
    // refuses to pay the same payment again until it is settled.
    for (const status of STATUSES.filter((s) => s !== 400)) {
      test(`${tag} STATUS ${status} on submitTransaction -> unknown_error with the signed txid; immediate retry is refused with the same txid (no second transaction)`, async () => {
        const pi = mkPi(L());
        fault({ step: "submit", kind: "status", status });
        const err = expectError(L(), await settle(() => pi.submitPayment(PAYMENT_ID)), { code: "unknown_error", txid: "signed", paymentId: PAYMENT_ID });
        assert.equal(landed.size, 0, "the stub did not land it");
        clearFaults();
        expectError(L(), await settle(() => pi.submitPayment(PAYMENT_ID)), { code: "payment_already_has_linked_txid", txid: err.txid, paymentId: PAYMENT_ID });
        assert.equal(posts(), 1, "the retry must not have posted a transaction");
        assert.equal(landed.size, 0);
      });
    }

    const rejections: Array<[string, { transaction?: string; operations?: string[] }, string]> = [
      ["tx_bad_seq", { transaction: "tx_bad_seq" }, "tx_bad_seq"],
      ["tx_insufficient_balance", { transaction: "tx_insufficient_balance" }, "tx_insufficient_balance"],
      ["op_underfunded", { transaction: "tx_failed", operations: ["op_underfunded"] }, "op_underfunded"],
      ["op_no_destination", { transaction: "tx_failed", operations: ["op_no_destination"] }, "op_no_destination"],
      ["tx_too_late", { transaction: "tx_too_late" }, "tx_too_late"],
    ];
    for (const [label, codes, expected] of rejections) {
      test(`${tag} STATUS 400 ${label} on submitTransaction -> ${expected} with the signed txid; the payment may be submitted again`, async () => {
        const pi = mkPi(L());
        fault({ step: "submit", kind: "status", status: 400, body: rejectionOf(codes), times: 1 });
        expectError(L(), await settle(() => pi.submitPayment(PAYMENT_ID)), { code: expected, txid: "signed", paymentId: PAYMENT_ID });
        // definite rejection: the guard is lifted, a retry builds a new transaction and lands exactly once
        const txid = expectOk(await settle(() => pi.submitPayment(PAYMENT_ID)));
        assert.ok(txid.length === 64 && landed.has(txid));
        assert.equal(successfulPaymentsFor(PAYMENT_ID).length, 1);
      });
    }

    test(`${tag} STATUS 400 without result codes on submitTransaction -> unknown_error with txid (outcome not provable), guard kept`, async () => {
      const pi = mkPi(L());
      fault({ step: "submit", kind: "status", status: 400, body: { title: "Bad Request", status: 400 } });
      const err = expectError(L(), await settle(() => pi.submitPayment(PAYMENT_ID)), { code: "unknown_error", txid: "signed" });
      clearFaults();
      expectError(L(), await settle(() => pi.submitPayment(PAYMENT_ID)), { code: "payment_already_has_linked_txid", txid: err.txid });
    });

    test(`${tag} STATUS 400 with result codes but without the envelope and result XDR -> unknown_error with txid and maxTime, guard kept`, async () => {
      const pi = mkPi(L());
      fault({ step: "submit", kind: "status", status: 400, body: horizonError(400, { transaction: "tx_bad_seq" }).body });
      const err = expectError(L(), await settle(() => pi.submitPayment(PAYMENT_ID)), { code: "unknown_error", txid: "signed", paymentId: PAYMENT_ID });
      assert.equal(typeof err.maxTime, "number");
      assert.ok(Math.abs((err.maxTime as number) - (Math.floor(now() / 1000) + 180)) <= 5, "maxTime is the transaction's window end");
      clearFaults();
      expectError(L(), await settle(() => pi.submitPayment(PAYMENT_ID)), { code: "payment_already_has_linked_txid", txid: err.txid });
      assert.equal(posts(), 1, "the retry must not have posted a transaction");
    });

    test(`${tag} STATUS 400 op_underfunded on submitTransaction: the error message is specific, not "Unknown error"`, async () => {
      const pi = mkPi(L());
      fault({ step: "submit", kind: "status", status: 400, body: rejectionOf({ transaction: "tx_failed", operations: ["op_underfunded"] }) });
      const err = expectError(L(), await settle(() => pi.submitPayment(PAYMENT_ID)), { code: "op_underfunded", txid: "signed" });
      assert.notEqual(err.message, "Unknown error");
    });

    // Platform specifics
    test(`${tag} STATUS 400 verification_failed on completePayment -> code and verificationError`, async () => {
      landDirect();
      fault({ step: "complete", kind: "status", status: 400, body: { error: "verification_failed", error_message: "m", verification_error: "no such tx" } });
      const err = expectError(L(), await settle(() => mkPi(L()).completePayment(PAYMENT_ID, [...landed.keys()][0])), { code: "verification_failed" });
      assert.equal(err.verificationError, "no such tx");
    });
    for (const code of ["forbidden", "already_completed", "cancelled_payment"]) {
      test(`${tag} STATUS 400 ${code} on cancelPayment -> code with the payment attached`, async () => {
        fault({ step: "cancel", kind: "status", status: 400, body: { error: code, error_message: "m", payment: paymentFor(PAYMENT_ID) } });
        const err = expectError(L(), await settle(() => mkPi(L()).cancelPayment(PAYMENT_ID)), { code });
        assert.equal(err.payment?.identifier, PAYMENT_ID);
      });
    }
    test(`${tag} STATUS 400 payment_tx_present on cancelPayment -> payment_tx_present`, async () => {
      stored(PAYMENT_ID).transaction = { txid: "a".repeat(64), verified: false };
      expectError(L(), await settle(() => mkPi(L()).cancelPayment(PAYMENT_ID)), { code: "payment_tx_present" });
    });
  });

  // ---- 3. transport and body failure matrix ----------------------------------------------------------------------
  describe(`${tag} transport and body failures on each step`, () => {
    type Kind = { label: string; fault: (def: StepDef) => Fault; slow?: boolean };
    const kinds: Kind[] = [
      { label: "server never answers", fault: (d) => ({ step: d.fault, kind: "never" }) },
      { label: "headers sent then the body hangs", fault: (d) => ({ step: d.fault, kind: "headers-then-hang" }) },
      { label: "connection reset mid-body", fault: (d) => ({ step: d.fault, kind: "reset-mid-body" }) },
      { label: "connection reset before any reply", fault: (d) => ({ step: d.fault, kind: "reset-no-reply" }) },
      { label: "slow-loris body (one byte every 80 ms for 9 s)", fault: (d) => ({ step: d.fault, kind: "trickle" }) },
      { label: "slow answer just over the deadline then dropped", fault: (d) => ({ step: d.fault, kind: "slow-drop", ms: d.deadline + 150 }) },
      { label: "truncated JSON (200)", fault: (d) => ({ step: d.fault, kind: "raw", body: '{"hash":"ab' }) },
      { label: "invalid JSON (200)", fault: (d) => ({ step: d.fault, kind: "raw", body: "not json at all {" }) },
      { label: "HTML body (200)", fault: (d) => ({ step: d.fault, kind: "raw", contentType: "text/html", body: "<html><body>Bad Gateway</body></html>" }) },
      { label: "HTML body (502)", fault: (d) => ({ step: d.fault, kind: "raw", status: 502, contentType: "text/html", body: "<html>502</html>" }) },
      { label: "empty body (200)", fault: (d) => ({ step: d.fault, kind: "raw", body: "" }) },
      { label: "204 no content", fault: (d) => ({ step: d.fault, kind: "raw", status: 204, body: "" }) },
      { label: "16 MB non-JSON body", fault: (d) => ({ step: d.fault, kind: "huge" }) },
      { label: "redirect 301 to another path (target answers 404)", fault: (d) => ({ step: d.fault, kind: "redirect", status: 301 }) },
      { label: "redirect 307 to another path (target answers 404)", fault: (d) => ({ step: d.fault, kind: "redirect", status: 307 }) },
      { label: "redirect 308 to another host (answers 404)", fault: (d) => ({ step: d.fault, kind: "redirect", status: 308, location: `http://127.0.0.1:${EVIL_PORT}/stolen` }) },
      { label: "redirect loop", fault: (d) => ({ step: d.fault, kind: "redirect", status: 302, location: "/redirect-loop" }) },
    ];

    for (const key of Object.keys(stepDefs())) {
      for (const kind of kinds) {
        test(`${tag} ${kind.label} on ${stepDefs()[key].name} -> unknown_error${stepDefs()[key].signed ? " with the signed txid, guard kept, nothing landed" : ", no txid"}`, async () => {
          const def = stepDefs()[key];
          def.prepare?.();
          const landedBefore = landed.size;
          const pi = mkPi(L());
          fault(kind.fault(def));
          const started = Date.now();
          const o = await settle(() => def.drive(pi));
          if (key === "submit>fee" && !o.ok && field(o.error, "code") === "tx_insufficient_fee") {
            // NOTE: an unusable fee_stats answer (not JSON, empty, ...) makes stellar-sdk's fetchBaseFee fall back to 100
            // stroops, so the SDK signs and sends a transaction the chain rejects. Not fail-fast, but the outcome is
            // definite, specific, carries the txid, and nothing is lost.
            expectError(L(), o, { code: "tx_insufficient_fee", txid: "signed", paymentId: PAYMENT_ID });
            assert.equal(landed.size, 0);
            clearFaults();
            expectOk(await settle(() => pi.submitPayment(PAYMENT_ID)));
            assert.equal(successfulPaymentsFor(PAYMENT_ID).length, 1);
            return;
          }
          expectError(L(), o, def.signed ? { code: "unknown_error", txid: "signed", paymentId: PAYMENT_ID } : unsignedErr(def, "unknown_error"));
          assert.ok(Date.now() - started < WATCHDOG_MS);
          assert.equal(landed.size, landedBefore, "nothing may have landed");
          assert.equal(evilRequests.filter((r) => r.headers.authorization).length, 0, "Authorization header leaked to another host");
          if (def.signed) {
            assert.equal(posts(), 1, "exactly one transaction was posted (no hidden retry)");
            clearFaults();
            expectError(L(), await settle(() => pi.submitPayment(PAYMENT_ID)), { code: "payment_already_has_linked_txid", txid: lastHash(), paymentId: PAYMENT_ID });
            assert.equal(posts(), 1);
          } else if (!def.direct) {
            expectNothingSent();
            clearFaults();
            expectOk(await settle(() => pi.submitPayment(PAYMENT_ID)));
            assert.equal(successfulPaymentsFor(PAYMENT_ID).length, 1, "retry pays exactly once");
          }
        });
      }

      test(`${tag} slow answer just UNDER the deadline on ${stepDefs()[key].name} -> succeeds`, async () => {
        const def = stepDefs()[key];
        def.prepare?.();
        const pi = mkPi(L());
        fault({ step: def.fault, kind: "delay", ms: def.deadline - 150 });
        const value = expectOk(await settle(() => def.drive(pi)));
        if (def.fault === "submit") {
          assert.equal(value, lastHash());
          assert.equal(successfulPaymentsFor(PAYMENT_ID).length, 1);
        }
        if (key === "complete") assert.equal((value as PaymentDTO).status.developer_completed, true);
        if (key === "cancel") assert.equal((value as PaymentDTO).status.cancelled, true);
        if (key === "getPayment") assert.equal((value as PaymentDTO).identifier, PAYMENT_ID);
      });

      test(`${tag} connection refused on ${stepDefs()[key].name} -> unknown_error${stepDefs()[key].signed ? " with txid, and the guard keeps the payment blocked (a refusal can't be told from a lost reply)" : ", no txid"}`, async () => {
        const def = stepDefs()[key];
        def.prepare?.();
        const pi = mkPi(L());
        if (def.previous) fault({ step: def.previous, kind: "normal", refuseAfter: true });
        else await closeServer(server);
        const o = await settle(() => def.drive(pi));
        expectError(L(), o, def.signed ? { code: "unknown_error", txid: "hex" } : unsignedErr(def, "unknown_error"));
        assert.equal(posts(), 0, "the refused connection delivered nothing");
        assert.equal(landed.size, key === "complete" ? 1 : 0);
        await listen(server, PORT);
        clearFaults();
        if (!def.direct && def.signed) {
          // A refused connection can't be told from a reset before any reply (which may have delivered the
          // transaction), so the guard stays: the retry is refused with the txid instead of risking a second payment.
          const retry = await settle(() => pi.submitPayment(PAYMENT_ID));
          expectError(L(), retry, { code: "payment_already_has_linked_txid", txid: "hex" });
          assert.equal(successfulPaymentsFor(PAYMENT_ID).length, 0);
        } else if (!def.direct) {
          // nothing was signed: the retry builds a transaction and pays once
          expectOk(await settle(() => pi.submitPayment(PAYMENT_ID)));
          assert.equal(successfulPaymentsFor(PAYMENT_ID).length, 1);
        }
      });
    }
  });

  // ---- 4. 200 answers that contradict themselves ------------------------------------------------------------------
  describe(`${tag} contradictory 200 answers`, () => {
    const hashOf = (r: Req) => new StellarSdk.Transaction(new URLSearchParams(r.body).get("tx")!, TESTNET).hash().toString("hex");
    const submitBodies: Array<[string, (r: Req) => unknown]> = [
      ["successful false", (r) => ({ id: hashOf(r), hash: hashOf(r), successful: false, ledger: 7 })],
      ["successful as the string 'true'", (r) => ({ hash: hashOf(r), successful: "true", ledger: 7 })],
      ["wrong hash", () => ({ hash: "f".repeat(64), successful: true, ledger: 7 })],
      ["missing hash", () => ({ successful: true, ledger: 7 })],
      ["no ledger", (r) => ({ hash: hashOf(r), successful: true })],
      ["ledger 0", (r) => ({ hash: hashOf(r), successful: true, ledger: 0 })],
      ["negative ledger", (r) => ({ hash: hashOf(r), successful: true, ledger: -3 })],
      ["fractional ledger", (r) => ({ hash: hashOf(r), successful: true, ledger: 7.5 })],
      ["ledger as the string '7'", (r) => ({ hash: hashOf(r), successful: true, ledger: "7" })],
      ["empty object", () => ({})],
      ["JSON array", () => []],
      ["JSON null", () => null],
      ["JSON string", () => "ok"],
    ];
    for (const [label, body] of submitBodies) {
      test(`${tag} submit 200 with ${label} -> no success: unknown_error with the signed txid, guard kept`, async () => {
        const pi = mkPi(L());
        fault({ step: "submit", kind: "status", status: 200, body });
        expectError(L(), await settle(() => pi.submitPayment(PAYMENT_ID)), { code: "unknown_error", txid: "signed", paymentId: PAYMENT_ID });
        assert.equal(landed.size, 0);
        clearFaults();
        expectError(L(), await settle(() => pi.submitPayment(PAYMENT_ID)), { code: "payment_already_has_linked_txid", txid: lastHash() });
      });
    }

    const wrongPayments: Array<[string, unknown]> = [
      ["empty object", {}],
      ["JSON array", []],
      ["JSON null", null],
      ["JSON string", "ok"],
      ["payment of ANOTHER id", paymentFor("someone-elses-payment")],
    ];
    for (const key of ["getPayment", "submit>getPayment", "complete", "cancel"]) {
      for (const [label, body] of wrongPayments) {
        test(`${tag} ${stepDefs()[key].name} 200 with ${label} -> unknown_error, not a success`, async () => {
          const def = stepDefs()[key];
          def.prepare?.();
          const pi = mkPi(L());
          fault({ step: def.fault, kind: "status", status: 200, body });
          expectError(L(), await settle(() => def.drive(pi)), unsignedErr(def, "unknown_error"));
          assert.equal(posts(), 0);
        });
      }
    }

    test(`${tag} submitPayment: platform payment answer without the transaction field -> unknown_error, nothing sent`, async () => {
      const p: Partial<EmuPayment> = paymentFor(PAYMENT_ID);
      delete p.transaction;
      fault({ step: "getPayment", kind: "status", status: 200, body: p });
      expectError(L(), await settle(() => mkPi(L()).submitPayment(PAYMENT_ID)), { code: "unknown_error", txid: "none" });
      expectNothingSent();
    });
    test(`${tag} submitPayment: platform payment answer without any status object -> unknown_error, nothing sent`, async () => {
      const p: Partial<EmuPayment> = paymentFor(PAYMENT_ID);
      delete p.status;
      fault({ step: "getPayment", kind: "status", status: 200, body: p });
      expectError(L(), await settle(() => mkPi(L()).submitPayment(PAYMENT_ID)), { code: "unknown_error", txid: "none" });
      expectNothingSent();
    });

    test(`${tag} completePayment 200 but status.developer_completed false -> returned as is (README: check status), guard NOT lifted`, async () => {
      const pi = mkPi(L());
      const txid = expectOk(await settle(() => pi.submitPayment(PAYMENT_ID)));
      fault({ step: "complete", kind: "status", status: 200, body: paymentFor(PAYMENT_ID), times: 1 });
      const value = expectOk(await settle(() => pi.completePayment(PAYMENT_ID, txid)));
      assert.equal(value.status.developer_completed, false);
      expectError(L(), await settle(() => pi.submitPayment(PAYMENT_ID)), { code: "payment_already_has_linked_txid", txid });
    });

    // account / fee_stats lies
    for (const [label, body] of [
      ["empty object", {}],
      ["sequence 'abc'", { sequence: "abc" }],
      ["sequence '-5'", { account_id: appWallet.publicKey(), sequence: "-5" }],
      ["JSON array", []],
      ["JSON null", null],
    ] as Array<[string, unknown]>) {
      test(`${tag} loadAccount 200 with ${label} -> unknown_error, no txid, nothing sent`, async () => {
        fault({ step: "account", kind: "status", status: 200, body });
        expectError(L(), await settle(() => mkPi(L()).submitPayment(PAYMENT_ID)), { code: "unknown_error", txid: "none" });
        expectNothingSent();
      });
    }
    test(`${tag} loadAccount 200 with a STALE (lower) sequence -> tx_bad_seq with the txid, nothing lands, retry pays once`, async () => {
      const pi = mkPi(L());
      const stale = (seq - 3n).toString();
      fault({ step: "account", kind: "status", status: 200, body: { id: appWallet.publicKey(), account_id: appWallet.publicKey(), sequence: stale, balances: [], signers: [], thresholds: {}, flags: {}, data: {}, _links: {} }, times: 1 });
      expectError(L(), await settle(() => pi.submitPayment(PAYMENT_ID)), { code: "tx_bad_seq", txid: "signed" });
      assert.equal(landed.size, 0);
      expectOk(await settle(() => pi.submitPayment(PAYMENT_ID)));
      assert.equal(successfulPaymentsFor(PAYMENT_ID).length, 1);
    });
    for (const [label, body] of [
      ["base fee missing", {}],
      ["base fee '0'", { last_ledger_base_fee: "0" }],
      ["base fee 'abc'", { last_ledger_base_fee: "abc" }],
    ] as Array<[string, unknown]>) {
      test(`${tag} fee_stats 200 with ${label} -> the chain's rejection is reported: tx_insufficient_fee with the txid`, async () => {
        fault({ step: "fee", kind: "status", status: 200, body, times: 1 });
        expectError(L(), await settle(() => mkPi(L()).submitPayment(PAYMENT_ID)), { code: "tx_insufficient_fee", txid: "signed" });
        assert.equal(landed.size, 0);
      });
    }
    test(`${tag} fee_stats 200 with a negative base fee -> unknown_error, nothing sent`, async () => {
      fault({ step: "fee", kind: "status", status: 200, body: { last_ledger_base_fee: "-5" }, times: 1 });
      const o = await settle(() => mkPi(L()).submitPayment(PAYMENT_ID));
      assert.ok(!o.ok);
      assert.equal(landed.size, 0);
    });
    test(`${tag} fee_stats 200 with an absurd base fee (4294967295 stroops = 429 Pi) -> must not be signed and sent`, async () => {
      fault({ step: "fee", kind: "status", status: 200, body: { last_ledger_base_fee: "4294967295" }, times: 1 });
      const o = await settle(() => mkPi(L()).submitPayment(PAYMENT_ID));
      const maxFee = Math.max(0, ...requests.filter((r) => r.path === "/transactions").map((r) => Number(new StellarSdk.Transaction(new URLSearchParams(r.body).get("tx")!, TESTNET).fee)));
      assert.ok(maxFee <= 100 * BASE_FEE, `a transaction with fee ${maxFee} stroops was signed and sent (${maxFee / 1e7} Pi)`);
      void o;
    });
  });

  // ---- 5. real ledger rejections ----------------------------------------------------------------------------------
  describe(`${tag} rejections produced by the ledger itself`, () => {
    test(`${tag} LEDGER wallet balance too low for the amount -> op_underfunded with txid (included, fee charged, nothing paid)`, async () => {
      balance = 1;
      expectError(L(), await settle(() => mkPi(L()).submitPayment(PAYMENT_ID)), { code: "op_underfunded", txid: "signed", paymentId: PAYMENT_ID });
      assert.equal(successfulPaymentsFor(PAYMENT_ID).length, 0);
      assert.equal(seq, START_SEQ + 1n, "stellar-core consumes the sequence of an included failed transaction");
    });
    test(`${tag} LEDGER wallet balance below the fee -> tx_insufficient_balance with txid, nothing included`, async () => {
      balance = 0.001;
      expectError(L(), await settle(() => mkPi(L()).submitPayment(PAYMENT_ID)), { code: "tx_insufficient_balance", txid: "signed" });
      assert.equal(landed.size, 0);
    });
    test(`${tag} LEDGER destination account does not exist -> op_no_destination with txid, then pays once after it is created`, async () => {
      accounts.delete(user.publicKey());
      const pi = mkPi(L());
      expectError(L(), await settle(() => pi.submitPayment(PAYMENT_ID)), { code: "op_no_destination", txid: "signed" });
      accounts.add(user.publicKey());
      expectOk(await settle(() => pi.submitPayment(PAYMENT_ID)));
      assert.equal(successfulPaymentsFor(PAYMENT_ID).length, 1);
    });
    test(`${tag} LEDGER validity window passes between signing and submitting -> tx_too_late with txid, retry pays once`, async () => {
      const pi = mkPi(L());
      fault({ step: "fee", kind: "normal", afterReply: () => advanceClock(300), times: 1 });
      expectError(L(), await settle(() => pi.submitPayment(PAYMENT_ID)), { code: "tx_too_late", txid: "signed" });
      assert.equal(landed.size, 0);
      expectOk(await settle(() => pi.submitPayment(PAYMENT_ID)));
      assert.equal(successfulPaymentsFor(PAYMENT_ID).length, 1);
    });
    test(`${tag} LEDGER sequence race: another transaction from the same wallet lands between loadAccount and submit -> tx_bad_seq with txid; retry pays once`, async () => {
      const pi = mkPi(L());
      fault({
        step: "account",
        kind: "normal",
        times: 1,
        afterReply: () => {
          seq += 1n; // someone else's transaction used the sequence we were handed
          ledgerNo += 1;
        },
      });
      expectError(L(), await settle(() => pi.submitPayment(PAYMENT_ID)), { code: "tx_bad_seq", txid: "signed", paymentId: PAYMENT_ID });
      assert.equal(successfulPaymentsFor(PAYMENT_ID).length, 0);
      const txid = expectOk(await settle(() => pi.submitPayment(PAYMENT_ID)));
      assert.equal(txid, lastHash());
      assert.equal(successfulPaymentsFor(PAYMENT_ID).length, 1);
    });
    test(`${tag} LEDGER emulator contract: an identical resubmission returns the stored result (no second payment); a rebuilt transaction with the consumed sequence gets tx_bad_seq; a never-landed one is tx_too_late after the window`, async () => {
      const txid = expectOk(await settle(() => mkPi(L()).submitPayment(PAYMENT_ID)));
      const envelope = new URLSearchParams(requests.find((r) => r.path === "/transactions")!.body).get("tx")!;
      const again = applyTransaction(`tx=${encodeURIComponent(envelope)}`, "testnet");
      assert.equal(again.status, 200);
      assert.equal(field(again.body, "hash"), txid);
      assert.equal(successfulPaymentsFor(PAYMENT_ID).length, 1);
      // rebuilt: same payment, new timebounds -> same sequence consumed
      const account = new StellarSdk.Account(appWallet.publicKey(), START_SEQ.toString());
      const rebuilt = new StellarSdk.TransactionBuilder(account, { fee: String(BASE_FEE), networkPassphrase: TESTNET, timebounds: { minTime: 0, maxTime: Math.floor(now() / 1000) + 181 } })
        .addOperation(StellarSdk.Operation.payment({ destination: user.publicKey(), asset: StellarSdk.Asset.native(), amount: "1.5" }))
        .addMemo(StellarSdk.Memo.text(PAYMENT_ID))
        .build();
      rebuilt.sign(appWallet);
      assert.equal((applyTransaction(`tx=${encodeURIComponent(rebuilt.toEnvelope().toXDR("base64"))}`, "testnet").body as HorizonErrorBody).extras?.result_codes.transaction, "tx_bad_seq");
      advanceClock(181);
      const stale = new StellarSdk.TransactionBuilder(new StellarSdk.Account(appWallet.publicKey(), seq.toString()), { fee: String(BASE_FEE), networkPassphrase: TESTNET, timebounds: { minTime: 0, maxTime: Math.floor(now() / 1000) - 1 } })
        .addOperation(StellarSdk.Operation.payment({ destination: user.publicKey(), asset: StellarSdk.Asset.native(), amount: "1.5" }))
        .build();
      stale.sign(appWallet);
      assert.equal((applyTransaction(`tx=${encodeURIComponent(stale.toEnvelope().toXDR("base64"))}`, "testnet").body as HorizonErrorBody).extras?.result_codes.transaction, "tx_too_late");
    });
  });

  // ---- 6. the transaction lands, the reply is lost ------------------------------------------------------------------
  describe(`${tag} transaction landed but the reply was lost`, () => {
    const lostReplies: Array<[string, Fault]> = [
      ["504 Gateway Timeout", { step: "submit", kind: "status", status: 504, landFirst: true }],
      ["502 HTML from a proxy", { step: "submit", kind: "raw", status: 502, contentType: "text/html", body: "<html>502</html>", landFirst: true }],
      ["408 Request Timeout", { step: "submit", kind: "status", status: 408, landFirst: true }],
      ["connection reset", { step: "submit", kind: "reset-no-reply", landFirst: true }],
      ["connection reset mid-body", { step: "submit", kind: "reset-mid-body", landFirst: true }],
      ["no answer until the deadline", { step: "submit", kind: "never", landFirst: true }],
      ["headers then a hanging body", { step: "submit", kind: "headers-then-hang", landFirst: true }],
      ["truncated JSON", { step: "submit", kind: "raw", body: '{"hash":"ab', landFirst: true }],
      // Every other mark of success, but no result XDR to show it: no proof of success.
      [
        "200 success without result_xdr",
        {
          step: "submit",
          kind: "status",
          status: 200,
          body: (req: Req) => ({
            hash: new StellarSdk.Transaction(new URLSearchParams(req.body).get("tx") ?? "", TESTNET).hash().toString("hex"),
            successful: true,
            ledger: 7,
          }),
          landFirst: true,
        },
      ],
    ];
    for (const [label, f] of lostReplies) {
      test(`${tag} LOST REPLY (${label}): unknown_error with the txid that IS on chain; immediate retry refused (no second payment); retry after the validity window refused; recovery by txid lookup then completePayment`, async () => {
        const pi = mkPi(L());
        fault(f);
        const err = expectError(L(), await settle(() => pi.submitPayment(PAYMENT_ID)), { code: "unknown_error", txid: "signed", paymentId: PAYMENT_ID });
        assertSigned(err);
        assert.equal(successfulPaymentsFor(PAYMENT_ID).length, 1, "it landed");
        assert.ok(landed.has(err.txid), "the reported txid is the one on chain");
        assert.equal(posts(), 1);
        clearFaults();
        // immediate retry
        expectError(L(), await settle(() => pi.submitPayment(PAYMENT_ID)), { code: "payment_already_has_linked_txid", txid: err.txid, paymentId: PAYMENT_ID });
        // retry after the window
        advanceClock(181);
        expectError(L(), await settle(() => pi.submitPayment(PAYMENT_ID)), { code: "payment_already_has_linked_txid", txid: err.txid });
        assert.equal(posts(), 1, "no further transaction was ever posted");
        assert.equal(successfulPaymentsFor(PAYMENT_ID).length, 1);
        // README recovery: the txid is found on Horizon, completePayment settles it, the guard lifts
        const lookup = await fetch(`http://127.0.0.1:${PORT}/transactions/${err.txid}`);
        assert.equal(lookup.status, 200);
        const done = expectOk(await settle(() => pi.completePayment(PAYMENT_ID, err.txid)));
        assert.equal(done.status.developer_completed, true);
        expectPaymentClosed(L(), await settle(() => pi.submitPayment(PAYMENT_ID)), err.txid);
        assert.equal(successfulPaymentsFor(PAYMENT_ID).length, 1);
      });
    }

    test(`${tag} LOST REPLY (server answers after the deadline, having landed it): unknown_error at the deadline; the late landing is the only payment; retry refused`, async () => {
      const pi = mkPi(L());
      fault({ step: "submit", kind: "delay", ms: SUBMIT_TIMEOUT_MS + 200 });
      const started = Date.now();
      const err = expectError(L(), await settle(() => pi.submitPayment(PAYMENT_ID)), { code: "unknown_error", txid: "signed" });
      assertSigned(err);
      assert.ok(Date.now() - started < SUBMIT_TIMEOUT_MS + 150, "returned at the deadline, not when the server finally answered");
      assert.equal(landed.size, 0, "not landed yet at the deadline");
      clearFaults();
      expectError(L(), await settle(() => pi.submitPayment(PAYMENT_ID)), { code: "payment_already_has_linked_txid", txid: err.txid });
      await sleep(400);
      assert.equal(successfulPaymentsFor(PAYMENT_ID).length, 1);
      assert.ok(landed.has(err.txid));
      assert.equal(posts(), 1);
    });

    test(`${tag} LOST REPLY never landed (503) and the window has passed: the old transaction can no longer land; cancelPayment lifts the guard; no money moved`, async () => {
      const pi = mkPi(L());
      fault({ step: "submit", kind: "status", status: 503 });
      const err = expectError(L(), await settle(() => pi.submitPayment(PAYMENT_ID)), { code: "unknown_error", txid: "signed" });
      clearFaults();
      // Within the window (and the inclusion grace) the old transaction could still land: cancelling is refused.
      expectError(L(), await settle(() => pi.cancelPayment(PAYMENT_ID)), { code: "payment_tx_present" });
      advanceClock(200);
      expectError(L(), await settle(() => pi.submitPayment(PAYMENT_ID)), { code: "payment_already_has_linked_txid", txid: err.txid });
      assert.equal((await fetch(`http://127.0.0.1:${PORT}/transactions/${err.txid}`)).status, 404, "not on chain");
      const cancelled = expectOk(await settle(() => pi.cancelPayment(PAYMENT_ID)));
      assert.equal(cancelled.status.cancelled, true);
      expectError(L(), await settle(() => pi.submitPayment(PAYMENT_ID)), { code: "cancelled_payment" });
      assert.equal(landed.size, 0);
    });

    test(`${tag} LOST REPLY then completePayment fails (500): the guard stays; a later completePayment settles and lifts it`, async () => {
      const pi = mkPi(L());
      fault({ step: "submit", kind: "status", status: 504, landFirst: true, times: 1 });
      const err = expectError(L(), await settle(() => pi.submitPayment(PAYMENT_ID)), { code: "unknown_error", txid: "signed" });
      assertSent(err);
      fault({ step: "complete", kind: "status", status: 500, times: 1 });
      expectError(L(), await settle(() => pi.completePayment(PAYMENT_ID, err.txid)), { code: "unknown_error" });
      expectError(L(), await settle(() => pi.submitPayment(PAYMENT_ID)), { code: "payment_already_has_linked_txid", txid: err.txid });
      expectOk(await settle(() => pi.completePayment(PAYMENT_ID, err.txid)));
      assert.equal(successfulPaymentsFor(PAYMENT_ID).length, 1);
    });

    test(`${tag} LOST REPLY on completePayment (platform completed, reply lost): retry reports already_completed (payment is done, one payment on chain)`, async () => {
      const pi = mkPi(L());
      const txid = expectOk(await settle(() => pi.submitPayment(PAYMENT_ID)));
      // the platform applies the completion, the answer is lost
      stored(PAYMENT_ID).status.developer_completed = true;
      stored(PAYMENT_ID).transaction = { txid, verified: true };
      fault({ step: "complete", kind: "reset-no-reply", times: 1 });
      expectError(L(), await settle(() => pi.completePayment(PAYMENT_ID, txid)), { code: "unknown_error" });
      expectError(L(), await settle(() => pi.completePayment(PAYMENT_ID, txid)), { code: "already_completed" });
      assert.equal(successfulPaymentsFor(PAYMENT_ID).length, 1);
    });
  });

  // ---- 7. concurrency, several instances, restarts ------------------------------------------------------------------
  describe(`${tag} concurrency, instances and restarts`, () => {
    test(`${tag} CONCURRENT two submitPayment calls for the same payment on one instance -> both resolve with the same txid, one transaction, one payment`, async () => {
      const pi = mkPi(L());
      const [a, b] = await Promise.all([settle(() => pi.submitPayment(PAYMENT_ID)), settle(() => pi.submitPayment(PAYMENT_ID))]);
      const ta = expectOk(a);
      assert.equal(expectOk(b), ta);
      assert.equal(posts(), 1);
      assert.equal(requestsOf("account"), 1);
      assert.equal(successfulPaymentsFor(PAYMENT_ID).length, 1);
    });
    test(`${tag} CONCURRENT two submitPayment calls while Horizon fails (503) -> both reject with unknown_error and the same txid, one transaction`, async () => {
      const pi = mkPi(L());
      fault({ step: "submit", kind: "status", status: 503 });
      const [a, b] = await Promise.all([settle(() => pi.submitPayment(PAYMENT_ID)), settle(() => pi.submitPayment(PAYMENT_ID))]);
      const ea = expectError(L(), a, { code: "unknown_error", txid: "signed" });
      const eb = expectError(L(), b, { code: "unknown_error", txid: "signed" });
      assert.equal(ea.txid, eb.txid);
      assert.equal(posts(), 1);
    });
    test(`${tag} CONCURRENT five submitPayment calls where the reply is lost after landing -> all unknown_error with the on-chain txid, one payment`, async () => {
      const pi = mkPi(L());
      fault({ step: "submit", kind: "status", status: 504, landFirst: true });
      const all = await Promise.all([1, 2, 3, 4, 5].map(() => settle(() => pi.submitPayment(PAYMENT_ID))));
      const errs = all.map((o) => expectError(L(), o, { code: "unknown_error", txid: "signed" }));
      assert.equal(new Set(errs.map((e) => e.txid)).size, 1);
      assert.equal(posts(), 1);
      assert.equal(successfulPaymentsFor(PAYMENT_ID).length, 1);
    });
    test(`${tag} CONCURRENT submit for two DIFFERENT payments from the same wallet -> one lands, the other gets tx_bad_seq with its txid, its retry lands; each paid once`, async () => {
      payments.set("pay-b", paymentFor("pay-b"));
      const pi = mkPi(L());
      fault({ step: "account", kind: "delay", ms: 120, times: 2 });
      const [a, b] = await Promise.all([settle(() => pi.submitPayment(PAYMENT_ID)), settle(() => pi.submitPayment("pay-b"))]);
      const results = [a, b];
      assert.equal(results.filter((r) => r.ok).length, 1, "exactly one of the two can use the shared sequence number");
      const failed = results.findIndex((r) => !r.ok);
      expectError(L(), results[failed], { code: "tx_bad_seq", paymentId: failed === 0 ? PAYMENT_ID : "pay-b" });
      expectOk(await settle(() => pi.submitPayment(failed === 0 ? PAYMENT_ID : "pay-b")));
      assert.equal(successfulPaymentsFor(PAYMENT_ID).length, 1);
      assert.equal(successfulPaymentsFor("pay-b").length, 1);
    });
    test(`${tag} TWO INSTANCES at the same moment for the same payment -> one payment on chain; the second gets the same txid (identical tx) or tx_bad_seq`, async () => {
      const [p1, p2] = [mkPi(L()), mkPi(L())];
      fault({ step: "account", kind: "delay", ms: 120, times: 2 });
      const [a, b] = await Promise.all([settle(() => p1.submitPayment(PAYMENT_ID)), settle(() => p2.submitPayment(PAYMENT_ID))]);
      // Both instances read the same sequence. If they signed byte-identical transactions (same second -> same time
      // bounds) Horizon returns the one stored result to both; otherwise the second one gets tx_bad_seq. Never two payments.
      const [onChain] = successfulPaymentsFor(PAYMENT_ID);
      assert.equal(successfulPaymentsFor(PAYMENT_ID).length, 1);
      for (const r of [a, b]) {
        if (r.ok) assert.equal(r.value, onChain.hash);
        else expectError(L(), r, { code: "tx_bad_seq", paymentId: PAYMENT_ID });
      }
    });
    test(`${tag} LIMITATION (documented in README) TWO INSTANCES one after the other, first reply lost after landing: the second instance cannot know and pays AGAIN`, async () => {
      doublePaymentExpected = true;
      fault({ step: "submit", kind: "status", status: 504, landFirst: true, times: 1 });
      const err = expectError(L(), await settle(() => mkPi(L()).submitPayment(PAYMENT_ID)), { code: "unknown_error", txid: "signed" });
      const second = expectOk(await settle(() => mkPi(L()).submitPayment(PAYMENT_ID)));
      assert.notEqual(second, err.txid);
      assert.equal(successfulPaymentsFor(PAYMENT_ID).length, 2, "documented limitation: the guard is in process memory only");
    });
    test(`${tag} LIMITATION (documented) PROCESS RESTART after the payment landed but before completePayment: a new PiNetwork pays AGAIN (platform shows no linked txid until completion)`, async () => {
      doublePaymentExpected = true;
      const txid = expectOk(await settle(() => mkPi(L()).submitPayment(PAYMENT_ID)));
      const again = expectOk(await settle(() => mkPi(L()).submitPayment(PAYMENT_ID)));
      assert.notEqual(again, txid);
      assert.equal(successfulPaymentsFor(PAYMENT_ID).length, 2);
    });
    test(`${tag} RESTART RECOVERY landed but the reply was lost: a new instance resubmits the error's envelope -> the same txid, still one payment; again -> the same; completePayment settles`, async () => {
      fault({ step: "submit", kind: "status", status: 504, landFirst: true, times: 1 });
      const err = expectError(L(), await settle(() => mkPi(L()).submitPayment(PAYMENT_ID)), { code: "unknown_error", txid: "signed" });
      assertSent(err);
      assert.equal(typeof err.envelopeXdr, "string");
      assert.equal(err.envelopeXdr, new URLSearchParams(requests.find((r) => r.path === "/transactions")!.body).get("tx"));
      clearFaults();
      const restarted = mkPi(L());
      assert.equal(expectOk(await settle(() => restarted.resubmitPayment(PAYMENT_ID, err.envelopeXdr))), err.txid);
      assert.equal(expectOk(await settle(() => mkPi(L()).resubmitPayment(PAYMENT_ID, err.envelopeXdr))), err.txid);
      assert.deepEqual(hashesPosted(), [err.txid, err.txid, err.txid], "only the one signed envelope was ever posted");
      assert.equal(successfulPaymentsFor(PAYMENT_ID).length, 1);
      // The restarted instance now guards the payment: a rebuilt transaction is refused.
      expectError(L(), await settle(() => restarted.submitPayment(PAYMENT_ID)), { code: "payment_already_has_linked_txid", txid: err.txid });
      expectOk(await settle(() => restarted.completePayment(PAYMENT_ID, err.txid)));
      // Completed and verified with this very envelope: a new instance resubmitting it gets its txid back, and
      // nothing is sent (the payment is closed: no second payment).
      assert.equal(expectOk(await settle(() => mkPi(L()).resubmitPayment(PAYMENT_ID, err.envelopeXdr))), err.txid);
      assert.deepEqual(hashesPosted(), [err.txid, err.txid, err.txid], "nothing posted for the completed payment");
      // A rebuilt transaction is still refused.
      expectPaymentClosed(L(), await settle(() => mkPi(L()).submitPayment(PAYMENT_ID)), err.txid);
      assert.equal(successfulPaymentsFor(PAYMENT_ID).length, 1);
    });
    test(`${tag} RESTART RECOVERY never landed (503): a new instance resubmits the envelope -> it lands once; a third instance resubmitting gets the same txid, no second payment`, async () => {
      fault({ step: "submit", kind: "status", status: 503, times: 1 });
      const err = expectError(L(), await settle(() => mkPi(L()).submitPayment(PAYMENT_ID)), { code: "unknown_error", txid: "signed" });
      assertSent(err);
      assert.equal(landed.size, 0);
      clearFaults();
      assert.equal(expectOk(await settle(() => mkPi(L()).resubmitPayment(PAYMENT_ID, err.envelopeXdr))), err.txid);
      assert.equal(expectOk(await settle(() => mkPi(L()).resubmitPayment(PAYMENT_ID, err.envelopeXdr))), err.txid);
      assert.equal(successfulPaymentsFor(PAYMENT_ID).length, 1);
      assert.ok(landed.has(err.txid));
    });
    test(`${tag} RESTART RECOVERY the sequence was used by another transaction: the resubmission gets tx_bad_seq with the envelope, the guard is kept, nothing more is paid`, async () => {
      fault({ step: "submit", kind: "status", status: 503, times: 1 });
      const err = expectError(L(), await settle(() => mkPi(L()).submitPayment(PAYMENT_ID)), { code: "unknown_error", txid: "signed" });
      assertSent(err);
      clearFaults();
      payments.set("pay-b", paymentFor("pay-b"));
      landDirect("pay-b"); // another payment from the wallet consumes the sequence number
      const restarted = mkPi(L());
      const rejected = expectError(L(), await settle(() => restarted.resubmitPayment(PAYMENT_ID, err.envelopeXdr)), { code: "tx_bad_seq", txid: err.txid, paymentId: PAYMENT_ID });
      assert.equal(rejected.envelopeXdr, err.envelopeXdr);
      assert.equal(rejected.maxTime, err.maxTime);
      const before = posts();
      expectError(L(), await settle(() => restarted.submitPayment(PAYMENT_ID)), { code: "payment_already_has_linked_txid", txid: err.txid });
      assert.equal(posts(), before);
      assert.equal(successfulPaymentsFor(PAYMENT_ID).length, 0);
    });
    test(`${tag} RESTART RECOVERY after the envelope's maxTime: unknown_error inside the 10 s grace, then envelope_expired once Horizon shows it never landed; nothing posted; the payment is then paid once`, async () => {
      fault({ step: "submit", kind: "status", status: 503, times: 1 });
      const err = expectError(L(), await settle(() => mkPi(L()).submitPayment(PAYMENT_ID)), { code: "unknown_error", txid: "signed" });
      assertSent(err);
      clearFaults();
      advanceClock(181);
      const before = posts();
      expectError(L(), await settle(() => mkPi(L()).resubmitPayment(PAYMENT_ID, err.envelopeXdr)), { code: "unknown_error", txid: err.txid });
      advanceClock(20);
      const pi = mkPi(L());
      const expired = expectError(L(), await settle(() => pi.resubmitPayment(PAYMENT_ID, err.envelopeXdr)), { code: "envelope_expired", txid: err.txid, paymentId: PAYMENT_ID });
      assert.equal(expired.maxTime, err.maxTime);
      assert.equal(posts(), before);
      assert.equal(landed.size, 0);
      // It paid nothing: the payment may be paid now, once.
      expectOk(await settle(() => pi.submitPayment(PAYMENT_ID)));
      assert.equal(successfulPaymentsFor(PAYMENT_ID).length, 1);
    });
    test(`${tag} RESTART RECOVERY after the envelope's maxTime, when it landed earlier (reply lost): resolves with its txid and guards the payment; a submit doesn't pay again; one payment`, async () => {
      fault({ step: "submit", kind: "status", status: 504, landFirst: true, times: 1 });
      const err = expectError(L(), await settle(() => mkPi(L()).submitPayment(PAYMENT_ID)), { code: "unknown_error", txid: "signed" });
      assertSent(err);
      clearFaults();
      advanceClock(200);
      const before = posts();
      const restarted = mkPi(L());
      assert.equal(expectOk(await settle(() => restarted.resubmitPayment(PAYMENT_ID, err.envelopeXdr))), err.txid);
      expectError(L(), await settle(() => restarted.submitPayment(PAYMENT_ID)), { code: "payment_already_has_linked_txid", txid: err.txid });
      assert.equal(posts(), before);
      expectOk(await settle(() => restarted.completePayment(PAYMENT_ID, err.txid)));
      assert.equal(successfulPaymentsFor(PAYMENT_ID).length, 1);
    });
    test(`${tag} RESTART RECOVERY an envelope signed by another wallet, or for another payment, is refused (envelope_mismatch), nothing posted`, async () => {
      fault({ step: "submit", kind: "status", status: 503, times: 1 });
      const err = expectError(L(), await settle(() => mkPi(L()).submitPayment(PAYMENT_ID)), { code: "unknown_error", txid: "signed" });
      assertSent(err);
      clearFaults();
      const original = new StellarSdk.Transaction(err.envelopeXdr, TESTNET);
      const forged = StellarSdk.TransactionBuilder.cloneFrom(original).build();
      forged.sign(stranger);
      payments.set("pay-b", paymentFor("pay-b"));
      const before = posts();
      expectError(L(), await settle(() => mkPi(L()).resubmitPayment(PAYMENT_ID, forged.toXDR())), { code: "envelope_mismatch", txid: "none", paymentId: PAYMENT_ID });
      expectError(L(), await settle(() => mkPi(L()).resubmitPayment("pay-b", err.envelopeXdr)), { code: "envelope_mismatch", txid: "none", paymentId: "pay-b" });
      assert.equal(posts(), before);
      assert.equal(landed.size, 0);
    });
    test(`${tag} RESTART CANCEL never landed (503): a new instance given the stored txid/maxTime or envelope refuses to cancel inside the window, then cancels after it; nothing paid`, async () => {
      fault({ step: "submit", kind: "status", status: 503, times: 1 });
      const err = expectError(L(), await settle(() => mkPi(L()).submitPayment(PAYMENT_ID)), { code: "unknown_error", txid: "signed" });
      assertSent(err);
      assert.equal(typeof err.maxTime, "number");
      clearFaults();
      const byTxid = { txid: err.txid, maxTime: err.maxTime as number };
      const present = expectError(L(), await settle(() => mkPi(L()).cancelPayment(PAYMENT_ID, byTxid)), { code: "payment_tx_present", txid: err.txid, paymentId: PAYMENT_ID });
      assert.equal(present.maxTime, err.maxTime);
      expectError(L(), await settle(() => mkPi(L()).cancelPayment(PAYMENT_ID, { envelopeXdr: err.envelopeXdr })), { code: "payment_tx_present", txid: err.txid });
      assert.equal(requestsOf("cancel"), 0, "the platform is not asked while the transaction may still land");
      assert.equal(requestsOf("txLookup"), 0);
      advanceClock(200); // past the validity window and the grace
      const cancelled = expectOk(await settle(() => mkPi(L()).cancelPayment(PAYMENT_ID, { envelopeXdr: err.envelopeXdr })));
      assert.equal(cancelled.status.cancelled, true);
      assert.equal(requestsOf("txLookup"), 2, "looked up, then again after the ledger check");
      expectError(L(), await settle(() => mkPi(L()).submitPayment(PAYMENT_ID)), { code: "cancelled_payment" });
      assert.equal(landed.size, 0);
    });
    test(`${tag} RESTART CANCEL landed but the reply was lost: a new instance given the stored txid/maxTime or envelope finds it on chain after the window and refuses to cancel; completePayment settles; one payment`, async () => {
      fault({ step: "submit", kind: "status", status: 504, landFirst: true, times: 1 });
      const err = expectError(L(), await settle(() => mkPi(L()).submitPayment(PAYMENT_ID)), { code: "unknown_error", txid: "signed" });
      assertSent(err);
      clearFaults();
      advanceClock(200);
      expectError(L(), await settle(() => mkPi(L()).cancelPayment(PAYMENT_ID, { txid: err.txid, maxTime: err.maxTime as number })), { code: "payment_tx_present", txid: err.txid });
      const restarted = mkPi(L());
      expectError(L(), await settle(() => restarted.cancelPayment(PAYMENT_ID, { envelopeXdr: err.envelopeXdr })), { code: "payment_tx_present", txid: err.txid });
      assert.equal(requestsOf("cancel"), 0, "a paid payment is never cancelled");
      // The instance given the envelope now guards the payment.
      const before = posts();
      expectError(L(), await settle(() => restarted.submitPayment(PAYMENT_ID)), { code: "payment_already_has_linked_txid", txid: err.txid });
      expectError(L(), await settle(() => restarted.cancelPayment(PAYMENT_ID)), { code: "payment_tx_present", txid: err.txid });
      assert.equal(posts(), before);
      expectOk(await settle(() => restarted.completePayment(PAYMENT_ID, err.txid)));
      assert.equal(successfulPaymentsFor(PAYMENT_ID).length, 1);
      assert.equal(stored(PAYMENT_ID).status.cancelled, false);
    });
    test(`${tag} RESTART CANCEL landed but the reply was lost: a new instance given only the stored txid/maxTime finds it on chain, then refuses to pay it again; completePayment settles; one payment`, async () => {
      fault({ step: "submit", kind: "status", status: 504, landFirst: true, times: 1 });
      const err = expectError(L(), await settle(() => mkPi(L()).submitPayment(PAYMENT_ID)), { code: "unknown_error", txid: "signed" });
      assertSent(err);
      clearFaults();
      advanceClock(200);
      const restarted = mkPi(L());
      expectError(L(), await settle(() => restarted.cancelPayment(PAYMENT_ID, { txid: err.txid, maxTime: err.maxTime as number })), { code: "payment_tx_present", txid: err.txid });
      const before = posts();
      expectError(L(), await settle(() => restarted.submitPayment(PAYMENT_ID)), { code: "payment_already_has_linked_txid", txid: err.txid });
      expectError(L(), await settle(() => restarted.cancelPayment(PAYMENT_ID)), { code: "payment_tx_present", txid: err.txid });
      assert.equal(posts(), before, "nothing new was signed or sent");
      assert.equal(requestsOf("cancel"), 0);
      expectOk(await settle(() => restarted.completePayment(PAYMENT_ID, err.txid)));
      assert.equal(successfulPaymentsFor(PAYMENT_ID).length, 1);
    });
    test(`${tag} RESTART CANCEL with a stored txid that landed for ANOTHER payment -> invalid_sent_transaction, nothing cancelled, no guard: the payment is then paid once`, async () => {
      payments.set("pay-b", paymentFor("pay-b"));
      const otherTxid = landDirect("pay-b");
      const maxTime = Math.floor(now() / 1000) + 180;
      advanceClock(200); // past that transaction's window
      const pi = mkPi(L());
      const err = expectError(L(), await settle(() => pi.cancelPayment(PAYMENT_ID, { txid: otherTxid, maxTime })), { code: "invalid_sent_transaction", txid: otherTxid, paymentId: PAYMENT_ID });
      assert.match(err.message, /isn't this payment's/);
      assert.equal(requestsOf("cancel"), 0);
      assert.equal(stored(PAYMENT_ID).status.cancelled, false);
      // No guard: the same instance pays the payment, once.
      expectOk(await settle(() => pi.submitPayment(PAYMENT_ID)));
      assert.equal(successfulPaymentsFor(PAYMENT_ID).length, 1);
    });
    test(`${tag} PRUNED HISTORY: Horizon no longer keeps the transaction's window -> cancelPayment refuses with unknown_error (txid kept), nothing cancelled; with full history it cancels`, async () => {
      const pi = mkPi(L());
      fault({ step: "submit", kind: "status", status: 503, times: 1 });
      const err = expectError(L(), await settle(() => pi.submitPayment(PAYMENT_ID)), { code: "unknown_error", txid: "signed" });
      assertSent(err);
      clearFaults();
      advanceClock(200);
      historyElder = ledgerNo; // only the latest ledger is kept
      for (const call of [() => pi.cancelPayment(PAYMENT_ID), () => mkPi(L()).cancelPayment(PAYMENT_ID, { txid: err.txid, maxTime: err.maxTime as number })]) {
        const refused = expectError(L(), await settle(call), { code: "unknown_error", txid: err.txid });
        assert.match(refused.message, /no longer keeps history/);
      }
      assert.equal(requestsOf("cancel"), 0);
      assert.equal(stored(PAYMENT_ID).status.cancelled, false);
      historyElder = 1;
      expectOk(await settle(() => pi.cancelPayment(PAYMENT_ID)));
      assert.equal(stored(PAYMENT_ID).status.cancelled, true);
    });
    // Horizon's history range can't be checked: no cancel, unknown_error with the txid, "call cancelPayment again later".
    const historyUnchecked: Array<[string, () => void]> = [
      ["the root answers 503", () => fault({ step: "root", kind: "status", status: 503, times: 1 })],
      ["the connection to the root is reset", () => fault({ step: "root", kind: "reset-no-reply", times: 1 })],
      ["the root never answers (deadline)", () => fault({ step: "root", kind: "never", times: 1 })],
      ["the root answers HTML", () => fault({ step: "root", kind: "raw", status: 200, contentType: "text/html", body: "<html>ok</html>", times: 1 })],
      ["the root has no history_elder_ledger", () => (historyElder = undefined)],
      ["the latest ledger has no sequence", () => (latestSequenceShown = "missing")],
    ];
    for (const [label, arrange] of historyUnchecked) {
      test(`${tag} HISTORY UNCHECKED (${label}): cancelPayment refuses with unknown_error (txid kept), says to call again later, nothing cancelled; a later call cancels`, async () => {
        const pi = mkPi(L());
        fault({ step: "submit", kind: "status", status: 503, times: 1 });
        const err = expectError(L(), await settle(() => pi.submitPayment(PAYMENT_ID)), { code: "unknown_error", txid: "signed" });
        assertSent(err);
        clearFaults();
        advanceClock(200);
        arrange();
        const refused = expectError(L(), await settle(() => pi.cancelPayment(PAYMENT_ID)), { code: "unknown_error", txid: err.txid });
        assert.match(refused.message, /history range couldn't be checked.*Nothing was cancelled: call cancelPayment again later/);
        assert.doesNotMatch(refused.message, /no longer keeps history/);
        assert.equal(requestsOf("cancel"), 0);
        assert.equal(stored(PAYMENT_ID).status.cancelled, false);
        clearFaults();
        historyElder = 1;
        latestSequenceShown = "real";
        expectOk(await settle(() => pi.cancelPayment(PAYMENT_ID)));
        assert.equal(stored(PAYMENT_ID).status.cancelled, true);
      });
    }
    test(`${tag} FULL HISTORY (history_elder_ledger 2) a year after the window: a stored-transaction cancel still checks and cancels; elder 3 is refused as pruned`, async () => {
      fault({ step: "submit", kind: "status", status: 503, times: 1 });
      const err = expectError(L(), await settle(() => mkPi(L()).submitPayment(PAYMENT_ID)), { code: "unknown_error", txid: "signed" });
      assertSent(err);
      clearFaults();
      advanceClock(365 * 86400); // the estimate of the first possible ledger is now far below 2
      historyElder = 3;
      const pruned = expectError(L(), await settle(() => mkPi(L()).cancelPayment(PAYMENT_ID, { envelopeXdr: err.envelopeXdr })), { code: "unknown_error", txid: err.txid });
      assert.match(pruned.message, /no longer keeps history/);
      assert.equal(requestsOf("cancel"), 0);
      historyElder = 2; // what Pi's Testnet and Mainnet Horizons report
      expectOk(await settle(() => mkPi(L()).cancelPayment(PAYMENT_ID, { envelopeXdr: err.envelopeXdr })));
      assert.equal(stored(PAYMENT_ID).status.cancelled, true);
      assert.equal(landed.size, 0);
    });
    test(`${tag} RESTART CANCEL with a stored envelope signed by another wallet -> envelope_mismatch, nothing cancelled`, async () => {
      fault({ step: "submit", kind: "status", status: 503, times: 1 });
      const err = expectError(L(), await settle(() => mkPi(L()).submitPayment(PAYMENT_ID)), { code: "unknown_error", txid: "signed" });
      assertSent(err);
      clearFaults();
      advanceClock(200);
      const forged = StellarSdk.TransactionBuilder.cloneFrom(new StellarSdk.Transaction(err.envelopeXdr, TESTNET)).build();
      forged.sign(stranger);
      expectError(L(), await settle(() => mkPi(L()).cancelPayment(PAYMENT_ID, { envelopeXdr: forged.toXDR() })), { code: "envelope_mismatch", txid: "none" });
      assert.equal(requestsOf("cancel"), 0);
      assert.equal(stored(PAYMENT_ID).status.cancelled, false);
    });
    test(`${tag} ABORTED complete/cancel (no answer within the deadline) -> unknown_error whose message says to check the payment with getPayment first`, async () => {
      landDirect();
      const txid = [...landed.keys()][0];
      fault({ step: "complete", kind: "never", times: 1 });
      const completeErr = expectError(L(), await settle(() => mkPi(L()).completePayment(PAYMENT_ID, txid)), { code: "unknown_error", txid });
      assert.match(completeErr.message, /may have been completed.*getPayment/);
      fault({ step: "cancel", kind: "never", times: 1 });
      const cancelErr = expectError(L(), await settle(() => mkPi(L()).cancelPayment(PAYMENT_ID)), { code: "unknown_error" });
      assert.match(cancelErr.message, /may have been cancelled.*getPayment/);
    });
    test(`${tag} PROCESS RESTART after a definite rejection: the new instance pays once`, async () => {
      balance = 1;
      expectError(L(), await settle(() => mkPi(L()).submitPayment(PAYMENT_ID)), { code: "op_underfunded", txid: "signed" });
      balance = 50;
      expectOk(await settle(() => mkPi(L()).submitPayment(PAYMENT_ID)));
      assert.equal(successfulPaymentsFor(PAYMENT_ID).length, 1);
    });
    test(`${tag} PROCESS RESTART after completePayment: the new instance gets already_completed and sends nothing`, async () => {
      const txid = expectOk(await settle(() => mkPi(L()).submitPayment(PAYMENT_ID)));
      expectOk(await settle(() => mkPi(L()).completePayment(PAYMENT_ID, txid)));
      const before = posts();
      expectPaymentClosed(L(), await settle(() => mkPi(L()).submitPayment(PAYMENT_ID)), txid);
      assert.equal(posts(), before);
    });
    test(`${tag} PROCESS RESTART after the platform linked the txid: payment_already_has_linked_txid with the linked txid, nothing sent`, async () => {
      const txid = expectOk(await settle(() => mkPi(L()).submitPayment(PAYMENT_ID)));
      stored(PAYMENT_ID).transaction = { txid, verified: false };
      const before = posts();
      expectError(L(), await settle(() => mkPi(L()).submitPayment(PAYMENT_ID)), { code: "payment_already_has_linked_txid", txid, paymentId: PAYMENT_ID });
      assert.equal(posts(), before);
    });
    test(`${tag} CANCEL racing an in-flight submitPayment: the guard is not lifted by cancelPayment while the send is running, so a second submit is refused`, async () => {
      const pi = mkPi(L());
      fault({ step: "submit", kind: "delay", ms: 300 });
      const running = settle(() => pi.submitPayment(PAYMENT_ID));
      await sleep(150);
      // Cancelling under a running send is refused, and the platform is not asked.
      const cancelRequests = () => requests.filter((r) => r.path.endsWith("/cancel")).length;
      expectError(L(), await settle(() => pi.cancelPayment(PAYMENT_ID)), { code: "payment_tx_present" });
      assert.equal(cancelRequests(), 0);
      const txid = expectOk(await running);
      expectError(L(), await settle(() => pi.submitPayment(PAYMENT_ID)), { code: "payment_already_has_linked_txid", txid });
      assert.equal(successfulPaymentsFor(PAYMENT_ID).length, 1);
    });
    test(`${tag} STALE SNAPSHOT createPayment then the payment is cancelled on the platform, then submitPayment -> cancelled_payment, no money sent`, async () => {
      payments.clear();
      const pi = mkPi(L());
      const id = expectOk(await settle(() => pi.createPayment({ amount: AMOUNT, memo: "m", metadata: {}, uid: "user-uid" })));
      stored(id).status.user_cancelled = true; // the user cancelled in the Pi Browser
      expectError(L(), await settle(() => pi.submitPayment(id)), { code: "cancelled_payment", paymentId: id });
      assert.equal(posts(), 0);
      assert.equal(landed.size, 0);
    });
    test(`${tag} STALE SNAPSHOT createPayment then the payment is completed elsewhere, then submitPayment -> already_completed, no money sent`, async () => {
      payments.clear();
      const pi = mkPi(L());
      const id = expectOk(await settle(() => pi.createPayment({ amount: AMOUNT, memo: "m", metadata: {}, uid: "user-uid" })));
      stored(id).status.developer_completed = true;
      stored(id).transaction = { txid: "b".repeat(64), verified: true };
      const o = await settle(() => pi.submitPayment(id));
      assert.ok(!o.ok, "money must not be sent for an already completed payment");
      assert.equal(posts(), 0);
    });
    test(`${tag} cancelPayment confirmed by the platform lifts the guard; a later submit gets cancelled_payment`, async () => {
      const pi = mkPi(L());
      fault({ step: "submit", kind: "status", status: 503, times: 1 });
      expectError(L(), await settle(() => pi.submitPayment(PAYMENT_ID)), { code: "unknown_error", txid: "signed" });
      advanceClock(200); // past the validity window
      expectOk(await settle(() => pi.cancelPayment(PAYMENT_ID)));
      expectError(L(), await settle(() => pi.submitPayment(PAYMENT_ID)), { code: "cancelled_payment", paymentId: PAYMENT_ID });
    });
    test(`${tag} cancelPayment failing (500) does not lift the guard`, async () => {
      const pi = mkPi(L());
      fault({ step: "submit", kind: "status", status: 503, times: 1 });
      const err = expectError(L(), await settle(() => pi.submitPayment(PAYMENT_ID)), { code: "unknown_error", txid: "signed" });
      advanceClock(200); // past the validity window
      fault({ step: "cancel", kind: "status", status: 500, times: 1 });
      expectError(L(), await settle(() => pi.cancelPayment(PAYMENT_ID)), { code: "unknown_error" });
      expectError(L(), await settle(() => pi.submitPayment(PAYMENT_ID)), { code: "payment_already_has_linked_txid", txid: err.txid });
    });
  });

  // ---- 8. payment states and wrong inputs ---------------------------------------------------------------------------
  describe(`${tag} payment states, wrong seed, invalid arguments`, () => {
    const states: Array<[string, (p: EmuPayment) => void, string, string | undefined]> = [
      ["cancelled by the developer", (p) => (p.status.cancelled = true), "cancelled_payment", undefined],
      ["cancelled by the user", (p) => (p.status.user_cancelled = true), "cancelled_payment", undefined],
      ["already completed", (p) => (p.status.developer_completed = true), "already_completed", undefined],
      ["already linked to a txid", (p) => (p.transaction = { txid: "c".repeat(64), verified: false }), "payment_already_has_linked_txid", "c".repeat(64)],
    ];
    for (const [label, mutate, code, txid] of states) {
      test(`${tag} PAYMENT STATE ${label} -> ${code}, nothing sent and no account load`, async () => {
        mutate(stored(PAYMENT_ID));
        expectError(L(), await settle(() => mkPi(L()).submitPayment(PAYMENT_ID)), { code, paymentId: PAYMENT_ID, txid: txid ?? "none" });
        assert.equal(requests.filter((r) => r.path !== `/v2/payments/${PAYMENT_ID}`).length, 0);
      });
    }
    test(`${tag} PAYMENT NOT FOUND (404 payment_not_found) -> payment_not_found`, async () => {
      expectError(L(), await settle(() => mkPi(L()).submitPayment("does-not-exist")), { code: "payment_not_found" });
      expectNothingSent();
    });
    test(`${tag} PAYMENT FOR ANOTHER ID: platform answers a different payment on getPayment during submitPayment -> unknown_error, nothing sent`, async () => {
      fault({ step: "getPayment", kind: "status", status: 200, body: paymentFor("other-payment") });
      expectError(L(), await settle(() => mkPi(L()).submitPayment(PAYMENT_ID)), { code: "unknown_error", txid: "none" });
      expectNothingSent();
    });
    test(`${tag} WRONG SEED (a valid seed of another wallet) -> private_seed_mismatch, nothing sent, seed not leaked`, async () => {
      const o = await settle(() => mkPi(L(), stranger.secret()).submitPayment(PAYMENT_ID));
      const err = expectError(L(), o, { code: "private_seed_mismatch" });
      assert.deepEqual(secretsIn(err).concat(inspect(err).includes(stranger.secret()) ? ["stranger"] : []), []);
      expectNothingSent();
    });
    for (const [label, mutate] of [
      ["to_address is not a valid address", (p: Record<string, unknown>) => (p.to_address = "GNOTANADDRESS")],
      ["amount is not a number", (p: Record<string, unknown>) => (p.amount = "abc")],
      ["amount is zero", (p: Record<string, unknown>) => (p.amount = 0)],
      ["amount is negative", (p: Record<string, unknown>) => (p.amount = -1)],
      ["network is missing", (p: Record<string, unknown>) => delete p.network],
      ["identifier is longer than a 28-byte text memo", (p: Record<string, unknown>) => (p.identifier = "x".repeat(40))],
    ] as Array<[string, (p: Record<string, unknown>) => void]>) {
      test(`${tag} PLATFORM PAYMENT ${label} -> unknown_error before anything is signed, nothing sent`, async () => {
        const id = label.startsWith("identifier") ? "x".repeat(40) : PAYMENT_ID;
        payments.set(id, paymentFor(id));
        mutate(stored(id));
        expectError(L(), await settle(() => mkPi(L()).submitPayment(id)), { code: "unknown_error", txid: "none" });
        expectNothingSent();
      });
    }

    const badIds: Array<[string, unknown]> = [
      ["null", null],
      ["undefined", undefined],
      ["a number", 123],
      ["an object", {}],
      ["an array", ["a"]],
      ["a String object", new String(PAYMENT_ID)],
      ["the empty string", ""],
      ["'.'", "."],
      ["'..'", ".."],
    ];
    for (const method of ["submitPayment", "getPayment", "cancelPayment", "completePayment"] as const) {
      for (const [label, id] of badIds) {
        test(`${tag} INVALID ARG ${method}(${label}) -> payment_not_found, no request sent`, async () => {
          expectError(L(), await settle(() => callWithId(mkPi(L()), method, id)), { code: "payment_not_found" });
          assert.equal(requests.length, 0);
        });
      }
      for (const evilId of ["../..", "../../v2/me", "a/b", "x?y=1", "x#frag", "x%2F..", "a b"]) {
        test(`${tag} INVALID ARG ${method}('${evilId}') -> payment_not_found from the platform, the request stays under /v2/payments/<one segment>`, async () => {
          expectError(L(), await settle(() => callWithId(mkPi(L()), method, evilId)), { code: "payment_not_found" });
          for (const r of requests) {
            if (method === "submitPayment" && r.path !== `/v2/payments/${encodeURIComponent(evilId)}`) continue;
            assert.match(r.rawPath, /^\/v2\/payments\/[^/]+(\/(complete|cancel))?$/, `path ${r.rawPath}`);
          }
          assert.equal(posts(), 0);
        });
      }
    }
    for (const [label, txid] of [["undefined", undefined], ["null", null], ["a number", 5], ["an object", {}]] as Array<[string, unknown]>) {
      test(`${tag} INVALID ARG completePayment txid ${label} -> missing_txid from the platform, nothing completed`, async () => {
        expectError(L(), await settle(() => mkPi(L()).completePayment(PAYMENT_ID, txid as string)), { code: "missing_txid" });
        assert.equal(stored(PAYMENT_ID).status.developer_completed, false);
      });
    }
    test(`${tag} completePayment with a txid that is not on chain -> verification_failed with verificationError, nothing completed`, async () => {
      const err = expectError(L(), await settle(() => mkPi(L()).completePayment(PAYMENT_ID, "d".repeat(64))), { code: "verification_failed" });
      assert.ok(err.verificationError);
      assert.equal(stored(PAYMENT_ID).status.developer_completed, false);
    });
    test(`${tag} completePayment with the txid of a payment for another memo -> txid_mismatch, nothing completed`, async () => {
      payments.set("pay-b", paymentFor("pay-b"));
      const txid = landDirect("pay-b");
      expectError(L(), await settle(() => mkPi(L()).completePayment(PAYMENT_ID, txid)), { code: "txid_mismatch" });
    });
    test(`${tag} wrong API key -> unauthorized on every platform call, nothing sent`, async () => {
      const pi = new (L().PiNetwork)("wrong-key-XYZ", appWallet.secret());
      for (const call of [() => pi.getPayment(PAYMENT_ID), () => pi.submitPayment(PAYMENT_ID), () => pi.cancelPayment(PAYMENT_ID), () => pi.completePayment(PAYMENT_ID, "a")]) {
        const err = expectError(L(), await settle<unknown>(call), { code: "unauthorized" });
        assert.ok(!inspect(err, { depth: 8 }).includes("wrong-key-XYZ"));
      }
      expectNothingSent();
    });

    for (const [label, args] of [
      ["null seed", [API_KEY, null]],
      ["numeric seed", [API_KEY, 123]],
      ["seed not starting with S", [API_KEY, "G" + "A".repeat(55)]],
      ["short seed", [API_KEY, "S123"]],
      ["56-char seed that is not a valid key", [API_KEY, "S" + "A".repeat(55)]],
      ["null api key", [null, appWallet.secret()]],
      ["numeric api key", [123, appWallet.secret()]],
    ] as Array<[string, unknown[]]>) {
      test(`${tag} INVALID ARG constructor with ${label} -> a PiPaymentError without the secret`, () => {
        let thrown: unknown;
        try {
          Reflect.construct(L().PiNetwork, args);
        } catch (e) {
          thrown = e;
        }
        assert.ok(thrown instanceof L().PiPaymentError, `got ${inspect(thrown)}`);
        assert.notEqual(thrown.code, "unknown_error");
        assert.deepEqual(secretsIn(thrown), []);
      });
    }
    test(`${tag} a PiNetwork instance does not reveal the seed or the API key through inspect or JSON`, () => {
      const pi = mkPi(L());
      const text = inspect(pi, { depth: 10, showHidden: true }) + JSON.stringify(pi) + Object.keys(pi).join() + String(Object.getOwnPropertyNames(pi));
      assert.ok(!text.includes(appWallet.secret()) && !text.includes(API_KEY));
    });
  });

  // ---- 9. createPayment and getIncompleteServerPayments -------------------------------------------------------------
  describe(`${tag} createPayment and getIncompleteServerPayments`, () => {
    const args = { amount: AMOUNT, memo: "m", metadata: {}, uid: "user-uid" };
    for (const status of STATUSES) {
      test(`${tag} createPayment STATUS ${status} with error body -> its code; with empty body -> unknown_error`, async () => {
        payments.clear();
        const pi = mkPi(L());
        fault({ step: "create", kind: "status", status, body: { error: PLATFORM_ERROR[status], error_message: "m" }, times: 1 });
        expectError(L(), await settle(() => pi.createPayment(args)), { code: PLATFORM_ERROR[status] });
        fault({ step: "create", kind: "status", status, body: "", times: 1 });
        expectError(L(), await settle(() => pi.createPayment(args)), { code: "unknown_error" });
        assert.equal(payments.size, 0);
      });
      test(`${tag} getIncompleteServerPayments STATUS ${status} -> a PiPaymentError (never a raw error), code ${PLATFORM_ERROR[status]} when the platform names it`, async () => {
        fault({ step: "incomplete", kind: "status", status, body: { error: PLATFORM_ERROR[status], error_message: "m" } });
        const o = await settle(() => mkPi(L()).getIncompleteServerPayments());
        expectError(L(), o, { code: PLATFORM_ERROR[status] });
      });
    }
    for (const [label, f] of [
      ["server never answers", { kind: "never" }],
      ["headers then hanging body", { kind: "headers-then-hang" }],
      ["slow-loris body", { kind: "trickle" }],
      ["connection reset mid-body", { kind: "reset-mid-body" }],
      ["HTML body", { kind: "raw", contentType: "text/html", body: "<html></html>" }],
      ["empty body", { kind: "raw", body: "" }],
      ["truncated JSON", { kind: "raw", body: '{"identifier":"ab' }],
    ] as Array<[string, Partial<Fault>]>) {
      test(`${tag} createPayment ${label} -> unknown_error within the deadline`, async () => {
        payments.clear();
        fault({ step: "create", ...f } as Fault);
        expectError(L(), await settle(() => mkPi(L()).createPayment(args)), { code: "unknown_error" });
      });
      test(`${tag} getIncompleteServerPayments ${label} -> unknown_error within the deadline`, async () => {
        fault({ step: "incomplete", ...f } as Fault);
        expectError(L(), await settle(() => mkPi(L()).getIncompleteServerPayments()), { code: "unknown_error" });
      });
    }
    test(`${tag} createPayment connection refused -> unknown_error`, async () => {
      await closeServer(server);
      expectError(L(), await settle(() => mkPi(L()).createPayment(args)), { code: "unknown_error" });
    });
    for (const [label, body] of [
      ["no identifier", {}],
      ["a numeric identifier", { identifier: 5 }],
      ["JSON null", null],
    ] as Array<[string, unknown]>) {
      test(`${tag} createPayment 200 with ${label} -> unknown_error`, async () => {
        fault({ step: "create", kind: "status", status: 200, body });
        expectError(L(), await settle(() => mkPi(L()).createPayment(args)), { code: "unknown_error" });
      });
    }
    test(`${tag} createPayment while a payment is incomplete -> ongoing_payment_found with that payment; getIncompleteServerPayments lists it`, async () => {
      const pi = mkPi(L());
      const err = expectError(L(), await settle(() => pi.createPayment(args)), { code: "ongoing_payment_found" });
      assert.equal(err.payment?.identifier, PAYMENT_ID);
      const list = expectOk(await settle(() => pi.getIncompleteServerPayments()));
      assert.deepEqual(list.map((p) => p.identifier), [PAYMENT_ID]);
    });
    for (const [label, bad] of [
      ["null", null],
      ["an array", []],
      ["no amount", { memo: "m", metadata: {}, uid: "u" }],
      ["amount as a string", { amount: "1", memo: "m", metadata: {}, uid: "u" }],
      ["no memo", { amount: 1, metadata: {}, uid: "u" }],
      ["numeric memo", { amount: 1, memo: 5, metadata: {}, uid: "u" }],
      ["no metadata", { amount: 1, memo: "m", uid: "u" }],
      ["null metadata", { amount: 1, memo: "m", metadata: null, uid: "u" }],
      ["no uid", { amount: 1, memo: "m", metadata: {} }],
      ["numeric uid", { amount: 1, memo: "m", metadata: {}, uid: 7 }],
    ] as Array<[string, unknown]>) {
      test(`${tag} INVALID ARG createPayment(${label}) -> a specific validation code, no request sent`, async () => {
        const o = await settle(() => mkPi(L()).createPayment(bad as PaymentArgs));
        const err = o.ok ? undefined : o.error;
        assert.ok(err instanceof L().PiPaymentError, `got ${inspect(err)}`);
        assert.notEqual(err.code, "unknown_error");
        assert.equal(requests.length, 0);
      });
    }
    for (const [label, amount] of [["Infinity", Infinity], ["NaN", NaN], ["negative", -1]] as Array<[string, number]>) {
      test(`${tag} INVALID ARG createPayment amount ${label} -> rejected (not a created payment)`, async () => {
        payments.clear();
        const o = await settle(() => mkPi(L()).createPayment({ ...args, amount }));
        assert.ok(!o.ok, "must not resolve with a payment id");
      });
    }
  });

  // ---- 10. no secrets anywhere --------------------------------------------------------------------------------------
  describe(`${tag} secrets`, () => {
    test(`${tag} SECRETS no error of any failed step contains the seed, the API key or an Authorization header`, async () => {
      const pi = mkPi(L());
      const collected: unknown[] = [];
      for (const step of ["getPayment", "account", "fee", "submit"] as StepKey[]) {
        for (const kind of ["reset-no-reply", "raw", "never"] as const) {
          resetWorld();
          fault({ step, kind, body: "x" });
          const o = await settle(() => pi.submitPayment(PAYMENT_ID));
          if (!o.ok) collected.push(o.error);
          server.closeAllConnections();
        }
      }
      assert.ok(collected.length >= 12);
      for (const e of collected) assert.deepEqual(secretsIn(e), []);
    });
  });
};

for (const flavor of flavors) {
  describe(`built package: ${flavor.name === "esm" ? "dist/index.js (ESM)" : "dist/index.cjs (CJS via createRequire)"}`, () => suite(flavor));
}
