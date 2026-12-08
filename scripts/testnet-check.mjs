// Local Testnet check: one A2U payment and one Subscription.process call.
// Run after `yarn build`, with the keys in the environment (nothing is hardcoded):
//   PI_API_KEY=... PI_WALLET_SEED=... PI_USER_UID=... \
//   PI_MERCHANT_SECRET=... PI_SUBSCRIPTION_SERVICE_ID=... node scripts/testnet-check.mjs [a2u|process|all]
// `process` sends a real transaction only when PI_PROCESS_SUBMIT=1; otherwise it previews (simulate).
// Don't run the two steps at the same moment from the same wallet (see README).
import * as StellarSdk from "@stellar/stellar-sdk";
import PiNetwork, { SmartContract, PiSubscriptionError } from "../dist/index.js";

const need = (name) => {
  const v = process.env[name];
  if (!v) throw new Error(`Missing env var ${name}`);
  return v;
};

async function a2u() {
  const pi = new PiNetwork(need("PI_API_KEY"), need("PI_WALLET_SEED"));
  const id = await pi.createPayment({
    amount: Number(process.env.PI_A2U_AMOUNT ?? "0.1"),
    memo: "SDK testnet check",
    metadata: { check: "a2u" },
    uid: need("PI_USER_UID"),
  });
  console.log("A2U created:", id);
  // This script is for Testnet: a payment on another network is not submitted.
  const created = await pi.getPayment(id).catch(async (e) => {
    await pi.cancelPayment(id).catch(() => undefined); // don't leave an open payment behind
    throw e;
  });
  if (created.network !== "Pi Testnet") {
    // Don't leave an open payment behind: it would block the app's next A2U payment.
    await pi.cancelPayment(id).catch((e) => console.error("Could not cancel it:", e?.code ?? e));
    throw new Error(`Payment ${id} is on "${created.network}", not "Pi Testnet": not submitting it`);
  }
  const txid = await pi.submitPayment(id);
  console.log("A2U submitted, txid:", txid);
  const done = await pi.completePayment(id, txid);
  console.log("A2U completed, status:", done.status);
}

// PI_PROCESS_LIMIT as a number (default 20). An empty value is rejected rather than read as 0.
function processLimit() {
  const raw = process.env.PI_PROCESS_LIMIT ?? "20";
  if (!/^\d+$/.test(raw) || Number(raw) >= 2 ** 32) throw new Error("PI_PROCESS_LIMIT must be a whole number below 2^32");
  return Number(raw);
}

async function processCall() {
  const secret = need("PI_MERCHANT_SECRET");
  const serviceId = need("PI_SUBSCRIPTION_SERVICE_ID");
  const limit = processLimit();
  const submit = process.env.PI_PROCESS_SUBMIT === "1";
  const opts = submit ? {} : { mode: "simulate" };
  console.log(submit ? "process: SUBMIT" : "process: simulate only (set PI_PROCESS_SUBMIT=1 to submit)");
  console.log(await SmartContract.Subscription.process(secret, serviceId, 0, limit, opts));
}

const step = process.argv[2] ?? "all";
if (!["a2u", "process", "all"].includes(step)) {
  console.error(`Unknown step "${step}": use a2u, process or all`);
  process.exit(2);
}
let a2uDone = false;
try {
  // Every variable the chosen steps need is checked before anything is sent, so a missing or malformed one stops the
  // run before the A2U payment. This doesn't cover runtime failures: if `process` fails after the A2U payment went
  // through, rerun only `process` (rerunning "all" sends another A2U payment).
  if (step !== "process") ["PI_API_KEY", "PI_WALLET_SEED", "PI_USER_UID"].forEach(need);
  if (step !== "a2u") {
    ["PI_MERCHANT_SECRET", "PI_SUBSCRIPTION_SERVICE_ID"].forEach(need);
    StellarSdk.Keypair.fromSecret(need("PI_MERCHANT_SECRET")); // throws on a malformed secret
    if (!/^\d+$/.test(need("PI_SUBSCRIPTION_SERVICE_ID")) || BigInt(need("PI_SUBSCRIPTION_SERVICE_ID")) >= 2n ** 64n) {
      throw new Error("PI_SUBSCRIPTION_SERVICE_ID must be a whole number below 2^64");
    }
    processLimit(); // throws on an empty or malformed value
  }
  if (step !== "process") {
    const amount = process.env.PI_A2U_AMOUNT ?? "0.1";
    if (!/^\d+(\.\d{1,7})?$/.test(amount) || !(Number(amount) > 0)) {
      throw new Error("PI_A2U_AMOUNT must be a positive number with at most 7 decimals");
    }
  }
  if (step === "a2u" || step === "all") {
    await a2u();
    a2uDone = true;
    if (step === "all") {
      console.log("A2U payment done. If `process` fails, rerun with `process` only: rerunning `all` sends another A2U payment.");
    }
  }
  if (step === "process" || step === "all") await processCall();
} catch (e) {
  if (e instanceof PiSubscriptionError) {
    console.error("PiSubscriptionError", e.code, e.txid ?? "", e.detail ?? "", e.firstAttempt ? JSON.stringify(e.firstAttempt) : "");
  } else {
    console.error(e);
  }
  if (step === "all" && a2uDone) {
    console.error("The A2U payment went through. Rerun with `process` only: rerunning `all` sends another A2U payment.");
  }
  process.exit(1);
}
