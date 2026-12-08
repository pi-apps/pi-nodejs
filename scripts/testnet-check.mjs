// Local Testnet check: one A2U payment and one Subscription.process call.
// Run after `yarn build`, with the keys in the environment (nothing is hardcoded):
//   PI_API_KEY=... PI_WALLET_SEED=... PI_USER_UID=... \
//   PI_MERCHANT_SECRET=... PI_SUBSCRIPTION_SERVICE_ID=... node scripts/testnet-check.mjs [a2u|process|all]
// `process` sends a real transaction only when PI_PROCESS_SUBMIT=1; otherwise it previews (simulate).
// Don't run the two steps at the same moment from the same wallet (see README).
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
  const txid = await pi.submitPayment(id);
  console.log("A2U submitted, txid:", txid);
  const done = await pi.completePayment(id, txid);
  console.log("A2U completed, status:", done.status);
}

async function processCall() {
  const secret = need("PI_MERCHANT_SECRET");
  const serviceId = need("PI_SUBSCRIPTION_SERVICE_ID");
  const limit = Number(process.env.PI_PROCESS_LIMIT ?? "20");
  const submit = process.env.PI_PROCESS_SUBMIT === "1";
  const opts = submit ? {} : { mode: "simulate" };
  console.log(submit ? "process: SUBMIT" : "process: simulate only (set PI_PROCESS_SUBMIT=1 to submit)");
  console.log(await SmartContract.Subscription.process(secret, serviceId, 0, limit, opts));
}

const step = process.argv[2] ?? "all";
try {
  if (step === "a2u" || step === "all") await a2u();
  if (step === "process" || step === "all") await processCall();
} catch (e) {
  if (e instanceof PiSubscriptionError) {
    console.error("PiSubscriptionError", e.code, e.txid ?? "", e.detail ?? "", e.firstAttempt ?? "");
  } else {
    console.error(e);
  }
  process.exit(1);
}
