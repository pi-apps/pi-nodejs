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

npm and yarn save this as `"pi-backend": "^1.0.0"` (`"^1.0.0-rc.1"` while the release candidate is on `next`), so later updates stay on 1.x. Installing without a tag (`npm install pi-backend`) still gives 0.1.x, the version most apps run today (see [Versions](#versions)).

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

   When a proxy variable is set and neither is in place, `submitPayment` (right before its first Horizon request) and `SmartContract.Subscription.process` emit one Node.js warning per process (code `PI_BACKEND_PROXY_IGNORED`, without the proxy's address), so the cause of the failing requests shows in your logs. If those hosts are reached directly on purpose, ignore it (or filter that code).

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
  rpcUrl?: string;             // default: Pi Testnet RPC (https://rpc.testnet.minepi.com); may carry credentials, see below
  networkPassphrase?: string;  // default: "Pi Testnet"
  contractAddress?: string;    // default: the Pi Testnet Subscription contract
  timeoutSecs?: number;        // how long the transaction stays valid (1..4294967295), default 180
};

type ProcessSubmitResult = {
  txid: string;
  ledger: number;
  result: ProcessResult;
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
| `transaction_failed` | The transaction was included but failed; `txid` identifies it. |
| `transaction_not_confirmed` | Sent, but the outcome is unknown. Look up `txid` before sending again. |
| `unexpected_response`, `rpc_error` | The RPC server answered with something the SDK couldn't read, or a request to it failed. An `unexpected_response` with a `txid` means the transaction was already sent (it may have succeeded): look it up before running the batch again. |

The merchant account pays the fee. On the default Pi Testnet contract a call has cost about 0.01 to 0.02 Pi. It grows with the number of subscriptions in the batch, and with rent: the contract extends the lifetime of every entry it touches, which costs more when entries are close to expiring. The SDK adds 50% headroom to the simulated resource fee (the unused part is refunded), so keep more than that available in the merchant account.

**Don't run `process` at the same time as A2U payments from the same wallet.** Every transaction uses the sending account's next sequence number. If the merchant secret is also your app wallet's seed (the one you pass to `new PiNetwork(apiKey, walletPrivateSeed)`), a `process` call and an A2U payment built at the same moment get the same sequence number, and only one of them lands. On Pi Testnet both outcomes happen:

- The payment lands first and `process` fails. If the payment had already landed when `process` was sent, that's right away, with `transaction_rejected` and `detail` `"txBadSeq"`. Otherwise the RPC server accepts `process` and then drops it, and it ends in `transaction_not_confirmed` with `detail` `"NOT_FOUND"` after its validity window (`timeoutSecs`, about 3 minutes by default). Either way it was never included: that batch didn't run and can be run again.
- `process` lands and the payment's `submitPayment` fails or times out.

To avoid it, run them one after the other (for example, run the scheduled `process` job when your server isn't sending payouts, or send both through one queue), or use a separate wallet for one of them.

## Troubleshooting

### Error when creating a payment: "You need to complete the ongoing payment first to create a new one."

See documentation for the `getIncompleteServerPayments` above.


### Install complains about `engines`, or the package fails to load

Check `node -v` and use Node.js 22.12 or later. npm warns with `EBADENGINE` by default, and Yarn 1 refuses the install. The package checks the Node.js version at load time. In ES modules, a dependency can fail to load before the version check runs. Apps on older Node.js can use 0.1.x.
