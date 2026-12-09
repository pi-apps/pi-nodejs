# Changelog

## 1.0.0 (unreleased)

A new major version. Projects on 0.1.x are not affected: their `^0.1.3` range never resolves to 1.x, and 0.1.3 stays published. See "Upgrading from 0.1.x to 1.x" in the README.

Published under the npm `next` tag (`npm install pi-backend@next`). The default `latest` tag stays on 0.1.3 until 1.x is announced as the new default.

### Added

- `SmartContract.Subscription.process(merchantSecret, serviceId, offset, limit, options?)`: runs the Pi Subscription contract's `process` from your server. It signs with the merchant wallet's secret seed and sends the call straight to the Pi Soroban RPC server, so renewals can be collected by a scheduled job instead of through the Pi Browser. Same path and argument order as the client SDK's `Pi.SmartContract.Subscription.process`.
  - `serviceId`, `offset` and `limit` each take a number, a bigint or a string of digits.
  - `options.rpcUrl` may carry HTTP Basic credentials (`https://user:password@host/`). They are sent as an `Authorization` header, since the Stellar SDK's fetch client refuses URLs with credentials, and they are removed from error details.
  - The return type follows `options.mode`: `ProcessSubmitResult` for `"submit"` (the default), `ProcessResult` for `"simulate"`.
- `PiNetwork.resubmitPayment(paymentId, envelopeXdr)`: sends again the signed envelope an earlier payment error carried (`PiPaymentError.envelopeXdr`), for example after a restart, when no instance remembers the transaction. It signs nothing: the envelope must be your app wallet's signed transaction for that payment (amount, destination, memo, network; else `envelope_mismatch`), and one whose `maxTime` has passed is refused with `envelope_expired`. Same sequence number, so it lands at most once. Horizon's answer is checked as for `submitPayment`, and a rejection keeps the guard (an earlier copy may have landed).
- `PiNetwork.cancelPayment(paymentId, sentTransaction?)`: an optional second argument, the transaction an earlier payment error carried (`{ txid, maxTime }` or `{ envelopeXdr }`). An instance that doesn't remember the transaction (after a restart, in another process, or more than 24 hours after the window) then runs the same checks before cancelling as for one it remembers: `payment_tx_present` until `maxTime` (plus 10 s) has passed, then a Horizon lookup (on chain as successful: `payment_tx_present`; failed, or not found once Horizon's ledgers are past `maxTime`: cancel; anything else: `unknown_error`). An envelope is checked as `resubmitPayment` checks it (`envelope_mismatch`); a malformed value throws the new `invalid_sent_transaction` before any request. When the platform links a transaction to the payment, the cancel is left to the platform as before. Without the argument nothing changes.
- `PiSubscriptionError`, with a `code` for each failure and the contract error's name when the contract refuses a call.
- A CommonJS build (`dist/index.cjs`) next to the ES module build (`dist/index.js`), so both `import` and `require()` work.

### Breaking changes

