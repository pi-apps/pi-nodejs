# Pi Network - Node.JS server-side package

This is an official Pi Network Node.js npm package you can use to integrate the Pi Network apps platform with a node.js backend application.

## Install

This README is for **version 1.x**, which needs **Node.js 22.12 or later**. While 1.x is new, it is published under npm's `next` tag, so install it by that tag:

```shell
# With npm:
npm install --save pi-backend@next

# With yarn:
yarn add pi-backend@next
```

npm and yarn save this as `"pi-backend": "^1.0.0"`, so later updates stay on 1.x. Installing without a tag (`npm install pi-backend`) still gives 0.1.x, the version most apps run today (see [Versions](#versions)).

## Versions

| Version | npm tag | Node.js | What it includes | Install | Docs |
| --- | --- | --- | --- | --- | --- |
| **1.x** | `next` | 22.12 or later | A2U payments, server-side subscription processing | `npm install pi-backend@next` | this README |
| **0.1.x** | `latest` (the default) | older versions supported | A2U payments | `npm install pi-backend` | [0.1.3 README](https://github.com/pi-apps/pi-nodejs/tree/0.1.3) |

**Already using 0.1.x? Nothing changes for you.** npm saved your dependency as `"pi-backend": "^0.1.3"`, and that range never resolves to 1.x, so `npm install`, `npm ci` and `npm update` keep you on 0.1.3. Version 0.1.3 stays published, and stays the default for `npm install pi-backend` until 1.x is announced as the new default. Even then, a `^0.1.3` range keeps you on 0.1.x. Upgrade only when you want the new features.

## Upgrading from 0.1.x to 1.x

1. **Use Node.js 22.12 or later.** 1.x depends on `@stellar/stellar-sdk` 16, which needs Node.js 22 or later. Its CommonJS build loads ES-module-only dependencies with `require()`, which Node.js 22 enables by default from 22.12. Apps that must stay on an older Node.js can use 0.1.x.
2. **Install 1.x:** `npm install pi-backend@next` (or `yarn add pi-backend@next`). This replaces `"^0.1.3"` with `"^1.0.0"` in your `package.json`.
3. **Loading the package:** TypeScript and CommonJS code loads it as before. Before each publish, the packed package is type-checked with TypeScript 5.6 as CommonJS (`node10` and `node16`) and as an ES module (`nodenext` and `bundler`). In plain Node.js ES modules, the default import is now the `PiNetwork` class itself (0.1.x was CommonJS only and gave the whole exports object there), so drop any `.default` you added as a workaround:
   ```javascript
   import PiNetwork from "pi-backend";                // ES modules / TypeScript
   const PiNetwork = require("pi-backend").default;  // CommonJS
   ```
   Load it with one module system across your app. `import` and `require()` get separate copies of the package: `dist/index.js` and `dist/index.cjs` at runtime, and two sets of type declarations (`dist/` and `dist/cjs/`). If one file `import`s it and another `require()`s it, an error thrown by one copy isn't an instance of the other copy's class, so `err instanceof PiPaymentError` (or `PiSubscriptionError`) returns `false` at runtime. TypeScript doesn't warn about it: both declaration trees describe the same shapes, so the types match while the runtime check fails. If you can't avoid mixing them, check `err.code` instead of `instanceof`.
4. **The constructor no longer takes a third `options` argument.** In 0.1.x, `new PiNetwork(apiKey, walletPrivateSeed, { baseUrl })` could point the SDK at another Platform API host. 1.x always uses `https://api.minepi.com`, so drop the third argument:
   ```javascript
   const pi = new PiNetwork(apiKey, walletPrivateSeed);
   ```
5. **Errors are now `PiPaymentError`s with a `code`.** In 0.1.x, methods threw plain `Error`s or raw axios errors. In 1.x, every payment method throws a `PiPaymentError`, with `code` plus `payment`, `paymentId`, `txid` or `verificationError` where they apply. For example, creating a payment while another one is ongoing:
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

The payment methods themselves (`createPayment`, `submitPayment`, `completePayment`, `getPayment`, `cancelPayment`, `getIncompleteServerPayments`), their arguments and their return values are unchanged.

## SDK structure

```
pi-backend
├── default export: PiNetwork                  A2U payments
│     new PiNetwork(apiKey, walletPrivateSeed)
│     .createPayment(paymentArgs)
│     .submitPayment(paymentId)
│     .completePayment(paymentId, txid)
│     .getPayment(paymentId)
│     .cancelPayment(paymentId)
│     .getIncompleteServerPayments()
├── SmartContract                               same path as the client SDK's Pi.SmartContract
│     └── Subscription
│           └── process(merchantSecret, serviceId, offset, limit, options?)
├── PiPaymentError
└── PiSubscriptionError
```

Smart-contract methods take their arguments in the same order as the client SDK: who signs first, then IDs, then values or paging, then `options` last. The only difference is the first argument: the client SDK takes the merchant's address and asks the Pi Wallet to sign, while this package takes the merchant's secret seed and signs on the server.

## Example

1. Initialize the SDK
```javascript
import PiNetwork from 'pi-backend';

// DO NOT expose these values to public
const apiKey = "YOUR_PI_API_KEY"
const walletPrivateSeed = "S_YOUR_WALLET_PRIVATE_SEED" // starts with S
const pi = new PiNetwork(apiKey, walletPrivateSeed);
```

2. Create an A2U payment

Make sure to store your payment data in your database. Here's an example of how you could keep track of the data.
Consider this a database table example.

| uid | product_id | amount | memo | payment_id | txid |
| :---: | :---: | :---: | :---: | :---: | :---: |
| `userUid` | apple-pie-1 | 3.14 | Refund for apple pie | NULL | NULL |

```javascript
const userUid = "user_uid_of_your_app"
const paymentData = {
  amount: 1,
  memo: "Refund for apple pie", // this is just an example
  metadata: {productId: "apple-pie-1"},
  uid: userUid
}
// It is critical that you store paymentId in your database
// so that you don't double-pay the same user, by keeping track of the payment.
const paymentId = await pi.createPayment(paymentData);
```

3. Store the `paymentId` in your database

After creating the payment, you'll get `paymentId`, which you should be storing in your database.

| uid | product_id | amount | memo | payment_id | txid |
| :---: | :---: | :---: | :---: | :---: | :---: |
| `userUid` | apple-pie-1 | 3.14 | Refund for apple pie | `paymentId` | NULL |

4. Submit the payment to the Pi Blockchain
```javascript
// It is strongly recommended that you store the txid along with the paymentId you stored earlier for your reference.
const txid = await pi.submitPayment(paymentId);
```

5. Store the txid in your database

Similarly as you did in step 3, keep the txid along with other data.

| uid | product_id | amount | memo | payment_id | txid |
| :---: | :---: | :---: | :---: | :---: | :---: |
| `userUid` | apple-pie-1 | 3.14 | Refund for apple pie | `paymentId` | `txid` |

6. Complete the payment
```javascript
const completedPayment = await pi.completePayment(paymentId, txid);
```

## Overall flow for A2U (App-to-User) payment

To create an A2U payment using the Pi Node.js SDK, here's an overall flow you need to follow:

1. Initialize the SDK
> You'll be initializing the SDK with the Pi API Key of your app and the Private Seed of your app wallet.

2. Create an A2U payment
> You can create an A2U payment using `createPayment` method. This method returns a payment identifier (payment id).

3. Store the payment id in your database
> It is critical that you store the payment id, returned by `createPayment` method, in your database so that you don't double-pay the same user, by keeping track of the payment.

4. Submit the payment to the Pi Blockchain
> You can submit the payment to the Pi Blockchain using `submitPayment` method. This method builds a payment transaction and submits it to the Pi Blockchain for you. Once submitted, the method returns a transaction identifier (txid).

5. Store the txid in your database
> It is strongly recommended that you store the txid along with the payment id you stored earlier for your reference.

6. Complete the payment
> After checking the transaction with the txid you obtained, you must complete the payment, which you can do with `completePayment` method. Upon completing, the method returns the payment object. Check the `status` field to make sure everything looks correct.

## SDK Reference

This section shows you a list of available methods.
### `createPayment`

This method creates an A2U payment.

- Required parameter: `PaymentArgs`

You need to provide 4 different data and pass them as a single object to this method.
```typescript
type PaymentArgs = {
  amount: number // the amount of Pi you're paying to your user
  memo: string // a short memo that describes what the payment is about
  metadata: object // an arbitrary object that you can attach to this payment. This is for your own use. You should use this object as a way to link this payment with your internal business logic.
  uid: string // a user uid of your app. You should have access to this value if a user has authenticated on your app.
}
```

- Return value: `a payment identifier (paymentId: string)`

### `submitPayment`

This method creates a payment transaction and submits it to the Pi Blockchain.

- Required parameter: `paymentId`
- Return value: `a transaction identifier (txid: string)`

### `completePayment`

This method completes the payment in the Pi server.

- Required parameter: `paymentId, txid`
- Return value: `a payment object (payment: PaymentDTO)`

The method return a payment object with the following fields:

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
    developer_completed: boolean, // Server-Side Completion (handled by the create_payment! method)
    cancelled: boolean, // cancelled by the developer or by Pi Network
    user_cancelled: boolean, // cancelled by the user
  },
  // Blockchain transaction data:
  transaction: null | { // This is null if no transaction has been made yet
    txid: string, // id of the blockchain transaction
    verified: boolean, // true if the transaction matches the payment, false otherwise
    _link: string, // a link to the operation on the Pi Blockchain API
  }
}
```

### `getPayment`

This method returns a payment object if it exists.

- Required parameter: `paymentId`
- Return value: `a payment object (payment: PaymentDTO)`

### `cancelPayment`

This method cancels the payment in the Pi server.

- Required parameter: `paymentId`
- Return value: `a payment object (payment: PaymentDTO)`

### `getIncompleteServerPayments`

This method returns the latest incomplete payment which your app has created, if present. Use this method to troubleshoot the following error: "You need to complete the ongoing payment first to create a new one."

- Required parameter: `none`
- Return value: `an array which contains 0 or 1 payment object (payments: Array<PaymentDTO>)`

If a payment is returned by this method, you must follow one of the following 3 options:

1. cancel the payment, if it is not linked with a blockchain transaction and you don't want to submit the transaction anymore

2. submit the transaction and complete the payment

3. if a blockchain transaction has been made, complete the payment

If you do not know what this payment maps to in your business logic, you may use its `metadata` property to retrieve which business logic item it relates to. Remember that `metadata` is a required argument when creating a payment, and should be used as a way to link this payment to an item of your business logic.

## Subscription processing (server-side)

Subscriptions run on Pi's on-chain Subscription contract. Renewals don't happen on their own: the merchant (the wallet that owns the subscription service) calls the contract's `process` to collect every payment that is due.

In the Pi Browser, the client SDK's `Pi.SmartContract.Subscription.process` makes the merchant sign in the Pi Wallet and enter the passphrase each time. `SmartContract.Subscription.process` in this package does the same from your server instead: it builds the call, signs it with the merchant wallet's secret seed and sends it straight to the Pi Soroban RPC server. Nothing goes through the Pi Browser, so it can run from a scheduled job.

> Subscriptions are available only on Pi Testnet for now, and need Node.js 22.12 or later (see [Versions](#versions)).

### Example

```javascript
import { SmartContract, PiSubscriptionError } from "pi-backend";
// CommonJS: const { SmartContract, PiSubscriptionError } = require("pi-backend");

// The merchant wallet's secret seed (starts with S). Keep it on your server only, e.g. in an environment variable.
const merchantSecret = process.env.PI_MERCHANT_SECRET;
const serviceId = "0"; // your service_id on the Subscription contract
const BATCH = 20;

// 1. Preview the first batch without signing or sending. `total` is how many subscriptions to page through.
const preview = await SmartContract.Subscription.process(merchantSecret, serviceId, 0, BATCH, { mode: "simulate" });

// 2. Collect renewals, one batch per transaction.
for (let offset = 0; offset < preview.total; offset += BATCH) {
  try {
    const { txid, result } = await SmartContract.Subscription.process(merchantSecret, serviceId, offset, BATCH);
    console.log(txid, result); // { charged, failed, skipped, total }
  } catch (err) {
    if (err instanceof PiSubscriptionError && err.code === "transaction_not_confirmed") {
      // Sent, but the outcome is unknown: look up err.txid before running this batch again.
    }
    throw err;
  }
}
```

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
  rpcUrl?: string;             // default: Pi Testnet RPC (https://rpc.testnet.minepi.com); no credentials (user:password@)
  networkPassphrase?: string;  // default: "Pi Testnet"
  contractAddress?: string;    // default: the Pi Testnet Subscription contract
  timeoutSecs?: number;        // how long the transaction stays valid (1..4294967295), default 180
  retry?: boolean;             // retry once after a confirmed footprint trap (see below), default false
  footprintGuard?: boolean;    // interim mitigation for the RPC's reserve mismatch (see below), default false
};

type ProcessSubmitResult = {
  txid: string;
  ledger: number;
  result: ProcessResult;
  firstAttempt?: { txid: string; detail: string; guardFallback?: string }; // set when the call retried: the first, failed transaction
  guardFallback?: string;      // set when footprintGuard was on and tried, but didn't widen the transaction sent last ("fallback: ...") or widened it only partly ("partial: ...")
};

type ProcessResult = {
  charged: number; // subscriptions charged in this batch
  failed: number;  // charges that failed; the contract turned those subscriptions' auto-renew off
  skipped: number; // not due yet, not auto-renewing, or missing
  total: number;   // all subscriptions of the service
};
```

The return type follows `mode`, so TypeScript code can read `preview.total` or `outcome.txid` without narrowing. All of these types are exported from `pi-backend`.

What it does, in order:

1. Checks the arguments. Nothing is sent if one is invalid.
2. Loads the merchant account and builds `process(merchant, serviceId, offset, limit)`, with the merchant's public key derived from the secret.
3. Simulates the call. With `mode: "simulate"` it stops here and resolves with the `ProcessResult` the call would produce.
4. With `mode: "submit"` (the default) it signs the call, sends it and waits for the result (up to `timeoutSecs` plus a few seconds), then resolves with `{ txid, ledger, result }`.

The contract charges every auto-renewing subscription in `[offset, offset + limit)` whose renewal is due. A failed charge (low balance, used-up allowance, or more than one period late) doesn't stop the batch: it's counted in `failed` and that subscription's auto-renew is turned off. Run `process` at least once per billing period.

Errors are thrown as `PiSubscriptionError` with a `code`:

| Code | Meaning |
| --- | --- |
| `invalid_merchant_secret`, `invalid_service_id`, `invalid_offset`, `invalid_limit`, `invalid_mode`, `invalid_options`, `invalid_timeout`, `invalid_rpc_url`, `invalid_network_passphrase`, `invalid_contract_address` | An argument is invalid. Nothing was sent. |
| `account_not_found` | The merchant account doesn't exist on the network. |
| `simulation_failed` | The contract refused the call; `contractErrorName` says why (e.g. `NotServiceOwner`, `ServiceNotFound`). Nothing was sent. |
| `state_archived` | Contract state the call needs is archived and must be restored first. |
| `fee_too_high` | The fee is larger than a transaction can carry. Use a smaller `limit`. |
| `transaction_rejected` | The RPC server didn't accept the transaction (e.g. `txInsufficientBalance`); `detail` has the result code. |
| `transaction_failed` | The transaction was included but failed; `txid` identifies it (the last attempt, and `firstAttempt` the first one when the call retried). No subscriber was charged, so the batch can be run again. |
| `transaction_not_confirmed` | Sent, but the outcome is unknown. Look up `txid` before sending again. |
| `unexpected_response`, `rpc_error` | The RPC server answered with something the SDK couldn't read, or a request to it failed. An `unexpected_response` with a `txid` means the transaction was already sent (it may have succeeded): look it up before running the batch again. |

The merchant account pays the fee. On the default Pi Testnet contract a call has cost about 0.01 to 0.02 Pi. It grows with the number of subscriptions in the batch, and with rent: the contract extends the lifetime of every entry it touches, which costs more when entries are close to expiring. The SDK adds 50% headroom to the simulated resource fee (the unused part is refunded), so keep more than that available in the merchant account.

### Retry after a footprint trap (`retry: true`)

A call can fail on chain (`transaction_failed`, `txFailed` with `invokeHostFunctionTrapped`) when its contract call touches a ledger entry its simulated footprint doesn't include. This happens when a renewal falls due between simulation and inclusion (the contract decides what is due by the time of the ledger that runs it), or when the set of subscribers in the batch changes. Nobody in the batch is charged, but the merchant pays the fee.

With `retry: true` (off by default) the SDK retries such a call once, and only when:

- the RPC server confirms the transaction it sent failed with that trap, and its diagnostic events show an access outside the footprint (a failure without diagnostic events isn't retried);
- a fresh simulation, on a ledger at least as new as the failed one and within 15 seconds (requests included), gains access the first footprint lacked: a new read, a new write, or a read upgraded to a write. When the error names the entry (a contract data key, or an account), that gain must include it. An access to a contract's instance isn't retried. The charged count isn't compared: a renewal that falls due and then fails still writes its subscription;
- the first transaction's validity window hasn't ended. The retry uses the account's next sequence number and the same `maxTime`.

Otherwise the call fails with the first `transaction_failed`, its message saying why it wasn't retried, and nothing more is sent. An unknown first outcome (`transaction_not_confirmed`) is never retried: reconcile it (look the `txid` up once its window has passed) before running the batch again.

**A retried call pays two transaction fees.** Its result, or its error, carries the first transaction as `firstAttempt: { txid, detail }`: keep it for reconciliation.

Without `retry`, a caller can run the same batch again after a confirmed `transaction_failed`, or split it into smaller batches. Use one recovery strategy per job: a job that already splits failed batches (like the demo app's renewal job) should leave `retry` off, so retries and splits don't stack. Serialize runs that share a merchant account, bound the total number of sends per run, and alert on repeated failures.

**Known issue: the reserve mismatch.** Pi's RPC currently simulates with a higher minimum account balance (1 Pi) than the network enforces (0.98 Pi). A charge that leaves a subscriber between the two fails in simulation but goes through on chain, which traps the call the same way. A fresh simulation fails the same charge, so the footprint doesn't change and the SDK doesn't retry. Process that range in smaller batches (a smaller `limit`) to isolate the affected renewal; the rest of the range then goes through, or turn on the footprint guard below. When an outcome is unknown, reconcile it before running the batch again. A fix in the RPC server is being followed up.

**Known issue: a charge that fails in both simulation and on chain.** On Pi Testnet, a subscriber left below the network minimum (for example 0.97 Pi) fails in simulation and on chain alike, yet the whole transaction still fails: the simulation declares fewer write bytes than the failing charge writes on chain (`invokeHostFunctionResourceLimitExceeded`, 796 bytes written against 500 declared). With the guard off, a batch that contains one subscriber who is genuinely short of funds can then fail as a whole on every run, and the merchant pays the fee each time. With the footprint guard on, that case lands with `failed: 1`. The cause isn't known yet; it is tracked in [#45](https://github.com/pi-apps/pi-nodejs/issues/45).

### Footprint guard (`footprintGuard: true`)

An interim mitigation for the reserve mismatch, off by default. It currently also avoids the write-bytes failure above, so it is retired only after both issues are resolved and renewals that succeed and renewals that genuinely fail are verified with it off. Then the guard's implementation is removed, and `footprintGuard` stays as a deprecated option that does nothing until the next major release, so code that passes it keeps compiling. Check the Mainnet RPC before turning it on in a Mainnet deployment. Before signing, for each transfer the simulation shows failing (a `chg_fail` event from the contract for an account subscriber whose allowance the simulation read), it makes writable only what that transfer writes when it goes through: the subscriber's account, its allowance, the subscription's own contract entries (`Sub` and `SubReservedAmount`) and the merchant's account. A contract (`C...`) subscriber's failed charge is left alone: its balance has no minimum reserve, so the mismatch can't cause it (this depends on what #45 finds). It reserves the extra resources and fee, so the call can land on the first send without `retry`. A `failed` count alone isn't enough: without such an event nothing is widened.

When it can't widen (no affected transfer, missing network settings, a per-transaction limit, an envelope over `txMaxSizeBytes`), the transaction is sent as simulated and `guardFallback` (on the result, the error, and `firstAttempt`) says why. When the RPC server returns only some of the entries to make writable, the transaction is widened without the missing ones, and `guardFallback` starts with `partial:`. If the widening would raise the signed fee, headroom included, by more than 1 Pi (or past what a transaction can carry), nothing is sent (`fee_too_high`). The guard never sends anything by itself, and with `retry` it is applied to each attempt on its own: a retry still needs a fresh simulation that gains access over what the first transaction signed.

**Don't run `process` at the same time as A2U payments from the same wallet.** Every transaction uses the sending account's next sequence number. If the merchant secret is also your app wallet's seed (the one you pass to `new PiNetwork(apiKey, walletPrivateSeed)`), a `process` call and an A2U payment built at the same moment get the same sequence number, and only one of them lands. On Pi Testnet both outcomes happen:

- The payment lands first and `process` fails. If the payment had already landed when `process` was sent, that's right away, with `transaction_rejected` and `detail` `"txBadSeq"`. Otherwise the RPC server accepts `process` and then drops it, and it ends in `transaction_not_confirmed` with `detail` `"NOT_FOUND"` after its validity window (`timeoutSecs`, about 3 minutes by default). Either way it was never included: that batch didn't run and can be run again.
- `process` lands and the payment's `submitPayment` fails or times out.

To avoid it, run them one after the other (for example, run the scheduled `process` job when your server isn't sending payouts, or send both through one queue), or use a separate wallet for one of them.

## Developing this package

Apps using `pi-backend` need Node.js 22.12 or later. Working on the package itself needs **Node.js 22.13 or later**: some of the development tools in `yarn.lock` (ESLint's dependencies) require it, so `yarn install --frozen-lockfile` refuses Node.js 22.12.

## Troubleshooting

### Error when creating a payment: "You need to complete the ongoing payment first to create a new one."

See documentation for the `getIncompleteServerPayments` above.

