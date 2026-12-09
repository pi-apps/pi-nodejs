# Pi Network - Node.JS server-side package

This is an official Pi Network Node.js npm package you can use to integrate the Pi Network apps platform with a node.js backend application.

## Install

This README is for **version 1.x**, which needs **Node.js 20 or later**. While 1.x is new, it is published under npm's `next` tag, so install it by that tag:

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
| **1.x** | `next` | 20 or later | A2U payments, server-side subscription processing | `npm install pi-backend@next` | this README |
| **0.1.x** | `latest` (the default) | older versions supported | A2U payments | `npm install pi-backend` | [0.1.3 README](https://github.com/pi-apps/pi-nodejs/tree/0.1.3) |

**Already using 0.1.x? Nothing changes for you.** npm saved your dependency as `"pi-backend": "^0.1.3"`, and that range never resolves to 1.x, so `npm install`, `npm ci` and `npm update` keep you on 0.1.3. Version 0.1.3 stays published, and stays the default for `npm install pi-backend` until 1.x is announced as the new default. Even then, a `^0.1.3` range keeps you on 0.1.x. Upgrade only when you want the new features.

## Upgrading from 0.1.x to 1.x

1. **Use Node.js 20 or later.** 1.x depends on `@stellar/stellar-sdk` 14, which needs it.
2. **Install 1.x:** `npm install pi-backend@next` (or `yarn add pi-backend@next`). This replaces `"^0.1.3"` with `"^1.0.0"` in your `package.json`.
3. **Loading the package:** TypeScript and CommonJS code loads it as before. In plain Node.js ES modules, the default import is now the `PiNetwork` class itself (0.1.x was CommonJS only and gave the whole exports object there), so drop any `.default` you added as a workaround:
   ```javascript
   import PiNetwork from "pi-backend";                // ES modules / TypeScript
   const PiNetwork = require("pi-backend").default;  // CommonJS
   ```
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

> Subscriptions are available only on Pi Testnet for now, and need Node.js 20 or later (see [Versions](#versions)).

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
  rpcUrl?: string;             // default: Pi Testnet RPC (https://rpc.testnet.minepi.com)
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
  firstAttempt?: { txid: string; detail: string }; // set when the call was retried (see step 5)
  footprintGuardError?: string; // set when the footprint guard couldn't prepare the first transaction, or fell back (see step 6)
};

type ProcessResult = {
  charged: number; // subscriptions charged in this batch
  failed: number;  // charges that failed; the contract turned those subscriptions' auto-renew off
  skipped: number; // not due yet, not auto-renewing, or missing
  total: number;   // all subscriptions of the service
};
```

The return type follows `mode`, so TypeScript code can read `preview.total` or `outcome.txid` without narrowing. All of these types are exported from `pi-backend`.

Omitting options or an option value uses its default. Passing `null` for options or any option value is an argument error before any RPC request.

What it does, in order:

1. Checks the arguments. Nothing is sent if one is invalid.
2. Loads the merchant account and builds `process(merchant, serviceId, offset, limit)`, with the merchant's public key derived from the secret.
3. Simulates the call. With `mode: "simulate"` it stops here and resolves with the `ProcessResult` the call would produce.
4. With `mode: "submit"` (the default) it signs the call, sends it and waits for the result, then resolves with `{ txid, ledger, result }`. It can poll past the inclusion deadline to give the RPC server time to report the outcome. The transaction is sent only while at least 5 seconds (about one ledger close) of its validity window are left, so a send can't miss the last ledger that may include it; when the requests before it took longer, nothing is sent and the call fails with `rpc_error` (see the table). With `timeoutSecs` of 10 or less there is no such margin.
5. If the RPC confirms that the submitted transaction was included and its contract call failed with a trap, a resource limit failure or an insufficient refundable fee, the SDK can retry once. These failures can occur when a subscription falls due between simulation and inclusion.

   The SDK gives the RPC server up to 15 seconds, including requests, to reach the failed transaction's ledger and return a fresh simulation. A retry requires a readable ledger for both the failed transaction and the new simulation. If only the simulation's ledger is unreadable, the call fails with `unexpected_response`. The retry shares the first transaction's inclusion deadline. The SDK checks that at least 90 seconds remain before preparing the retry and just before sending it. If the window has run short when the retry is ready to send, the SDK reports the original failure without `firstAttempt`. After a resource limit failure, the retry is sent only if it reserves more of some resource (CPU instructions, read bytes or write bytes) than the first transaction, as when a subscription fell due in between, and there is no retry at all if the first transaction was prepared by the footprint guard (step 6), whose reservation evidently wasn't enough. A retry that isn't sent is reported like the other one: the original failure without `firstAttempt`. After `insufficient_refundable_fee`, the retry reserves up to 3x the simulated resource fee. The unused refundable fee is returned to the merchant.

   The first transaction incurred a fee and advanced the merchant's sequence number. Any subscription charges it attempted were rolled back. The retry's result or error carries the first transaction's `{ txid, detail }` as `firstAttempt`, including on errors while preparing the retry. The error's `message` also identifies the first attempt and its `detail` describes the failure that ended the call. Pass `retry: false` to turn the retry off.

6. Before signing (the first transaction in step 4 and the retry in step 5), the SDK prepares the transaction for charges that the simulation counted as `failed` but the network may allow. Pi's RPC currently simulates with a higher minimum account balance (1 Pi for an account without subentries) than the network enforces (0.98 Pi), so a charge that leaves a subscriber between the two fails in simulation and goes through on chain. A subscriber can also top up or approve again between simulation and inclusion. A transaction that wasn't prepared for such a charge can't write it, and the whole call fails on chain (`txFailed: invokeHostFunctionTrapped`) with nobody in the batch charged.

   So whenever the simulation reports `failed` > 0, the SDK makes the entries that the simulation only read writable: accounts, trustlines and contract data, but not contract instances or contract code. It reserves 600,000 more CPU instructions for each failed charge and, in write bytes, the current size of every entry the transaction can write (a charge that goes through also rewrites entries the simulation left unchanged, such as the subscriber's allowance), and adds the fee for those resources, computed from the network's ConfigSetting entries, before the headroom (50%, or 3x on a retry after `insufficient_refundable_fee`). It reads the entry sizes and the network settings with `getLedgerEntries` (one request, or one per 200 keys for a larger footprint), and if those requests fail or their reply can't be used, the first transaction is sent as simulated, without this preparation, and the result (or the error) says so in `footprintGuardError`, e.g. `"rpc_error: getLedgerEntries: ..."` (the retry in step 5 instead reports the failure, as `rpc_error` or `unexpected_response` with `firstAttempt`). Such a transaction fails on chain like an unprepared one if a charge counted as failed goes through, so log or alert on `footprintGuardError`, together with `firstAttempt`. `footprintGuardError` is also set, starting with `"fallback: "`, when the guard ran without an error but sent the first transaction as simulated (see the last paragraph of this step), e.g. `"fallback: widened transaction exceeds txMaxWriteBytes"`.

   Making entries writable only covers what the simulation read. The contract pays in native Pi through the native asset contract, which spends the subscriber's allowance, then debits the subscriber's account and credits the merchant's account. A charge that failed in simulation at the balance step never reached the merchant's account, and one that failed at the allowance step (for example an allowance the subscriber renews between simulation and inclusion) never reached the subscriber's account either. When no charge in the batch succeeded in simulation, such as a one-subscriber batch whose only charge hit the minimum balance, those accounts aren't in the simulated footprint at all. So the SDK also adds, as writable, the merchant's account and the account of each subscriber whose charge failed, unless they are already there. It finds those subscribers in the contract's `chg_fail` events and in the native asset contract's allowance entries that the simulation read (every attempted transfer reads its allowance first), so it doesn't depend on the RPC server returning events. For each added account it reserves its current size in read and write bytes, a read and a write entry, 50,000 CPU instructions and the larger transaction, and adds their fee the same way. A subscriber that is a contract address (not a `G...` account) holds its balance in the asset contract's storage and its entry isn't added. Nothing is added when no charge reached the asset contract (a charge that failed before the transfer, for example because the subscription's reserved amount was used up).

   The added fee grows with the whole batch, not only with the failed charges: it pays a write fee for each promoted entry (every account, trustline and contract data entry the simulation only read, so it grows with the subscribers the batch touches), write bytes for the current size of every entry the transaction can write, and 600,000 CPU instructions for each failed charge. At Pi Testnet's rates most of it is the per-entry and per-byte write fees, so a larger batch costs proportionally more than the about 0.0015 Pi measured for a two-subscriber batch with one failed charge. The per-transaction limits on written entries and bytes bound it; above them the transaction is sent as simulated (below). If the network settings the RPC server reports would make it more than 1 Pi, the SDK stops before signing with `fee_too_high`: such settings are implausible, and nothing is sent. The retry in step 5 does the same with its own simulation, and also when the first transaction's diagnostics show that it accessed an entry outside its footprint, even if the new simulation counts no failed charge.

   Pass `footprintGuard: false` to skip this preparation: the call is then always sent as simulated, and the extra `getLedgerEntries` requests aren't made. A transaction that then fails because it accessed an entry outside its footprint isn't retried (an unprepared retry would fail the same way for a second fee); other failures in step 5 still are.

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
| `transaction_not_confirmed` | A send was attempted and the outcome is unknown. This includes cases where the polling deadline passes after a send rejection or lookup with a different hash, or a lookup status that contradicts its decoded transaction result or contract return value. Look up `txid` before sending again. |
| `unexpected_response`, `rpc_error` | The RPC server answered with something the SDK couldn't read, or a request to it failed (or, before a retry, it didn't reach the failed transaction's ledger within 15 s, or didn't report which ledger it was at). An `rpc_error` with no `txid` can also mean that the transaction's validity window ended, or had less than 5 seconds left (step 4), before it could be sent because the requests before it were slow: nothing was sent, and the batch can be run again. An `unexpected_response` with a `txid` means the transaction was already sent (it may have succeeded): look it up before running the batch again. |

An error with `firstAttempt` comes from a call that retried: its first transaction was included and failed (no subscriber was charged), and the merchant paid its fee. That holds whatever the error, including those that otherwise mean nothing was sent (`simulation_failed`, `state_archived`, `fee_too_high`, `account_not_found`, `rpc_error`, or `unexpected_response` without a `txid`): they then come from preparing the retry, which wasn't sent. If the SDK attempted to send the retry, `txid` identifies that transaction even when the send request's outcome is unknown.

The merchant account pays the fee. On the default Pi Testnet contract a call has cost about 0.01 to 0.02 Pi. It grows with the number of subscriptions in the batch, and with rent: the contract extends the lifetime of every entry it touches, which costs more when entries are close to expiring. The SDK normally adds 50% headroom to the simulated resource fee (the unused refundable part is returned). The merchant pays a fee for each attempt included in a ledger. A retry after `insufficient_refundable_fee` can reserve up to 3x the simulated resource fee, plus the inclusion fee. If the balance cannot cover the amount reserved for a transaction, the RPC server can reject it with `transaction_rejected` (`txInsufficientBalance`).

**Don't run `process` at the same time as A2U payments from the same wallet.** Every transaction uses the sending account's next sequence number. If the merchant secret is also your app wallet's seed (the one you pass to `new PiNetwork(apiKey, walletPrivateSeed)`), a `process` call and an A2U payment can be built with the same sequence number. When that happens, only one can land. On Pi Testnet both outcomes happen:

- The payment lands first and `process` fails. If the payment had already landed when `process` was sent, that's right away, with `transaction_rejected` and `detail` `"txBadSeq"`. The RPC server can also accept the transaction while the sequence is still available and later drop it. When the polling deadline passes without confirmation, `process` reports `transaction_not_confirmed`. Verify the outcome by `txid` before running the batch again.
- `process` lands and the payment's `submitPayment` fails or times out.

To avoid it, run them one after the other (for example, run the scheduled `process` job when your server isn't sending payouts, or send both through one queue), or use a separate wallet for one of them.

**Don't let scheduled `process` runs overlap either.** Overlapping runs from the same wallet can take the same sequence number. Wait for the previous run to finish before starting another, including all batches if it processes multiple pages. On Pi Testnet, allow roughly the greater of `timeoutSecs` plus 45 seconds or 185 seconds when the RPC server is slow. The account lookup, simulation and submission can each take up to 30 seconds, and the footprint guard can make up to three additional 30-second requests before the first submission (it makes no further request once the transaction's validity window has ended). A short transaction validity window does not shorten these requests.

## Troubleshooting

### Error when creating a payment: "You need to complete the ongoing payment first to create a new one."

See documentation for the `getIncompleteServerPayments` above.

## Releasing

Run every check on the exact commit to publish (there is no CI): `yarn type-check`, `yarn build`, `yarn test` and `yarn test:e2e` (the end-to-end suite runs `process` against the built package and a local Soroban RPC emulator; `PI_E2E_SLOW=1` adds the real-time timeout cases). npm never allows republishing a version, so publish only after all of them pass.

1.x is released on npm's `next` tag first, so that projects on `latest` (0.1.3) aren't affected:

1. Set `version` in `package.json` to `1.0.0-rc.1`, run every check above, and publish it on the `next` tag: `npm publish --tag next`. Check that `npm view pi-backend dist-tags` still shows `latest: 0.1.3`.
2. Try the release candidate in a real app: pi-apps/demo#469 installs `pi-backend@1.0.0-rc.1` and runs its payment and subscription flows against Pi Testnet. Fix anything it finds and publish the next candidate (`1.0.0-rc.2`, ...) the same way.
3. When the candidate works, set `version` to `1.0.0`, date the `CHANGELOG.md` entry, run every check again and publish `1.0.0` on `next` as well (`npm publish --tag next`).
4. Later, when 1.x is announced as the default, move `latest` to it without republishing: `npm dist-tag add pi-backend@1.0.0 latest`.

If a published version's retry or footprint guard misbehaves, consumers can turn both off at once, per call, while a fix is prepared: `process(merchantSecret, serviceId, offset, limit, { ...options, retry: false, footprintGuard: false })` behaves like `process` without them (one transaction, sent as simulated; at most one fee per call). Give that as the immediate mitigation in the deprecation message or release notes.

If a published version turns out to be bad: deprecate it (`npm deprecate pi-backend@<version> "<reason>; use <fixed version>"`), publish a fixed patch version on the same tag, and keep `latest` on 0.1.3 (or point it back there with `npm dist-tag add pi-backend@0.1.3 latest` if it had already moved).