- **Node.js 22.12 or later** is required. `@stellar/stellar-sdk` 16 needs Node.js 22 or later and its CommonJS build uses `require()` to load ES-module-only dependencies. Node.js 22 enables that support by default from 22.12. Apps on older Node.js can use 0.1.x.
- Pi Blockchain requests (Horizon and Soroban RPC) go through `@stellar/stellar-sdk` 16's `fetch`-based client instead of axios, so they no longer follow `HTTP_PROXY`/`HTTPS_PROXY` by default. To route them through a proxy, start Node.js 22.21+ or 24.5+ with `NODE_USE_ENV_PROXY=1` or `--use-env-proxy` (24.0–24.4: only `NODE_USE_ENV_PROXY=1`). Node.js 22.12–22.20 and 23.x support neither; there, upgrade Node.js or set undici's `EnvHttpProxyAgent` as the global dispatcher in your app (see the README's upgrade notes). Pi Platform API requests still use axios.
- The `PiNetwork` constructor no longer takes a third `options` argument (`{ baseUrl }`); the Platform API URL is always `https://api.minepi.com`.
- Payment methods throw `PiPaymentError` (with a `code`) instead of plain `Error`s or raw axios errors, and validate their arguments up front (e.g. `missing_api_key`, `invalid_wallet_private_seed`).

### Fixed

- Payments: a Horizon rejection or success whose envelope or result XDR doesn't match the sent transaction is reported as `unknown_error` with the `txid` (the guard stays). `cancelPayment` refuses with `payment_tx_present` while the sent transaction may still be included, `submitPayment` is refused while a `cancelPayment` for the same payment is running, `cancelPayment` also looks the sent transaction up on Horizon once its window has ended (refusing when it is on chain as successful; a not-found answer counts only once Horizon's latest ledger closed at or after the window; a second lookup must still find nothing; any other answer is `unknown_error`) and never cancels a payment whose submit Horizon confirmed, `completePayment` lifts the guard only for the sent transaction and a verified completion, and malformed platform states throw `unknown_error`.
- A Horizon HTTP 400 counts as a definite rejection (its result code is reported and the payment may be submitted again) only when it carries the transaction result code together with the envelope and result XDR of the sent transaction, and they agree. A 400 without them is `unknown_error` with the `txid`, and the guard stays.
- Errors about a transaction the SDK signed (`unknown_error` and `payment_already_has_linked_txid` from `submitPayment`, `payment_tx_present` and `unknown_error` from `cancelPayment`) carry the transaction's `maxTime` (Unix seconds) and its signed envelope (`envelopeXdr`, base64 XDR; no secret in it) next to the `txid`, so an app can wait out the validity window, or resubmit the same transaction with `resubmitPayment`, even after a restart.
- Only the platform's cancel refusals (`payment_not_found`, `forbidden`, `already_completed`, `cancelled_payment`, `payment_tx_present`) count as a decision on a cancel. Another 4xx (an authentication failure, a rate limit) no longer lifts the refusal left by an earlier cancel that got no decision.
- A `PiNetwork` instance forgets a sent transaction 24 hours after its validity window has ended, and a cancel that got no decision 24 hours after it ended, so a long-running server doesn't keep them forever. Until then, the guards stay. A transaction Horizon confirmed is never forgotten: its payment is paid, so `submitPayment` and `cancelPayment` keep refusing it until `completePayment` confirms the completion.
- An `unknown_error` from `completePayment` or `cancelPayment` after the request was sent (the 20 s deadline every Platform request has, a lost connection, an unreadable answer) says in its message that the payment may have been completed or cancelled, and to check it with `getPayment` before calling again.
- `submitPayment` always reads the payment again before paying, so a payment cancelled or completed after `createPayment` isn't paid, and refuses an answer without a status, and a Horizon base fee above 1 Pi. Answers to `getPayment`, `completePayment` and `cancelPayment` must be for the requested payment. Platform requests have a hard deadline (a body that trickles in no longer hangs a call), `getIncompleteServerPayments` reports the platform's error code, and Horizon's payment result codes (`op_underfunded`, `op_no_destination`, ...) have messages.

- A `PiNetwork` instance no longer exposes the wallet seed or the API key to `util.inspect`, `JSON.stringify` or `Object.keys`. Payment ids are URL-encoded, and an id that is empty, not a string, `.` or `..` throws `payment_not_found` without a request.
- `submitPayment` also requires the Horizon answer to carry the ledger that closed the transaction (a positive integer) before it reports success; otherwise it throws `unknown_error` with the `txid`.
- After a `cancelPayment` request that got no decision from the platform (timeout, dropped connection, unreadable answer), `submitPayment` for that payment throws `unknown_error` until a `cancelPayment` call gets a decision (or the platform shows the payment cancelled or completed), so a cancel the platform applies late can't be followed by a payment.

- `submitPayment` throws `cancelled_payment` or `already_completed` for a payment the platform has closed (`payment_already_has_linked_txid` with the `txid` when it also links a transaction), and a `PiNetwork` instance no longer sends a second transaction for a payment it already sent one for (it throws `payment_already_has_linked_txid` with the earlier `txid`; concurrent calls share one outcome).
- A2U `submitPayment` gives up on a Horizon request that doesn't answer (20 s; 60 s for the submission itself) instead of waiting forever. After the submission it throws `unknown_error` with the signed `txid`. A Horizon answer with result codes is reported as a rejection only when its status is 400, and an unexpected shape no longer loses the `txid`.
- The payment methods throw a `PiPaymentError` with a `code` for platform answers they can't read (a proxy's HTML or `null` body, or a 200 answer without the expected fields). `submitPayment` refuses a platform answer for another payment than the one asked for.
- Horizon requests made for A2U payments are aborted when they time out, so their connections are closed instead of being left reading a response that never ends.
- `@stellar/stellar-sdk` 16 replaces the `toml` package with `smol-toml`. Pi Platform API requests use `axios` 1.21.1 or later. Stellar SDK 16.4.1 installs a separate copy of `axios` 1.20.0 for its opt-in axios entry points. Pi Blockchain requests use the Stellar SDK's default fetch client.
- `submitPayment` verifies that Horizon confirmed the signed transaction. When submission fails after signing, `PiPaymentError` preserves the signed transaction hash for recovery.
- Removing URL credentials from a `PiSubscriptionError`'s `detail` no longer runs past the end of a URL without credentials to a later `@` (for example in JSON text), which removed unrelated text.
- The package's config file is found when the package is loaded as an ES module.
- Dependencies are no longer bundled into the build, so the Stellar SDK's own `require()` calls keep working.

## 0.1.3

The version current users run. Node.js versions older than 20 are supported. A2U payments only.
