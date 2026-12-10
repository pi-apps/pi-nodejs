# Pi Network - Node.js server-side package

`pi-backend` is the official Pi Network package for Node.js backends. It does two things:

- **A2U payments:** send Pi from your app's wallet to a user of your app.
- **Subscription processing:** collect due subscription renewals from your server, for example from a scheduled job.

**Contents:** [What's new in 1.0.0](#whats-new-in-100) · [1. Install](#1-install) · [2. Send Pi to a user (A2U)](#2-send-pi-to-a-user-a2u) · [3. Collect subscription renewals](#3-collect-subscription-renewals) · [Versions](#versions) · [Upgrading from 0.1.x](#upgrading-from-01x-to-1x) · [Reference](#reference) · [Troubleshooting](#troubleshooting) · [Working on this package](#working-on-this-package)

## What's new in 1.0.0

- **Subscription processing:** `SmartContract.Subscription.process` collects due renewals from your server. [How to use it](#3-collect-subscription-renewals).
- **Payouts fail closed:** within one `PiNetwork` instance, `submitPayment` won't sign a second transaction for a payment whose first one may still land, and `cancelPayment` checks the chain before cancelling (across processes or restarts, only when you pass back the stored `txid`/`maxTime`/`envelopeXdr`: see [Several processes or instances](#several-processes-or-instances)), and every unclear outcome is reported as `unknown_error` with what you need to settle it. New: `resubmitPayment`, and `cancelPayment`'s second argument. Calls that 0.1.x allowed may now be refused: see [step 7 of Upgrading](#upgrading-from-01x-to-1x).
- **Clear errors:** payment methods throw `PiPaymentError` and subscription processing throws `PiSubscriptionError`, each with a `code`.
- **ES modules and CommonJS:** both `import` and `require()` work.
- **Updated dependencies:** `@stellar/stellar-sdk` 16 replaces `toml` with `smol-toml`, and Pi Platform API requests use `axios` 1.21.1 or later.
- **Breaking:** needs **Node.js 22.12 or later**, and the constructor no longer takes a third `options` argument. See [Upgrading from 0.1.x](#upgrading-from-01x-to-1x).

Full list: [CHANGELOG.md](./CHANGELOG.md).

## 1. Install

You need **Node.js 22.12 or later** (check with `node -v`).

1.x is published under npm's `next` tag while it's new, so install it by that tag:

```shell
npm install pi-backend@next
# or
yarn add pi-backend@next
```

This saves `"pi-backend": "^1.0.0"` (`"^1.0.0-rc.1"` while the release candidate is on `next`), so later updates stay on 1.x. A plain `npm install pi-backend` still gives 0.1.x (see [Versions](#versions)).

Keep your secrets out of your code and your frontend. The examples below read them from environment variables: set them on your server, or put them in a `.env` file that isn't committed (add `.env` to your `.gitignore`) and start Node with `node --env-file=.env your-script.mjs` (Node reads the file; nothing else does):

```shell
# For A2U payments (from the Pi Developer Portal: your app's API key and app wallet)
PI_API_KEY=your_app_api_key
PI_WALLET_SEED=S...                 # your app wallet's secret seed, starts with S

# For subscription processing
PI_MERCHANT_SECRET=S...             # secret seed of the wallet that owns your subscription service
PI_SUBSCRIPTION_SERVICE_ID=123      # your service's id
```

## 2. Send Pi to a user (A2U)

### What you need

| | Where to get it |
| --- | --- |
| Your app's **API key** | Pi Developer Portal (open `develop.pi` in the Pi Browser) → your app |
| Your **app wallet's secret seed** | The wallet you connected to your app in the Developer Portal |
| The user's **uid** | From the user signing in to your app (below) |

**Getting the user's uid.** A uid identifies one user in your app. Your frontend gets it when the user signs in with the Pi SDK. Include the `wallet_address` scope: Pi can't pay a user who hasn't granted it.

```javascript
// Frontend, in the Pi Browser
const auth = await Pi.authenticate(["username", "payments", "wallet_address"], onIncompletePaymentFound);
// Send auth.accessToken to your server. Your server confirms it and gets the uid:
//   GET https://api.minepi.com/v2/me   with header   Authorization: Bearer <accessToken>
//   → { uid, username, ... }
```

Store the uid with the user in your database. You don't need the user to be online to pay them later.

### Send the payment

```javascript
import PiNetwork from "pi-backend";
// CommonJS: const PiNetwork = require("pi-backend").default;

const pi = new PiNetwork(process.env.PI_API_KEY, process.env.PI_WALLET_SEED);

// 1. Create the payment. Save paymentId against the payout in your database before submitting it.
const paymentId = await pi.createPayment({
  amount: 0.01,
  memo: "Reward for completing the tutorial", // shown to the user
  metadata: { rewardId: "tutorial-1" },        // for your own records
  uid: userUid,
});

// 2. Send the transaction to the Pi blockchain. Save txid next to paymentId.
const txid = await pi.submitPayment(paymentId);

// 3. Complete the payment.
const payment = await pi.completePayment(paymentId, txid);
console.log(payment.status.developer_completed); // true
```

Use your payout record to prevent duplicate payments. If the flow stops after creation, recover the existing payment before trying again. If it stops during submission, the transaction may already be on chain. Follow the [incomplete payment steps](#getincompleteserverpayments) before submitting again.

## 3. Collect subscription renewals

Subscriptions run on Pi's on-chain Subscription contract, and **renewals don't happen on their own**. The merchant (the wallet that owns the subscription service) has to call `process` to collect each payment that is due, **at least once per billing period**.

`SmartContract.Subscription.process` does this from your server: it signs with the merchant's secret seed and sends the call itself, so it can run from a scheduled job. (In the Pi Browser, the client SDK's `Pi.SmartContract.Subscription.process` does the same, but the merchant has to approve each call in the Pi Wallet.)

> Subscriptions are available only on **Pi Testnet** for now.

### Step 1: preview (spends nothing)

```javascript
import { SmartContract } from "pi-backend";
// CommonJS: const { SmartContract } = require("pi-backend");

const secret = process.env.PI_MERCHANT_SECRET;
const serviceId = process.env.PI_SUBSCRIPTION_SERVICE_ID;

const preview = await SmartContract.Subscription.process(secret, serviceId, 0, 20, { mode: "simulate" });
console.log(preview); // { charged: 1, failed: 0, skipped: 4, total: 5 }  ← what would happen, nothing sent
```

### Step 2: collect for real

Drop `mode: "simulate"`. Each call handles one batch of subscriptions in one transaction, so page through them all:

```javascript
import { SmartContract, PiSubscriptionError } from "pi-backend";
// CommonJS: const { SmartContract, PiSubscriptionError } = require("pi-backend");

const secret = process.env.PI_MERCHANT_SECRET;
const serviceId = process.env.PI_SUBSCRIPTION_SERVICE_ID;
const BATCH = 20;

const { total } = await SmartContract.Subscription.process(secret, serviceId, 0, BATCH, { mode: "simulate" });

for (let offset = 0; offset < total; offset += BATCH) {
  try {
    const { txid, result } = await SmartContract.Subscription.process(secret, serviceId, offset, BATCH);
    console.log(`[${offset}, ${offset + BATCH}) charged ${result.charged}, failed ${result.failed}, skipped ${result.skipped} (txid ${txid})`);
  } catch (err) {
    if (!(err instanceof PiSubscriptionError)) throw err;
    process.exitCode = 1; // so cron or your monitoring sees the failure
    console.error(`[${offset}, ${offset + BATCH}) ${err.code}: ${err.message}`, err.detail ?? "", err.txid ?? "");
    // Stop if the transaction may have succeeded. Otherwise, continue to the next batch.
    if (err.code === "transaction_not_confirmed" || (err.code === "unexpected_response" && err.txid)) break;
  }
}
```

- **charged:** renewals collected.
- **failed:** the contract couldn't charge (low balance, used-up allowance, or more than one period late) and turned that subscription's auto-renew off.
- **skipped:** not due yet, or not auto-renewing.

The next scheduled run collects renewals that are still due. Transactions built with the same merchant account sequence cannot both execute successfully, and the contract only charges subscriptions whose renewal is due. Additional transactions can incur fees. Use the logged `txid` to check the outcome of an earlier attempt.

### Step 3: run it on a schedule

Save the code above as a script (for example `process-subscriptions.mjs`) and run it from cron, more often than your billing period. This line runs it every hour:

```crontab
0 * * * * cd /path/to/your/app && /full/path/to/node --env-file=.env process-subscriptions.mjs >> "$HOME/process-subscriptions.log" 2>&1
```

Use the full path that `which node` prints, and keep the secrets in the app's `.env` file. The script exits with status 1 when a call throws. Check the logged `failed` count for individual charges that failed inside a successful transaction. Configure your scheduler so runs for the same merchant wallet do not overlap.

**Costs:** the merchant wallet pays each transaction's fee, about 0.01 to 0.02 Pi per batch on Pi Testnet, so keep it funded.

**Don't send A2U payments from the same wallet at the same moment.** See [Subscriptions and A2U from the same wallet](#subscriptions-and-a2u-from-the-same-wallet).

## Versions

| Version | npm tag | Node.js | What it includes | Install | Docs |
| --- | --- | --- | --- | --- | --- |
| **1.x** | `next` | 22.12 or later | A2U payments, server-side subscription processing | `npm install pi-backend@next` | this README |
| **0.1.x** | `latest` (the default) | older versions supported | A2U payments | `npm install pi-backend` | [0.1.3 README](https://github.com/pi-apps/pi-nodejs/tree/0.1.3) |

**Already using 0.1.x? Nothing changes for you.** npm saved your dependency as `"pi-backend": "^0.1.3"`, and that range never resolves to 1.x, so `npm install`, `npm ci` and `npm update` keep you on 0.1.3. Version 0.1.3 stays published, and stays the default for `npm install pi-backend` until 1.x is announced as the new default. Even then, a `^0.1.3` range keeps you on 0.1.x. Upgrade only when you want the new features.

## Upgrading from 0.1.x to 1.x

1. **Use Node.js 22.12 or later.** 1.x depends on `@stellar/stellar-sdk` 16, which needs Node.js 22 or later. Its CommonJS build loads ES-module-only dependencies with `require()`, which Node.js 22 enables by default from 22.12. Apps that must stay on an older Node.js can use 0.1.x.
2. **Install 1.x:** `npm install pi-backend@next` (or `yarn add pi-backend@next`). This replaces `"^0.1.3"` with `"^1.0.0"` (or `"^1.0.0-rc.1"` during the release candidate) in your `package.json`.
3. **Loading the package:** TypeScript and CommonJS code loads it as before. TypeScript apps need TypeScript 5.0 or later, with any `moduleResolution` (`node10`, `node16`, `nodenext` or `bundler`). Before each publish, every setup is type-checked with the repository's own TypeScript, the CommonJS `node16` and `nodenext` setups also with TypeScript 5.6, and every setup with TypeScript 5.0 and `skipLibCheck` on (except CommonJS with `module: "preserve"`, which TypeScript has only from 5.4). On TypeScript 5.0 to 5.2 with `skipLibCheck` off, `@types/node` 22 doesn't compile on its own, whatever else the app uses. In plain Node.js ES modules, the default import is now the `PiNetwork` class itself (0.1.x was CommonJS only and gave the whole exports object there), so drop any `.default` you added as a workaround:
   ```javascript
   import PiNetwork from "pi-backend";                // ES modules / TypeScript
   const PiNetwork = require("pi-backend").default;  // CommonJS
   ```
   Load it with one module system across your app. `import` and `require()` get separate copies of the package: `dist/index.js` and `dist/index.cjs` at runtime, and two sets of type declarations (`dist/` and `dist/cjs/`). If one file `import`s it and another `require()`s it, an error thrown by one copy isn't an instance of the other copy's class, so `err instanceof PiPaymentError` (or `PiSubscriptionError`) returns `false` at runtime. TypeScript doesn't warn about it: both declaration trees describe the same shapes, so the types match while the runtime check fails. If you can't avoid mixing them, check `err.code` instead of `instanceof`.
4. **The constructor no longer takes a third `options` argument.** In 0.1.x, `new PiNetwork(apiKey, walletPrivateSeed, { baseUrl })` could point the SDK at another Platform API host. 1.x always uses `https://api.minepi.com`, so drop the third argument:
   ```javascript
   const pi = new PiNetwork(apiKey, walletPrivateSeed);
   ```
5. **Errors are now `PiPaymentError`s with a `code`.** In 0.1.x, methods threw plain `Error`s or raw axios errors. In 1.x, every payment method throws a `PiPaymentError`, with `code` plus `payment`, `paymentId`, `txid`, `verificationError`, `linkedTxid` or `httpStatus` (the HTTP status of a Pi Platform error answer that carries the platform's error body; not named `status`, which Express and Koa error handlers would send to your own client; a 5xx, a gateway's 408/499, and for a cancel a 4xx that isn't one of its refusals such as 401 or 429, aren't decisions: the message says what to check) where they apply. For example, creating a payment while another one is ongoing:
   ```javascript
   // 0.1.x
   try { await pi.createPayment(paymentData); }
   catch (err) { const ongoing = err.response?.data?.payment; }

   // 1.x
   import PiNetwork, { PiPaymentError } from "pi-backend";
   try { await pi.createPayment(paymentData); }
   catch (err) {
     if (err instanceof PiPaymentError && err.code === "ongoing_payment_found") {
       const ongoing = err.payment;
     }
   }
   ```
   Invalid arguments are reported the same way, e.g. `missing_api_key`, `invalid_wallet_private_seed`, `amount_not_number`.

6. **Proxies:** if your server reaches the internet through `HTTP_PROXY`/`HTTPS_PROXY`, note that `@stellar/stellar-sdk` 16 sends Pi Blockchain requests (Horizon for A2U, Soroban RPC for subscriptions) with Node.js's built-in `fetch`, which ignores those variables by default. 0.1.x sent them with axios, which reads the variables. Requests to the Pi Platform API still use axios. To send Pi Blockchain requests through your proxy:
   - **Node.js 22.21+ or 24.5+:** start Node.js with `NODE_USE_ENV_PROXY=1` or `--use-env-proxy`. On Node.js 24.0–24.4 only `NODE_USE_ENV_PROXY=1` works.
   - **Node.js 22.12–22.20 and 23.x:** install `undici@7` in your app and set the global dispatcher before your first Pi Blockchain request. Node.js's built-in `fetch` then uses it, and it reads `HTTP_PROXY`/`HTTPS_PROXY`/`NO_PROXY`. You can also upgrade Node.js to a version with built-in proxy support.

     ```js
     import { setGlobalDispatcher, EnvHttpProxyAgent } from "undici";
     setGlobalDispatcher(new EnvHttpProxyAgent());
     ```

   When a proxy variable is set and neither is in place, `submitPayment` (right before its first Horizon request) and `SmartContract.Subscription.process` emit one Node.js warning per process (code `PI_BACKEND_PROXY_IGNORED`, without the proxy's address), so the cause of the failing requests shows in your logs. If those hosts are reached directly on purpose, ignore it (or filter that code).

7. **New payment errors to handle.** The payment methods (`createPayment`, `submitPayment`, `completePayment`, `getPayment`, `cancelPayment`, `getIncompleteServerPayments`) take the same arguments and return the same values, but they refuse some calls that 0.1.x let through, so payout code should handle these codes (see [A2U payment methods](#a2u-payment-methods)):
   - `unknown_error` **with a `txid`** (and `maxTime` and `envelopeXdr`) from `submitPayment`: the transaction was signed and may have landed, or may still land until `maxTime`. Don't submit again: wait out the window, look the `txid` up on Horizon, then `completePayment` or `cancelPayment`. Or, before `maxTime`, send the same signed envelope again with the new `resubmitPayment(paymentId, envelopeXdr)`, which can't pay twice (also from a new process after a restart). Store `txid`, `maxTime` and `envelopeXdr` with the payment for that.
   - `unknown_error` **without a `txid`** from `submitPayment` whose message says the submission signed and sent nothing: the Pi Platform or Horizon didn't answer usably before signing. Calling `submitPayment` again is fine unless an earlier submit or resubmit for this payment ended with a `txid` (then the rules above apply).
   - `payment_already_has_linked_txid` (with a `txid`) from `submitPayment`: the platform links a transaction to the payment, or this `PiNetwork` instance already sent one for it. Settle that transaction instead of paying again.
   - `payment_tx_present` from `cancelPayment`: a transaction for the payment may still be included, or is on chain (the error has its `txid`), or a `submitPayment` for it is still running (no `txid` yet: wait for that call's outcome). Don't cancel; complete it if it landed. After a restart, pass the stored `txid` and `maxTime` (or `envelopeXdr`) as `cancelPayment`'s new second argument, so the same check runs.
   - `unknown_error` from `completePayment` or `cancelPayment` whose message says the payment may have been completed or cancelled: the request was sent but no answer could be read (a platform request is aborted after 20 s). Check the payment with `getPayment` before calling again.
   - `cancelled_payment` and `already_completed` from `submitPayment`, for a payment the platform has closed.
   - `cancel_in_progress` (new) from `submitPayment` and `resubmitPayment`: a `cancelPayment` for the payment is running on the same instance, and nothing was sent. It is no answer that the payment was cancelled: that cancel can still find the payment paid (`payment_tx_present`). Wait for its outcome.
   - Horizon's result code (for example `op_underfunded` or `tx_bad_seq`, with the `txid`) when Horizon definitely rejected the transaction: nothing was paid, and the payment can be submitted again.
   - `unknown_error` whose message names a field (for example `status.cancelled` or `transaction.verified`): the Pi Platform's answer lacked that field or had an invalid value for it, so the SDK didn't act on it. The message names the field only, never its value.
8. **Running more than one process, or a `PiNetwork` per request?** Read [Several processes or instances](#several-processes-or-instances) first.

### Going back to 0.1.x

Before downgrading, settle every A2U payment that 1.x submitted but didn't complete. 0.1.3 has none of 1.x's double-pay guard: it keeps no memory of sent transactions and its `submitPayment` only refuses when the Pi Platform already links a txid to the payment, which the platform does only at completion. So 0.1.3 would pay any of these again:

- every payment that got an `unknown_error` (or any error with a `txid`);
- every payment whose `submitPayment` succeeded but whose `completePayment` never ran (for example, the process stopped in between);
- every payment whose `completePayment` answer had no `transaction.verified`, or wasn't verified.

List them with `getIncompleteServerPayments()` (and your own records of `txid`s), look each `txid` up on chain, then `completePayment(paymentId, txid)` if it landed or `cancelPayment` if it didn't (after its `maxTime`). Code that calls `resubmitPayment`, passes a second argument to `cancelPayment`, or reads `maxTime` or `envelopeXdr` (or other 1.x error fields and codes) needs changes, since 0.1.3 has none of them. Then pin `"pi-backend": "^0.1.3"`.

## Reference

### What the package exports

```
pi-backend
├── default export: PiNetwork                  A2U payments
│     new PiNetwork(apiKey, walletPrivateSeed)
│     .createPayment(paymentArgs)
│     .submitPayment(paymentId)
│     .resubmitPayment(paymentId, envelopeXdr)
│     .completePayment(paymentId, txid)
│     .getPayment(paymentId)
│     .cancelPayment(paymentId, sentTransaction?)
│     .getIncompleteServerPayments()
├── SmartContract                               same path as the client SDK's Pi.SmartContract
│     └── Subscription
│           └── process(merchantSecret, serviceId, offset, limit, options?)
├── PiPaymentError
└── PiSubscriptionError
```

Smart-contract methods take their arguments in the same order as the client SDK: who signs first, then IDs, then values or paging, then `options` last. The only difference is the first argument: the client SDK takes the merchant's address and asks the Pi Wallet to sign, while this package takes the merchant's secret seed and signs on the server.

### A2U payment methods

#### Several processes or instances

The double-pay guard lives in one `PiNetwork` instance's memory. It doesn't protect you if your app runs several processes or replicas, restarts, or creates a new `PiNetwork` per request: another instance knows nothing of the transactions this one sent, so it can sign and pay a second time, or cancel a payment whose transaction landed. If your app does any of that:

- Store the `txid`, `maxTime` and `envelopeXdr` that payment errors carry, with the payment, in durable storage.
- Pass them back instead of starting over: `resubmitPayment(paymentId, envelopeXdr)` to send the same transaction again (it can land only once), and `cancelPayment(paymentId, { envelopeXdr })` (or `{ txid, maxTime }`) so the cancel checks that transaction on Horizon first.
- Route each payment to one long-lived instance (for example, one worker or queue consumer handles all calls for a given payment), so its guard sees every call.

#### `createPayment(paymentArgs)`

Creates an A2U payment and returns its identifier (`paymentId: string`).

```typescript
type PaymentArgs = {
  amount: number // the amount of Pi you're paying to your user
  memo: string // a short memo that describes what the payment is about
  metadata: object // an arbitrary object that you can attach to this payment. This is for your own use. You should use this object as a way to link this payment with your internal business logic.
  uid: string // a user uid of your app. You should have access to this value if a user has authenticated on your app.
}
```

Store the `paymentId` against the corresponding payout in your database. For example:

| uid | product_id | amount | memo | payment_id | txid |
| :---: | :---: | :---: | :---: | :---: | :---: |
| `userUid` | apple-pie-1 | 3.14 | Refund for apple pie | `paymentId` | `txid` (after `submitPayment`) |

#### `submitPayment(paymentId)`

Builds the payment transaction, signs it with your app wallet and submits it to the Pi blockchain. Returns the confirmed transaction identifier (`txid: string`). Horizon's answer counts as success only with `successful: true`, the sent transaction's hash, the ledger that closed it and a `result_xdr` that decodes to this transaction's successful payment; any other 200 answer (for example one without `result_xdr`) is `unknown_error` with the `txid`, and the guard stays. Store it next to the `paymentId`. If Horizon definitely rejects the transaction, it throws a `PiPaymentError` whose `code` is Horizon's result code (for example `op_underfunded` or `tx_bad_seq`), with the `txid`: the payment was not made (Horizon refused the transaction or it failed when applied). A rejection counts as definite only when it is an HTTP 400 that carries the result codes together with the envelope and result XDR of the sent transaction, and they agree; Pi Mainnet's Horizon sends that same error document with HTTP 200, and it is read the same way. Any other answer is an unknown outcome. For `unknown_error` with a `txid`, the outcome is unknown: use that hash to check the original transaction before retrying, and wait until its validity window has passed first: the transaction can still land until then, so a lookup that finds nothing earlier proves nothing and a retry could pay twice. The error's `maxTime` is the end of that window (Unix time in seconds, by the Pi network's clock, about 180 s after signing): the transaction can't be included in a ledger that closes after it. Store it with the `txid`, so you can still wait out the window after a restart: look the `txid` up once Horizon's latest ledger closed after `maxTime` (or, by your own clock, once `maxTime` plus a margin for clock differences has passed). It throws, without sending anything, `payment_already_has_linked_txid` (with the `txid`) if the platform already links a transaction to the payment, and otherwise `cancelled_payment` or `already_completed` if the platform reports the payment as cancelled or completed. `cancel_in_progress` while a `cancelPayment` for the payment is running on this instance: nothing is sent, and that cancel can still find the payment paid, so wait for its outcome. A `PiNetwork` instance also remembers each payment it has sent a transaction for: calling `submitPayment` again for that payment throws `payment_already_has_linked_txid` with the earlier `txid`, and concurrent calls for the same payment share one outcome. The memory is cleared by `completePayment` (when the platform confirms the payment completed and verified, or answers `already_completed`; for a transaction Horizon confirmed, only a completion verified with it), by `cancelPayment` (when the platform answers that the payment is cancelled; never for a transaction Horizon confirmed), by a definite Horizon rejection of `submitPayment`'s transaction, by the 24 h retention (a transaction never confirmed), or by `resubmitPayment` (past the window, when Horizon shows that transaction failed; when the platform shows the payment completed and verified with it; when it landed, also within its window, when the platform shows the payment cancelled or linked to another transaction). It lives in one `PiNetwork` instance's memory only: after a restart, with several server processes, or with several instances for the same payment, check the payment's transaction on chain before submitting again, or resubmit the stored envelope (below), and pass the stored transaction to [`cancelPayment`](#cancelpaymentpaymentid-senttransaction) so it checks it before cancelling. The instance also forgets a payment 24 hours after its transaction's validity window has ended, as if it had restarted, so settle every `unknown_error` well within that time. A transaction Horizon confirmed (`submitPayment` or `resubmitPayment` resolved, or `cancelPayment` found it on chain as successful, from this instance's memory or from a stored `{ txid, maxTime }` or `{ envelopeXdr }`) is not forgotten: the payment is paid, so `submitPayment` (and `resubmitPayment` with another envelope: on any failure it reports this transaction first, the envelope's own outcome in `err.cause`) throws `payment_already_has_linked_txid` with its `txid`, and `cancelPayment` throws `payment_tx_present`, until the platform shows the payment completed and verified with that `txid` (`completePayment`'s answer, or `resubmitPayment` finding it), or `resubmitPayment` answers `landed_unlinked`; one completed with another transaction stays, as a record that it paid as well. After `unknown_error` with a `txid`, the instance keeps refusing the payment until you have settled it: once the 180 s validity window has passed, look the `txid` up on Horizon. If it landed successfully, call `completePayment(paymentId, txid)` (a transaction that is on chain but failed made no payment: cancel). If it did not, call `cancelPayment(paymentId)` (after a restart: `cancelPayment(paymentId, { txid, maxTime })` with the stored values) and create a new payment. Apart from a definite Horizon rejection of the submission and the 24 h retention (both for a transaction never confirmed), only a platform answer that confirms the completion (verified, or `already_completed`; for one Horizon confirmed, only a completion with it, which the SDK reads the payment to check) or cancellation lifts the refusal, or `resubmitPayment` finding that transaction failed on chain, the payment completed and verified with it, or that it landed while the platform shows the payment cancelled or linked to another transaction (`landed_unlinked`). A confirmed transaction other than the one the payment was completed with is kept, as a record that it paid as well. Horizon answers come from replicas that can lag: if a lookup finds nothing, the SDK also checks that Horizon has ledgers past the window, but a replica that is behind, or history Horizon no longer keeps, can still answer "not found" for a transaction that landed, so look the `txid` up yourself before cancelling. A failed connection can't be told apart from a lost reply (the request may have been delivered), so it doesn't lift it either.

Errors about a transaction the SDK signed also carry `envelopeXdr`: the signed transaction envelope (base64 XDR), the very bytes that were sent. It holds no secret (signatures are public; the seed and the API key are never in it), so it can be stored and logged with the `txid` and `maxTime`. Unlike this instance's memory, it survives a restart: see [`resubmitPayment`](#resubmitpaymentpaymentid-envelopexdr). A definite Horizon rejection carries no envelope (resubmitting a rejected transaction is pointless; submit the payment again instead).

#### `resubmitPayment(paymentId, envelopeXdr)`

Sends again the signed envelope from an earlier error's `envelopeXdr`, for example after a restart when no `PiNetwork` instance remembers the transaction. Nothing new is signed: the same transaction is sent, with the same sequence number, so it lands at most once however often it is sent, and resending one that already landed returns that one. Returns its `txid` once Horizon confirms it is on chain (also when an earlier submission had already landed it); then call `completePayment(paymentId, txid)`.

```javascript
// After a restart: err.envelopeXdr was stored with err.txid and err.maxTime when submitPayment threw unknown_error.
try {
  const txid = await pi.resubmitPayment(paymentId, stored.envelopeXdr);
  await pi.completePayment(paymentId, txid);
} catch (err) {
  // After maxTime, resubmitPayment asks Horizon instead of sending: it resolves with the txid when the envelope
  // landed earlier (complete with it, as above).
  // envelope_expired: Horizon has no successful record and it can no longer be included. Look the txid up yourself
  //   (a lagging replica can miss it); unless another process or instance may have sent another one for the
  //   payment, submit it again from a new instance, or cancelPayment(paymentId, { envelopeXdr: stored.envelopeXdr }).
  // landed_unlinked: this transaction landed, but the platform cancelled the payment or links another transaction
  //   (err.linkedTxid) to it: it paid outside the payment. Don't pay again; reconcile it.
  // already_completed from completePayment after a resolved resubmit: the payment is completed with it (done).
  // unknown_error with the txid: Horizon can't tell yet (just after maxTime, or behind). Call resubmitPayment later,
  //   unless the message says this Horizon no longer keeps history back to the window: then asking it again won't
  //   help, so look the txid up on a Horizon with full history.
  // payment_already_has_linked_txid: the platform links another transaction (err.txid) to the payment, or this
  //   instance holds one: settle that one. (If err.txid is this envelope's own txid, the platform links this one:
  //   complete the payment with it once it is on chain.) Within maxTime this envelope wasn't sent (it may still land, so keep it);
  //   past maxTime it wasn't found on chain. With a message saying both may have paid: this instance holds another
  //   transaction (err.txid) and this envelope landed too. With a message saying the payment is paid: this instance
  //   holds a transaction Horizon confirmed (err.txid), reported first on any failure; this envelope's own outcome
  //   (e.g. landed_unlinked, or unknown_error while Horizon can't tell) is err.cause.
  // Horizon's result code (e.g. tx_bad_seq): this copy wasn't included, but an earlier one may have been. Look it up.
}
```

It checks before sending, and sends nothing if a check fails:

- The payment is read again, and refused as `submitPayment` refuses it (unless this instance already knows the envelope landed: then it is settled as a landed one below, also within its window, without being sent): `payment_already_has_linked_txid`, `cancelled_payment`, `already_completed`, `cancel_in_progress` (a `cancelPayment` for the payment is running on this instance; wait for its outcome), or `unknown_error` (a cancel that got no decision, or an answer that can't be trusted). `private_seed_mismatch` if the instance's seed isn't the payment's `from_address`.
- `envelope_mismatch` unless the envelope is a transaction (not a fee-bump) from your app wallet, signed by it for the payment's network, with one native payment of the payment's amount to its `to_address` and the payment id as its text memo.
- Once the transaction's `maxTime` has passed by this machine's clock it isn't sent (it can no longer be included); nor is one this instance already knows landed. Horizon is asked whether it landed, as `cancelPayment` asks about a stored transaction, even when the platform closed the payment or an earlier cancel got no decision (unless this instance already knows it landed: then only the platform is asked). The outcomes:
  - Within 10 s after `maxTime`, or while Horizon can't tell (its ledgers aren't past `maxTime` yet, or it doesn't answer usably): `unknown_error` with the `txid` (naming the platform's refusal, if any). Nothing was sent; don't submit again, call `resubmitPayment` later. If that Horizon no longer keeps history back to the window, `unknown_error` says so: asking it again won't help, so look the `txid` up on a Horizon with full history.
  - Not landed: by the payment's status (read again after the lookup; if it can't be read, `unknown_error`, nothing decided). Completed and verified with this transaction: Horizon not finding it (it lags), it resolves with the `txid` (unless this instance holds another transaction for the payment: both may have paid); Horizon having a failed record of it, `unknown_error` (the two disagree). Otherwise a transaction this instance holds that Horizon confirmed (`payment_already_has_linked_txid` with its `txid`: the payment is paid), then the platform's refusal if it has one (`cancelled_payment`, `already_completed`, `payment_already_has_linked_txid`, or `unknown_error` for an undecided cancel), then `payment_already_has_linked_txid` for another (unconfirmed) transaction this instance holds; otherwise `envelope_expired` (with `txid` and `maxTime`). If the platform links this very transaction, `envelope_expired` says not to complete the payment with it unless you find it on chain. A Horizon replica that lags can miss a transaction, so look the `txid` up yourself before paying again, and make sure no other process or instance may have sent another transaction for the payment; a guard this instance holds stays. If Horizon shows the transaction failed, `envelope_expired` says it made no payment and this instance drops its own guard for it.
  - Landed: what the platform says about the payment now decides. Linked to this transaction, or to none: it resolves with the `txid` (complete the payment with it) and this instance records the landed transaction for good (unless the platform already completed and verified the payment with it). Completed with it: it resolves with the `txid` (a following `completePayment` answers `already_completed`: done). Cancelled, or linked to another transaction: `landed_unlinked` (with this envelope's `txid`, `maxTime` and `envelopeXdr`, and `linkedTxid` for the platform's transaction): it paid outside the payment; don't pay again, reconcile it. No guard is left for it: the platform decides about the payment from then on. If the platform already completed the payment with this transaction, verified, Horizon isn't asked: it resolves with the `txid`. An answer that can't be read: `unknown_error` saying so, and the payment stays guarded. If this instance holds another transaction for the payment: `payment_already_has_linked_txid` saying both may have paid.
- `payment_already_has_linked_txid` (with the earlier `txid`) if this instance sent a different transaction for the payment (before the envelope's `maxTime`; after it, the envelope is looked up first, as above).

Horizon's answer is read as for `submitPayment` (a success must be for this transaction, with its ledger and a result XDR that decodes to its successful payment; a rejection counts only as a 400, or Pi Mainnet's 200 carrying the same error document, whose envelope and result XDR agree), and the instance remembers the transaction as `submitPayment` does, so a later `submitPayment` for the payment is refused and `cancelPayment` waits for the window. One difference: a definite rejection of a resubmission (reported with Horizon's code, the `txid`, `maxTime` and `envelopeXdr`) doesn't lift the guard, because an earlier copy of the same envelope may have landed (that is what `tx_bad_seq` usually means). Settle it as an `unknown_error`.

#### `completePayment(paymentId, txid)`

Completes the payment on the Pi server and returns the payment object (`PaymentDTO`). Check its `status` field to make sure everything looks correct. The double-pay guard of `submitPayment` is lifted when the answer says the payment is completed and verified (a confirmed transaction other than the completing one is kept, as a record that it paid as well), and when the platform answers `already_completed` (an unconfirmed guard; a confirmed one only when a read of the payment shows it completed and verified with that transaction); a malformed answer throws `unknown_error`.

A completed answer lifts the guard only when its `transaction.verified` is `true`. An answer that leaves `verified` out is returned as it is, and the guard stays: `submitPayment` keeps refusing the payment and `cancelPayment` keeps throwing `payment_tx_present`. Call `completePayment` again: its `already_completed` answer lifts the guard once the platform shows the payment completed and verified with that transaction (the SDK reads the payment to check). An answer the SDK can't act on throws `unknown_error` whose message names the field that was missing or invalid.

Every Pi Platform API request is aborted if it hasn't finished after 20 s, and so is this one. The platform may still complete a payment whose request was aborted (or whose answer was lost or unreadable): that `unknown_error` (with the `txid` you passed) says so in its message. Before calling `completePayment` again, read the payment with `getPayment`: if `status.developer_completed` is true it is done. The same holds for `cancelPayment`.

```typescript
payment: PaymentDTO = {
  // Payment data:
  identifier: string, // payment identifier
  user_uid: string, // user's app-specific ID
  amount: number, // payment amount
  memo: string, // a string provided by the developer, shown to the user
  metadata: object, // an object provided by the developer for their own usage
  from_address: string, // sender address of the blockchain transaction
  to_address: string, // recipient address of the blockchain transaction
  direction: Direction, // direction of the payment ("user_to_app" | "app_to_user")
  created_at: string, // payment's creation timestamp
  network: string, // a network of the payment ("Pi Network" | "Pi Testnet")
  // Status flags representing the current state of this payment
  status: {
    developer_approved: boolean, // Server-Side Approval (automatically approved for A2U payment)
    transaction_verified: boolean, // blockchain transaction verified
    developer_completed: boolean, // Server-Side Completion (set by completePayment)
    cancelled: boolean, // cancelled by the developer or by Pi Network
    user_cancelled: boolean, // cancelled by the user
  },
  // Blockchain transaction data:
  transaction: null | { // This can be null until the Pi Platform links the transaction to the payment.
    txid: string, // id of the blockchain transaction
    verified: boolean, // true if the transaction matches the payment, false otherwise
    _link: string, // a link to the operation on the Pi Blockchain API
  }
}
```

#### `getPayment(paymentId)`

Returns the payment object (`PaymentDTO`), if it exists.

#### `cancelPayment(paymentId, sentTransaction?)`

Cancels the payment on the Pi server and returns the payment object (`PaymentDTO`).

`sentTransaction` is a transaction sent for the payment that you stored from an earlier payment error: `{ txid, maxTime }` (the error's `txid` and `maxTime`) or `{ envelopeXdr }` (the error's `envelopeXdr`; the whole `{ txid, maxTime, envelopeXdr }` works too, if they agree). Pass it whenever this `PiNetwork` instance may not remember the transaction: after a restart, from another server process, or more than 24 hours after the window. Without it, such an instance has nothing to check and asks the platform to cancel straight away, which can mark a payment cancelled whose transaction landed or may still land. With it, the same checks as for a transaction the instance remembers run first:

- the payment is read (`getPayment`). If the platform links a transaction to the payment, the cancel is left to the platform as without `sentTransaction` (it refuses with `payment_tx_present` when it holds one);
- until the transaction's `maxTime` plus a 10 s grace has passed by this machine's clock, it throws `payment_tx_present` (with `txid` and `maxTime`) without asking anything else;
- after that it looks the transaction up on Horizon: on chain as successful throws `payment_tx_present` (complete the payment instead; the instance then also remembers the transaction as paid, whether you passed `{ txid, maxTime }` or `{ envelopeXdr }`, and refuses `submitPayment` for the payment with `payment_already_has_linked_txid` until `completePayment` confirms it), on chain as failed, or not found once Horizon's latest ledger closed after `maxTime` and a second lookup still finds nothing, allows the cancel. Any other answer throws `unknown_error`;
- `{ envelopeXdr }` must be your app wallet's signed transaction for this payment, checked as [`resubmitPayment`](#resubmitpaymentpaymentid-envelopexdr) checks it (else `envelope_mismatch`). With only `{ txid, maxTime }`, the record Horizon returns must be such a transaction too: a failed one must hold it (else `unknown_error`); a successful one must have your app wallet as its source and the payment id as its memo, and, when Horizon gives its envelope, that envelope must pass the same checks. A successful record that isn't this payment's throws `invalid_sent_transaction` ("the stored transaction isn't this payment's"): nothing is cancelled and no guard is recorded, so check which `txid` you stored. A successful record without its source or memo can't be checked: that is `unknown_error`, and nothing is cancelled. Prefer the envelope: it proves its own `txid` and `maxTime`, while a wrong `maxTime` you pass would end the wait too early.
- A `sentTransaction` that isn't one of these shapes (a 64-character hex `txid` and a positive `maxTime` in Unix seconds) throws `invalid_sent_transaction` before any request.

```javascript
// After a restart: stored = { txid: err.txid, maxTime: err.maxTime, envelopeXdr: err.envelopeXdr } from submitPayment's unknown_error.
try {
  await pi.cancelPayment(paymentId, { envelopeXdr: stored.envelopeXdr });
} catch (err) {
  // payment_tx_present: the transaction may still land (wait for maxTime) or landed (look it up, then completePayment).
  // unknown_error: Horizon or the platform gave no usable answer. Check again later; don't cancel without the check.
}
```

**After "Horizon no longer keeps history".** The SDK can't prove the transaction isn't on chain, so it won't cancel. Look the `txid` up yourself on a Horizon that keeps full history, or a block explorer:

- If it is in a ledger and successful, the payment was made: `completePayment(paymentId, txid)`.
- If you have confirmed it is in no ledger, and its `maxTime` has passed, you may cancel with `cancelPayment(paymentId)` (no stored transaction) on an instance that hasn't sent a transaction for that payment. That call doesn't check Horizon at all: your own lookup is the only check, so do it carefully.

Errors about a transaction this instance signed carry its `txid`, `maxTime` and `envelopeXdr` (see [`submitPayment`](#submitpaymentpaymentid)). If this instance signed a transaction for the payment and that transaction may still be included (a `submitPayment` call is still running, or the transaction's 180 s validity window plus a 10 s grace hasn't ended), it throws `payment_tx_present` without asking the platform (the platform can answer with the same code when it holds a transaction for the payment; either way, don't cancel) (so does a payment whose `submitPayment` Horizon confirmed, and one whose transaction Horizon finds as successful: complete it instead). After the window it asks Horizon for the transaction: a 404 only allows the cancel once Horizon's latest ledger closed at or after the window and a second lookup still finds nothing (before that it throws `payment_tx_present`), a 404 also counts only if Horizon still keeps history back to the transaction's window (its root's `history_elder_ledger` is no later than the first ledger the transaction could have landed in, counted conservatively at one ledger per second from the latest one): a Horizon whose `history_elder_ledger` is 2 or less keeps history back to genesis and always passes (both Pi Horizons do today). A Horizon that has pruned that history gives `unknown_error` with the `txid`, a message that Horizon no longer keeps history for the window, and nothing is cancelled (see below for what to do). When the range can't be checked at all (the root doesn't answer in time, or the root or the latest ledger lacks a valid `history_elder_ledger` or `sequence`), it is also `unknown_error` with the `txid` and nothing is cancelled, with a message to call `cancelPayment` again later; a transaction Horizon holds as failed allows it, and any other answer, or a record whose hash, envelope or result isn't the sent transaction's, throws `unknown_error` with the `txid`: cancelling then could mark a payment cancelled that is paid on chain. After a `submitPayment` that ended in `unknown_error`, check Horizon for the `txid` and `completePayment` if it landed; if it didn't, wait for the window to end and then cancel. While this instance also holds another transaction whose outcome isn't settled (an envelope `resubmitPayment` couldn't settle yet), `cancelPayment` is refused with `payment_tx_present` naming that one (`txid`, `envelopeXdr`; or, while the top transaction blocks the cancel itself, in its message): `resubmitPayment` settles it when Horizon shows it failed or landed; if Horizon doesn't find it, it stays held for 24 h. The platform's answer must carry boolean status flags, otherwise `unknown_error` is thrown. If the cancel request itself gets no decision from the platform (a timeout, a dropped connection, an answer that can't be read), the platform may still apply it later: the instance then refuses `submitPayment` for that payment with `unknown_error` until a `cancelPayment` call gets a decision (a valid answer, or a 4xx refusal with one of the platform's cancel codes: `payment_not_found`, `forbidden`, `already_completed`, `cancelled_payment`, `payment_tx_present`; a 5xx answer, a gateway's 408 or 499 whatever its code, or a 4xx with another code such as an authentication failure or a rate limit, is not one) or `completePayment` confirms the payment completed. The refusal is also dropped 24 hours after it was set. Check the payment with `getPayment` and call `cancelPayment` again. A cancel request that isn't answered within 20 s is aborted like every Pi Platform API request, and is such a cancel without a decision: the `unknown_error`'s message says the payment may have been cancelled.

#### `getIncompleteServerPayments()`

Returns the incomplete server payments reported by the Pi Platform. Use it to recover from "You need to complete the ongoing payment first to create a new one."

1. If the payment has a linked transaction or you saved a `txid`, check the transaction on the payment's network. If you lost the hash after a submission attempt, check the app wallet's outgoing transactions for the payment ID in the memo. The payment object can have `transaction: null` until completion.
2. If the matching payment transaction succeeded, call `completePayment(paymentId, txid)`.
3. If the payment has no linked transaction, verify that no earlier attempt succeeded and any pending attempt has expired or failed. Then submit the existing payment if it is still due, or cancel it (with the stored `txid` and `maxTime` or `envelopeXdr` as `cancelPayment`'s second argument, if you have them). If a transaction is already linked, `submitPayment` throws `PiPaymentError` with code `payment_already_has_linked_txid` even when the linked transaction is unverified. Keep that payment for reconciliation if you cannot complete it.

If you don't know what the payment maps to in your business logic, use its `metadata` to find out. That's why `metadata` is required when creating a payment.

### `SmartContract.Subscription.process`

```typescript
SmartContract.Subscription.process(
  merchantSecret: string,   // the merchant wallet's secret seed (S...)
  serviceId: IntegerInput,  // the service to process (u64)
  offset: IntegerInput,     // where to start in the service's subscription list (u32)
  limit: IntegerInput,      // how many subscriptions to handle in this call (u32)
  options?: ProcessOptions
): Promise<ProcessSubmitResult>                                      // mode "submit" (the default)
// with options.mode "simulate":                                     Promise<ProcessResult>
// with options.mode typed ProcessMode (either value):               Promise<ProcessResult | ProcessSubmitResult>

type IntegerInput = string | number | bigint; // a number, a bigint or a string of digits

type ProcessOptions = {
  mode?: ProcessMode;          // "simulate" | "submit", default "submit"
  rpcUrl?: string;             // default: Pi Testnet RPC (https://rpc.testnet.minepi.com); may carry credentials, see below
  networkPassphrase?: string;  // default: "Pi Testnet"
  contractAddress?: string;    // default: the Pi Testnet Subscription contract
  timeoutSecs?: number;        // how long the transaction stays valid (1..4294967295), default 180
  retry?: boolean;             // retry once after a contract call that failed on chain (see step 5), default true
  footprintGuard?: boolean;    // prepare for charges simulated as failed (see step 6), default true
  maxFee?: number | bigint | string; // the most one attempt may cost, in stroops (see step 7), default unset
};

type ProcessSubmitResult = {
  txid: string;
  ledger: number;
  result: ProcessResult;
  firstAttempt?: { txid: string; detail: string; footprintGuardError?: string }; // set when the call was retried (see step 5)
  footprintGuardError?: string; // set when the footprint guard didn't prepare the transaction sent last (see step 6)
};

type ProcessResult = {
  charged: number; // subscriptions charged in this batch
  failed: number;  // charges that failed; the contract turned those subscriptions' auto-renew off
  skipped: number; // not due yet, not auto-renewing, or missing
  total: number;   // all subscriptions of the service
};
```

If your RPC provider uses HTTP Basic authentication, put the credentials in `rpcUrl` (`https://user:password@rpc.example.com/`, with any reserved character in them percent-encoded). They are removed from the URL and sent as an `Authorization: Basic` header on every RPC request. They are also removed from any URL in an error's `detail`. Credentials that aren't valid percent-encoding are refused with `invalid_options`. Credentials need an `https:` URL: in an `http:` URL they would cross the network in clear text, so they are refused with `invalid_rpc_url` unless the host is this machine (`localhost`, `127.0.0.0/8` or `[::1]`). With credentials, an RPC answer that redirects (3xx) is never followed, so the `Authorization` header only ever reaches the server in `rpcUrl`. The redirect counts as a failed request, with the outcome of any other failed request at that step: `rpc_error` while reading the account or simulating (nothing was sent); `transaction_not_confirmed` with the `txid` when it answers `sendTransaction` (the transaction may still land); and while waiting for the result, the `getTransaction` lookup is retried until the deadline (`timeoutSecs` plus 10 seconds), then `transaction_not_confirmed` with the `txid`.

The return type follows `mode`, so TypeScript code can read `preview.total` or `outcome.txid` without narrowing. All of these types are exported from `pi-backend`.

Omitting options or an option value uses its default. Passing `null` for options or any option value is an argument error before any RPC request.

What it does, in order:

1. Checks the arguments. Nothing is sent if one is invalid.
2. Loads the merchant account and builds `process(merchant, serviceId, offset, limit)`, with the merchant's public key derived from the secret.
3. Simulates the call. With `mode: "simulate"` it stops here and resolves with the `ProcessResult` the call would produce.
4. With `mode: "submit"` (the default) it signs the call, sends it and waits for the result, then resolves with `{ txid, ledger, result }`. The confirmation wait uses the transaction's validity window plus time for RPC polling (it can poll past the inclusion deadline to give the RPC server time to report the outcome). Account loading and simulation also take time. The transaction is sent only while at least 5 seconds (about one ledger close) of its validity window are left, so a send can't miss the last ledger that may include it; when the requests before it took longer, nothing is sent and the call fails with `rpc_error` (see the table). With `timeoutSecs` of 10 or less there is no such margin.
5. If the RPC confirms that the submitted transaction was included and its contract call failed with a trap, a resource limit failure or an insufficient refundable fee, the SDK can retry once. These failures can occur when a subscription falls due between simulation and inclusion.

   The SDK gives the RPC server up to 15 seconds, including requests, to reach the failed transaction's ledger and return a fresh simulation. A retry requires a readable ledger for both the failed transaction and the new simulation. If only the simulation's ledger is unreadable, the call fails with `unexpected_response`. The retry shares the first transaction's inclusion deadline. The SDK checks that at least 90 seconds remain before preparing the retry and just before sending it. If the window has run short when the retry is ready to send, the SDK reports the original failure without `firstAttempt`. After a resource limit failure, the retry is sent only if it reserves more of some resource (CPU instructions, read bytes or write bytes) than the first transaction, as when a subscription fell due in between, and there is no retry at all if the first transaction was prepared by the footprint guard (step 6), whose reservation evidently wasn't enough. After a trap, there is no retry when the first transaction wasn't prepared by the footprint guard although it may have needed it (`footprintGuard: false`, or the guard fell back or failed, step 6) and the RPC returned no diagnostic events for the failure: without them an access outside the footprint can't be told from another trap, and an unprepared retry would fail the same way for a second fee. When the RPC returns diagnostic events and none of them mentions an access outside the footprint, it is retried. A retry that isn't sent is reported like the other one: the original failure without `firstAttempt`. After `insufficient_refundable_fee`, the retry reserves up to 3x the simulated resource fee. The unused refundable fee is returned to the merchant.

   The first transaction incurred a fee and advanced the merchant's sequence number. Any subscription charges it attempted were rolled back. The retry's result or error carries the first transaction's `{ txid, detail }` as `firstAttempt`, including on errors while preparing the retry. The error's `message` also identifies the first attempt and its `detail` describes the failure that ended the call. Pass `retry: false` to turn the retry off.

6. Before signing (the first transaction in step 4 and the retry in step 5), the SDK prepares the transaction for charges that the simulation counted as `failed` but the network may allow. Pi's RPC currently simulates with a higher minimum account balance (1 Pi for an account without subentries) than the network enforces (0.98 Pi), so a charge that leaves a subscriber between the two fails in simulation and goes through on chain. A subscriber can also top up or approve again between simulation and inclusion. A transaction that wasn't prepared for such a charge can't write it, and the whole call fails on chain (`txFailed: invokeHostFunctionTrapped`) with nobody in the batch charged.

   So whenever the simulation reports `failed` > 0, the SDK makes the entries that the simulation only read writable: accounts, trustlines and contract data, but not contract instances or contract code. It reserves 600,000 more CPU instructions for each failed charge and, in write bytes, the current size of every entry the transaction can write (a charge that goes through also rewrites entries the simulation left unchanged, such as the subscriber's allowance), and adds the fee for those resources, computed from the network's ConfigSetting entries, before the headroom (50%, or 3x on a retry after `insufficient_refundable_fee`). It reads the entry sizes and the network settings with `getLedgerEntries` (one request, or one per 200 keys for a larger footprint), and if those requests fail or their reply can't be used, the first transaction is sent as simulated, without this preparation, and the result (or the error) says so in `footprintGuardError`, e.g. `"rpc_error: getLedgerEntries: ..."` (the retry in step 5 instead reports the failure, as `rpc_error` or `unexpected_response` with `firstAttempt`). Such a transaction fails on chain like an unprepared one if a charge counted as failed goes through, so log or alert on `footprintGuardError`, together with `firstAttempt`. `footprintGuardError` is also set, starting with `"fallback: "`, when the guard ran without an error but sent the first transaction as simulated (see the last paragraph of this step), e.g. `"fallback: widened transaction exceeds txMaxWriteBytes"`.

   Making entries writable only covers what the simulation read. The contract pays in native Pi through the native asset contract, which spends the subscriber's allowance, then debits the subscriber's account and credits the merchant's account. A charge that failed in simulation at the balance step never reached the merchant's account, and one that failed at the allowance step (for example an allowance the subscriber renews between simulation and inclusion) never reached the subscriber's account either. When no charge in the batch succeeded in simulation, such as a one-subscriber batch whose only charge hit the minimum balance, those accounts aren't in the simulated footprint at all. So the SDK also adds, as writable, the merchant's account and the account of each subscriber whose charge failed, unless they are already there. It finds those subscribers in the contract's `chg_fail` events and in the native asset contract's allowance entries that the simulation read (every attempted transfer reads its allowance first), so it doesn't depend on the RPC server returning events. For each added account it reserves its current size in read and write bytes, a read and a write entry, 50,000 CPU instructions and the larger transaction, and adds their fee the same way. A subscriber that is a contract address (not a `G...` account) holds its balance in the asset contract's storage and its entry isn't added. Nothing is added when no charge reached the asset contract (a charge that failed before the transfer, for example because the subscription's reserved amount was used up).

   The added fee grows with the whole batch, not only with the failed charges: it pays a write fee for each promoted entry (every account, trustline and contract data entry the simulation only read, so it grows with the subscribers the batch touches), write bytes for the current size of every entry the transaction can write, and 600,000 CPU instructions for each failed charge. At Pi Testnet's rates most of it is the per-entry and per-byte write fees, so a larger batch costs proportionally more than the about 0.0015 Pi measured for a two-subscriber batch with one failed charge. The per-transaction limits on written entries and bytes bound it; above them the transaction is sent as simulated (below). If the network settings the RPC server reports would make it more than 1 Pi, the SDK stops before signing with `fee_too_high`: such settings are implausible, and nothing is sent. The retry in step 5 does the same with its own simulation, and also when the first transaction's diagnostics show that it accessed an entry outside its footprint, even if the new simulation counts no failed charge.

   Pass `footprintGuard: false` to skip this preparation: the call is then always sent as simulated, and the extra `getLedgerEntries` requests aren't made. A transaction that then fails because it accessed an entry outside its footprint isn't retried (an unprepared retry would fail the same way for a second fee), and neither is a trap whose reply has no diagnostic events (step 5); other failures in step 5 still are.

   `footprintGuardError` on the result or the error is about the transaction sent last: the retry once it was sent, otherwise the first transaction. When the call retried, `firstAttempt.footprintGuardError` is the first transaction's. The retry only reports a fallback there (a failed guard request on the retry ends the call with an error and `firstAttempt`).

   The transaction is sent as simulated, without this preparation, when the prepared transaction would exceed a per-transaction network limit (CPU instructions, written entries or written bytes, and, when it adds accounts, footprint entries, read entries or read bytes), when its fee would be larger than a transaction can carry, when the network reports a negative fee rate, or when the network doesn't publish the fee settings. The result (or the error) then has `footprintGuardError` naming the reason: `"fallback: widened transaction exceeds <limit>"` (the ConfigSetting name, e.g. `txMaxWriteBytes` or `txMaxWriteLedgerEntries`), `"fallback: the widened transaction's fee would exceed what a transaction can carry (u32)"`, `"fallback: the network settings report a negative fee rate"` or `"fallback: the network lacks the ConfigSetting entries ..."`. If that transaction then fails because it accessed an entry outside its footprint, it isn't retried: the retry would fall back the same way and fail for a second fee. Likewise a retry after such a failure is not sent when its own preparation falls back. Either way the call fails with the original `transaction_failed`, without `firstAttempt`. If such a batch fails with `transaction_failed`, process it in smaller ranges (a smaller `limit`).

   A widened transaction (one the guard prepared) that fails with `invokeHostFunctionResourceLimitExceeded` isn't retried (step 5), and the same batch will fail the same way on every run as long as its subscribers are in the same state: each run costs a fee and charges nobody. Process that range with a smaller `limit` (for example by splitting it in halves), or, if a smaller batch isn't possible, with `footprintGuard: false`.

7. With `maxFee` (stroops, at least the 100000 stroop inclusion fee; a number, a bigint or a string of digits), the SDK checks each attempt's total fee, the inclusion fee plus the declared resource fee after the headroom and any footprint guard widening, just before signing it. An attempt whose fee is higher is not signed or sent and the call fails with `fee_too_high`, whose `detail` gives the fee and the cap. If it is the retry (step 5) that is refused, the error carries `firstAttempt`: the first transaction was sent and its fee paid. `maxFee` applies to each attempt separately, so with the retry the merchant can pay up to twice `maxFee` in one call. It is unset by default: the fee is then bounded only by what a transaction can carry (about 429 Pi) and the footprint guard's 1 Pi bound. We recommend setting it, e.g. to a few times the fee your batches usually cost, so that a misbehaving RPC server or unexpected network fee settings can't spend more of the merchant's balance than you expect.

The contract charges every auto-renewing subscription in `[offset, offset + limit)` whose renewal is due. A failed charge (low balance, used-up allowance, or more than one period late) doesn't stop the batch: it's counted in `failed` and that subscription's auto-renew is turned off. Run `process` at least once per billing period.

Errors are thrown as `PiSubscriptionError` with a `code`:

| Code | Meaning |
| --- | --- |
| `invalid_merchant_secret`, `invalid_service_id`, `invalid_offset`, `invalid_limit`, `invalid_mode`, `invalid_options`, `invalid_timeout`, `invalid_rpc_url`, `invalid_network_passphrase`, `invalid_contract_address` | An argument is invalid. Nothing was sent. |
| `account_not_found` | The merchant account doesn't exist on the network. |
| `simulation_failed` | The RPC could not simulate the call. `detail` contains the simulation error. If the contract refused the call with a recognized error, `contractErrorName` names it (e.g. `NotServiceOwner`, `ServiceNotFound`). Nothing was sent, unless the error has `firstAttempt` (see below the table). |
| `state_archived` | Contract state the call needs is archived and must be restored first. |
| `fee_too_high` | The fee exceeds a limit (the error's `message` says so for all three; `detail` says which): it is larger than a transaction can carry, larger than `maxFee` (step 7; `detail` gives the fee and the cap), or the footprint guard would add more than 1 Pi to it (step 6). Nothing was sent, unless the error has `firstAttempt`. Use a smaller `limit` (or raise `maxFee` if the fee is expected); if `detail` mentions the footprint guard, check the RPC server too. |
| `transaction_rejected` | The RPC server didn't accept the transaction. `detail` contains the decoded result code (e.g. `txInsufficientBalance`) when available, or the send status (`ERROR` or `TRY_AGAIN_LATER`). A definitive rejection names the sent transaction's hash and has no contradictory success result. The SDK polls for the sent transaction if the rejection has a missing or different hash or contains a success result. |
| `transaction_failed` | The transaction was included but failed. `txid` identifies the last attempt and `firstAttempt` identifies the first one when there was a retry. `detail` contains the result code (e.g. `txFailed: invokeHostFunctionTrapped`) when available, or `unreadable transaction result`. No subscriber was charged (the merchant paid the transaction fees), so the batch can be run again. This relies on the RPC server's `FAILED` status, even when its result details can't be read: a failed contract call rolls its charges back. |
| `transaction_not_confirmed` | A send was attempted and the outcome is unknown. This includes cases where the polling deadline passes after a send rejection or lookup with a different hash, or a lookup status that contradicts its decoded transaction result or contract return value. The transaction may already have landed, or it may still land within its validity window. Look up `txid` before sending again. |
| `unexpected_response`, `rpc_error` | The RPC server answered with something the SDK couldn't read, or a request to it failed (or, before a retry, it didn't reach the failed transaction's ledger within 15 s, or didn't report which ledger it was at). An `rpc_error` with no `txid` can also mean that the transaction's validity window ended, or had less than 5 seconds left (step 4), before it could be sent because the requests before it were slow: nothing was sent, and the batch can be run again. An `unexpected_response` with a `txid` means the transaction was already sent (it may have succeeded): treat it like `transaction_not_confirmed`: don't run the batch again right away. Look the `txid` up once its validity window (`timeoutSecs`) has passed; if it landed, the batch ran. Running it again before you know costs another transaction fee, and while the first transaction can still land, only one of the two will (they use the same sequence number). |

An error with `firstAttempt` comes from a call that retried: its first transaction was included and failed (no subscriber was charged), and the merchant paid its fee. That holds whatever the error, including those that otherwise mean nothing was sent (`simulation_failed`, `state_archived`, `fee_too_high`, `account_not_found`, `rpc_error`, or `unexpected_response` without a `txid`): they then come from preparing the retry, which wasn't sent. If the SDK attempted to send the retry, `txid` identifies that transaction even when the send request's outcome is unknown.

The merchant account pays the fee. On the default Pi Testnet contract a call has cost about 0.01 to 0.02 Pi. It grows with the number of subscriptions in the batch, and with rent: the contract extends the lifetime of every entry it touches, which costs more when entries are close to expiring. The SDK normally adds 50% headroom to the simulated resource fee (the unused refundable part is returned). The merchant pays a fee for each attempt included in a ledger. A retry after `insufficient_refundable_fee` can reserve up to 3x the simulated resource fee, plus the inclusion fee. If the balance cannot cover the amount reserved for a transaction, the RPC server can reject it with `transaction_rejected` (`txInsufficientBalance`).

### Subscriptions and A2U from the same wallet

**Don't run `process` at the same time as A2U payments from the same wallet.** Every transaction uses the sending account's next sequence number. If the merchant secret is also your app wallet's seed (the one you pass to `new PiNetwork(apiKey, walletPrivateSeed)`), a `process` call and an A2U payment can be built with the same sequence number. When that happens, only one can land. On Pi Testnet both outcomes happen:

- The payment lands first and `process` fails. If the payment had already landed when `process` was sent, that's right away, with `transaction_rejected` and `detail` `"txBadSeq"`. The RPC server can also accept the transaction while the sequence is still available and later drop it. When the polling deadline passes without confirmation, `process` reports `transaction_not_confirmed`. Verify the outcome by `txid` before running the batch again.
- `process` lands and the payment's `submitPayment` fails or times out.

To avoid it, run them one after the other (for example, run the scheduled `process` job when your server isn't sending payouts, or send both through one queue), or use a separate wallet for one of them.

**Don't let scheduled `process` runs overlap either.** Overlapping runs from the same wallet can take the same sequence number. Wait for the previous run to finish before starting another, including all batches if it processes multiple pages. On Pi Testnet, allow roughly the greater of `timeoutSecs` plus 45 seconds or 185 seconds when the RPC server is slow. The account lookup, simulation and submission can each take up to 30 seconds, and the footprint guard can make up to three additional 30-second requests before the first submission (it makes no further request once the transaction's validity window has ended). A short transaction validity window does not shorten these requests.

## Troubleshooting

**"You need to complete the ongoing payment first to create a new one."** Your app has a payment it hasn't finished. Call `getIncompleteServerPayments()` and finish or cancel it (see [`getIncompleteServerPayments`](#getincompleteserverpayments)).

**`createPayment` fails with "User hasn't authorized "wallet_address" scope".** The user signed in without the `wallet_address` scope. Have them sign in again with `Pi.authenticate(["username", "payments", "wallet_address"], ...)`.

**`process` fails with `simulation_failed` and `NotServiceOwner`.** `PI_MERCHANT_SECRET` isn't the wallet that owns the service. Use the secret seed of the wallet that registered it.

**Install complains about `engines`, or the package fails to load.** Check `node -v` and use Node.js 22.12 or later. npm warns with `EBADENGINE` by default, and Yarn 1 refuses the install. The package checks the Node.js version at load time. In ES modules, a dependency can fail to load before the version check runs. Apps on older Node.js can use 0.1.x.

## Working on this package

Use Node.js 22.13 or later in the 22.x series, or Node.js 24 or later, to install the repository's development dependencies. Apps that install `pi-backend` can use Node.js 22.12 or later.

```shell
git clone https://github.com/pi-apps/pi-nodejs.git && cd pi-nodejs
yarn install

yarn test          # unit tests
yarn type-check    # TypeScript checks (src and all tests, including the end-to-end suite)
yarn build         # builds dist/ (ES module, CommonJS and type declarations)
yarn test:e2e      # builds, then runs the A2U and process end-to-end suites against the built package and local emulators
```

To try your local build in an app before it's published, pack it and install the file:

```shell
npm pack                                        # creates pi-backend-<version>.tgz
cd /path/to/your/app && npm install /path/to/pi-nodejs/pi-backend-<version>.tgz
```

## Releasing

Run every check on the exact commit to publish (there is no CI), on Node.js 22.12 or later: `yarn lint`, `yarn type-check`, `yarn build`, `yarn test`, `yarn test:e2e`, `yarn check:consumers` (fresh TypeScript apps under each module resolution type-check against the packed package) and `npm pack --dry-run` (check the file list). Publish without `--ignore-scripts`: `prepublishOnly` runs them all again (it needs network access for the consumer check). The end-to-end suites run the A2U payment flow and `process` against the built package and local emulators; `PI_E2E_SLOW=1` adds the real-time timeout cases. npm never allows republishing a version, so publish only after all of them pass.

1.x is released on npm's `next` tag first, so that projects on `latest` (0.1.3) aren't affected:

1. Set `version` in `package.json` to `1.0.0-rc.1`, run every check above, and publish it on the `next` tag: `npm publish --tag next`. Check that `npm view pi-backend dist-tags` still shows `latest: 0.1.3`.
2. Try the release candidate in a real app: pi-apps/demo#469 installs `pi-backend@1.0.0-rc.1` and runs its payment and subscription flows against Pi Testnet. Fix anything it finds and publish the next candidate (`1.0.0-rc.2`, ...) the same way.
3. When the candidate works, set `version` to `1.0.0`, date the `CHANGELOG.md` entry, run every check again and publish `1.0.0` on `next` as well (`npm publish --tag next`).
4. Later, when 1.x is announced as the default, move `latest` to it without republishing: `npm dist-tag add pi-backend@1.0.0 latest`.

If a published version's retry or footprint guard misbehaves, consumers can turn both off at once, per call, while a fix is prepared: `process(merchantSecret, serviceId, offset, limit, { ...options, retry: false, footprintGuard: false })` sends one transaction, as simulated, with no extra `getLedgerEntries` requests, so a call pays at most one fee. Everything else stays: the 5-second first-send margin, `maxFee`, the envelope-fee check before signing, the strict checks on RPC replies, and the rejection of `null` options and option values. Give that as the immediate mitigation in the deprecation message or release notes.

If a published version turns out to be bad: deprecate it (`npm deprecate pi-backend@<version> "<reason>; use <fixed version>"`), publish a fixed patch version on the same tag, and keep `latest` on 0.1.3 (or point it back there with `npm dist-tag add pi-backend@0.1.3 latest` if it had already moved).
