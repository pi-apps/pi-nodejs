// Local Testnet check: one A2U payment and one Subscription.process call, plus an optional A2U cancel check.
// Run after `yarn build`, with the keys in the environment (nothing is hardcoded):
//   PI_API_KEY=... PI_WALLET_SEED=... PI_USER_UID=... \
//   PI_MERCHANT_SECRET=... PI_SUBSCRIPTION_SERVICE_ID=... node scripts/testnet-check.mjs [a2u|process|cancel|all]
// Steps:
//   a2u      create an A2U payment to PI_USER_UID, submit it and complete it (moves PI_A2U_AMOUNT Testnet Pi).
//   process  Subscription.process; sends a real transaction only when PI_PROCESS_SUBMIT=1, otherwise previews
//            (simulate).
//   cancel   create an A2U payment to PI_USER_UID and cancel it without submitting (moves no funds); prints the
//            payment id and the platform's `cancelled` status. Needs PI_API_KEY, PI_WALLET_SEED, PI_USER_UID.
//   all      a2u then process (the default). `cancel` isn't part of it: it would only add a second payment to the
//            run, and if its cancel call failed the open payment would block the a2u step; run it on its own.
// Payments are only created and submitted on Pi Testnet. Before creating one, the script checks the network on its
// own, without asking the Platform: the Testnet Horizon URL from .env.production must report the "Pi Testnet"
// passphrase, and the wallet of PI_WALLET_SEED must have an account there; otherwise it stops before creating
// anything. Then a payment the platform creates on another network is cancelled and the run stops.
// Don't run two steps at the same moment from the same wallet (see README).
import * as StellarSdk from "@stellar/stellar-sdk";
import dotenv from "dotenv";
import fs from "fs";
import PiNetwork, { SmartContract, PiSubscriptionError } from "../dist/index.js";

const TESTNET_PASSPHRASE = "Pi Testnet";

const need = (name) => {
  const v = process.env[name];
  if (!v) throw new Error(`Missing env var ${name}`);
  return v;
};

// Fetches JSON from Horizon with a timeout. Returns { status, body }; body is undefined when it isn't JSON.
async function horizonGet(url) {
  const response = await fetch(url, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(20000) });
  const body = await response.json().catch(() => undefined);
  return { status: response.status, body };
}

// Confirms, without the Platform, that the SDK's Testnet Horizon (from .env.production, which the SDK uses for a
// "Pi Testnet" payment) is Pi Testnet and that the app wallet has an account there. Throws otherwise.
async function confirmTestnetWallet() {
  const env = dotenv.parse(fs.readFileSync(new URL("../.env.production", import.meta.url)));
  const url = env.PI_BACKEND_HORIZON_TESTNET_URL?.replace(/\/+$/, "");
  if (!url) throw new Error("PI_BACKEND_HORIZON_TESTNET_URL is missing from .env.production");
  if (env.PI_BACKEND_HORIZON_TESTNET_PASSPHRASE !== TESTNET_PASSPHRASE) {
    throw new Error(`.env.production's Testnet passphrase is not "${TESTNET_PASSPHRASE}": not creating a payment`);
  }
  if (url === env.PI_BACKEND_HORIZON_MAINNET_URL?.replace(/\/+$/, "")) {
    throw new Error(".env.production's Testnet Horizon URL is the Mainnet one: not creating a payment");
  }

  const root = await horizonGet(`${url}/`);
  const passphrase = root.body?.network_passphrase;
  if (root.status !== 200 || passphrase !== TESTNET_PASSPHRASE) {
    throw new Error(
      `${url} reports network ${JSON.stringify(passphrase)} (HTTP ${root.status}), not "${TESTNET_PASSPHRASE}": not creating a payment`
    );
  }

  const publicKey = StellarSdk.Keypair.fromSecret(need("PI_WALLET_SEED")).publicKey();
  const account = await horizonGet(`${url}/accounts/${encodeURIComponent(publicKey)}`);
  if (account.status !== 200 || account.body?.account_id !== publicKey) {
    throw new Error(
      `The app wallet ${publicKey} has no account on Pi Testnet (${url}, HTTP ${account.status}): not creating a payment`
    );
  }
  console.log(`Pi Testnet confirmed at ${url}; app wallet ${publicKey} has an account there.`);
}

