// The SDK's checks of Pi Platform answers, against answers the Pi Platform API's own code gave (recorded from a local
// run of it, see test/fixtures/platform-answers.json): a check stricter than the real answers would fail every payout.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import * as StellarSdk from "@stellar/stellar-sdk";
import PiNetwork, { PiPaymentError } from "../src/index.js";
import { config } from "../src/config.js";

type Recorded = { status: number; body: unknown };
const fixtures = JSON.parse(fs.readFileSync(new URL("./fixtures/platform-answers.json", import.meta.url), "utf8")) as Record<
  string,
  Recorded
>;
const created = fixtures.create.body as { identifier: string; amount: number; memo: string; user_uid: string };
const ID = created.identifier;

let answers: Record<string, Recorded> = {};
const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", () => {
    const answer = answers[`${req.method} ${req.url}`];
    res.writeHead(answer?.status ?? 599, { "Content-Type": "application/json" });
    res.end(JSON.stringify(answer?.body ?? { error: "not_stubbed" }));
  });
});
const saved = config.PI_BACKEND_PLATFORM_BASE_URL;
before(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  config.PI_BACKEND_PLATFORM_BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(async () => {
  config.PI_BACKEND_PLATFORM_BASE_URL = saved;
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const pi = () => new PiNetwork("k".repeat(64), StellarSdk.Keypair.random().secret());

describe("recorded Pi Platform answers", () => {
  it("createPayment accepts the platform's answer and returns its identifier", async () => {
    answers = { "POST /v2/payments": fixtures.create };
    const id = await pi().createPayment({ amount: created.amount, memo: created.memo, metadata: { fixture: true }, uid: created.user_uid });
    assert.equal(id, ID);
  });

  it("getPayment accepts an open payment, with fields the SDK doesn't use", async () => {
    answers = { [`GET /v2/payments/${ID}`]: fixtures.get };
    const payment = await pi().getPayment(ID);
    assert.equal(payment.identifier, ID);
    assert.equal(payment.status.cancelled, false);
    assert.equal(payment.transaction, null);
  });

  it("getIncompleteServerPayments accepts the platform's list", async () => {
    answers = { "GET /v2/payments/incomplete_server_payments": fixtures.incomplete };
    const payments = await pi().getIncompleteServerPayments();
    assert.ok(payments.some((p) => p.identifier === ID));
  });

  it("cancelPayment accepts the platform's cancel answer", async () => {
    answers = { [`POST /v2/payments/${ID}/cancel`]: fixtures.cancel };
    const payment = await pi().cancelPayment(ID);
    assert.equal(payment.status.cancelled, true);
  });

  it("reports the platform's refusals with their codes", async () => {
    answers = {
      [`POST /v2/payments/${ID}/cancel`]: fixtures.cancelAgain,
      [`POST /v2/payments/${ID}/complete`]: fixtures.completeCancelled,
      [`GET /v2/payments/doesnotexist123`]: fixtures.getMissing,
    };
    const code = (expected: string) => (err: unknown) => err instanceof PiPaymentError && err.code === expected;
    await assert.rejects(pi().cancelPayment(ID), code("cancelled_payment"));
    await assert.rejects(pi().completePayment(ID, "0".repeat(64)), code("cancelled_payment"));
    await assert.rejects(pi().getPayment("doesnotexist123"), code("payment_not_found"));
  });
});