// Confirms the wallet is on Pi Testnet (see confirmTestnetWallet), then creates an A2U payment to PI_USER_UID and
// returns its id once the platform also says it is on Pi Testnet. A payment on another network is cancelled and the
// call throws.
async function createTestnetPayment(pi, check) {
  await confirmTestnetWallet();
  const id = await pi.createPayment({
    amount: Number(process.env.PI_A2U_AMOUNT ?? "0.1"),
    memo: "SDK testnet check",
    metadata: { check },
    uid: need("PI_USER_UID"),
  });
  console.log("A2U created:", id);
  // This script is for Testnet: a payment on another network is not submitted.
  const created = await pi.getPayment(id).catch(async (e) => {
    await pi.cancelPayment(id).catch(() => undefined); // don't leave an open payment behind
    throw e;
  });
  if (created.network !== TESTNET_PASSPHRASE) {
    // Don't leave an open payment behind: it would block the app's next A2U payment.
    await pi.cancelPayment(id).catch((e) => console.error("Could not cancel it:", e?.code ?? e));
    throw new Error(`Payment ${id} is on "${created.network}", not "Pi Testnet": not submitting it`);
  }
  return id;
}

// Set once the A2U payment's transaction is on chain: from then on, rerunning `a2u` or `all` pays again.
let a2uSent = false;

async function a2u() {
  const pi = new PiNetwork(need("PI_API_KEY"), need("PI_WALLET_SEED"));
  const id = await createTestnetPayment(pi, "a2u");
  const txid = await pi.submitPayment(id);
  a2uSent = true;
  console.log("A2U submitted, txid:", txid);
  let done;
  try {
    done = await pi.completePayment(id, txid);
  } catch (e) {
    // The funds moved; only the platform record is open. It blocks the app's next A2U payment until completed.
    console.error(`A2U payment ${id} was paid (txid ${txid}) but not completed: call completePayment("${id}", "${txid}").`);
    throw e;
  }
  console.log("A2U completed, status:", done.status);
}

// Creates an A2U payment and cancels it without submitting: no transaction is sent and no funds move.
async function cancel() {
  const pi = new PiNetwork(need("PI_API_KEY"), need("PI_WALLET_SEED"));
  const id = await createTestnetPayment(pi, "cancel");
  let cancelled;
  try {
    cancelled = await pi.cancelPayment(id);
  } catch (e) {
    // The payment stays open on the platform and blocks the app's next A2U payment until it is cancelled.
    console.error(`Could not cancel payment ${id}: it is still open (not submitted).`);
    throw e;
  }
  console.log("A2U cancelled:", id, "status.cancelled:", cancelled.status.cancelled, "status:", cancelled.status);
  if (cancelled.status.cancelled !== true) {
    throw new Error(`The platform did not report payment ${id} as cancelled`);
  }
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
if (!["a2u", "process", "cancel", "all"].includes(step)) {
  console.error(`Unknown step "${step}": use a2u, process, cancel or all`);
  process.exit(2);
}
try {
  // Every variable the chosen steps need is checked before anything is sent, so a missing or malformed one stops the
  // run before the A2U payment. This doesn't cover runtime failures: if `process` fails after the A2U payment went
  // through, rerun only `process` (rerunning "all" sends another A2U payment).
  const createsPayment = step === "a2u" || step === "cancel" || step === "all";
  const runsProcess = step === "process" || step === "all";
  if (createsPayment) ["PI_API_KEY", "PI_WALLET_SEED", "PI_USER_UID"].forEach(need);
  if (runsProcess) {
    ["PI_MERCHANT_SECRET", "PI_SUBSCRIPTION_SERVICE_ID"].forEach(need);
    StellarSdk.Keypair.fromSecret(need("PI_MERCHANT_SECRET")); // throws on a malformed secret
    if (!/^\d+$/.test(need("PI_SUBSCRIPTION_SERVICE_ID")) || BigInt(need("PI_SUBSCRIPTION_SERVICE_ID")) >= 2n ** 64n) {
      throw new Error("PI_SUBSCRIPTION_SERVICE_ID must be a whole number below 2^64");
    }
    processLimit(); // throws on an empty or malformed value
  }
  if (createsPayment) {
    const amount = process.env.PI_A2U_AMOUNT ?? "0.1";
    if (!/^\d+(\.\d{1,7})?$/.test(amount) || !(Number(amount) > 0)) {
      throw new Error("PI_A2U_AMOUNT must be a positive number with at most 7 decimals");
    }
  }
  if (step === "a2u" || step === "all") {
    await a2u();
    if (step === "all") {
      console.log("A2U payment done. If `process` fails, rerun with `process` only: rerunning `all` sends another A2U payment.");
    }
  }
  if (step === "cancel") await cancel();
  if (runsProcess) await processCall();
} catch (e) {
  if (e instanceof PiSubscriptionError) {
    console.error("PiSubscriptionError", e.code, e.txid ?? "", e.detail ?? "", e.firstAttempt ? JSON.stringify(e.firstAttempt) : "");
  } else {
    // Name, code and message only: an error object from a request library can carry its headers (the API key).
    console.error(e?.name ?? "Error", e?.code ?? "", e?.message ?? String(e));
  }
  if (a2uSent) {
    console.error("The A2U payment went through. Don't rerun `a2u` or `all` (that sends another A2U payment); rerun `process` only.");
  }
  process.exit(1);
}
