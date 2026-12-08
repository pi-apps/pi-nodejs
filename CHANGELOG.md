# Changelog

## 1.0.0 (unreleased)

A new major version. Projects on 0.1.x are not affected: their `^0.1.3` range never resolves to 1.x, and 0.1.3 stays published. See "Upgrading from 0.1.x to 1.x" in the README.

Published under the npm `next` tag (`npm install pi-backend@next`). The default `latest` tag stays on 0.1.3 until 1.x is announced as the new default.

### Added

- `SmartContract.Subscription.process(merchantSecret, serviceId, offset, limit, options?)`: runs the Pi Subscription contract's `process` from your server. It signs with the merchant wallet's secret seed and sends the call straight to the Pi Soroban RPC server, so renewals can be collected by a scheduled job instead of through the Pi Browser. Same path and argument order as the client SDK's `Pi.SmartContract.Subscription.process`.
  - `serviceId`, `offset` and `limit` each take a number, a bigint or a string of digits.
  - The return type follows `options.mode`: `ProcessSubmitResult` for `"submit"` (the default), `ProcessResult` for `"simulate"`.
- `PiSubscriptionError`, with a `code` for each failure and the contract error's name when the contract refuses a call.
- `process` can retry once when the RPC confirms an included contract call failed with a trap, a resource limit failure or an insufficient refundable fee. These failures can occur when a subscription falls due after simulation. It gives the RPC server up to 15 s to reach the failed transaction's ledger and return a fresh simulation. It resends inside the first transaction's validity window with at least 90 s remaining. After `insufficient_refundable_fee` the retry reserves up to 3x the simulated resource fee instead of 1.5x. The failed transaction advances the merchant's sequence number and incurs a fee. Any subscription charges it attempted are rolled back. The window is checked again right before the retry is sent; if it has run short by then, the retry isn't sent and the call fails as if it hadn't retried (no `firstAttempt`). There is no retry when the RPC server doesn't report a readable ledger for the failed transaction, and the retry isn't sent (`unexpected_response`) when its simulation doesn't report one. Whenever there was a retry, `firstAttempt` (`{ txid, detail }`, new `PiSubscriptionFirstAttempt` type) names the first transaction, whose fee was paid: on `ProcessSubmitResult` when the retry succeeds, and on the error when it fails (the error's `message` says so too; `detail` keeps its exact value). `options.retry: false` turns the retry off.
- `process` accepts `footprintGuard: false` to turn off the preparation described below (default on).
- `process` accepts `maxFee` (stroops: a number, a bigint or a string of digits, at least the 100000 stroop inclusion fee): the most one attempt may cost, inclusion fee plus declared resource fee after headroom and footprint guard widening. An attempt above it is not signed or sent and the call fails with `fee_too_high` (with `firstAttempt` when it is the retry). It is per attempt, so a call that retries can cost up to twice `maxFee`. Unset by default; setting it is recommended.
- `process` prepares a transaction for charges that the simulation counted as failed but the network may allow (Pi's RPC simulates with a higher minimum balance than the network enforces, and a subscriber can top up between simulation and inclusion). Without this, such a charge made the whole call trap on chain and nobody in the batch was charged. When the simulation reports `failed` > 0, the read-only accounts, trustlines and contract data entries (not contract instances or code) become writable, the current size of every entry the transaction can write is added to the write bytes, 600,000 CPU instructions are added for each failed charge, and the fee for these resources, computed from the network's ConfigSetting entries, is added before the headroom (50%, or 3x on a retry after `insufficient_refundable_fee`). The retry does the same, and also when the first transaction's diagnostics show an access outside its footprint. If the prepared transaction would exceed a per-transaction network limit or the fee a transaction can carry, or the network doesn't publish the fee settings, it is sent as simulated; process such a batch in smaller ranges. The added fee grows with every entry the batch can write, not only with the failed charges; if the reported network settings would make it more than 1 Pi, `process` stops before signing with `fee_too_high`. When the guard's `getLedgerEntries` requests fail, the first transaction is sent as simulated and `footprintGuardError` on the result or the error says why.
- `process` doesn't retry after a resource limit failure when the first transaction was widened by the footprint guard, or when the retry would reserve no more resources than the first; nor after an access outside the footprint with `footprintGuard: false`. Each would fail the same way for a second fee.
- `process` sends the first transaction only while at least 5 s of its validity window are left (for `timeoutSecs` above 10); otherwise nothing is sent and it fails with `rpc_error`.
- `process` rejects `null` options and `null` option values before contacting the RPC server. It defaults to submit mode when mode is omitted. A send rejection or lookup result with a different transaction hash (or, without a hash, a different or missing envelope) leaves the outcome unconfirmed, as does a lookup status that contradicts its decoded transaction result or contract return value. The SDK polls for the sent transaction and reports `transaction_not_confirmed` if it cannot confirm the outcome.
- `transaction_failed` now says why the transaction failed in more detail: `detail` is `txFailed: <contract call result>` (e.g. `txFailed: invokeHostFunctionTrapped`) instead of `txFailed` when the contract call failed, and `"unreadable transaction result"` instead of `undefined` when the result can't be read. (Only relevant if you tried an earlier build of 1.0.0.)
- A CommonJS build (`dist/index.cjs`) next to the ES module build (`dist/index.js`), so both `import` and `require()` work.

### Breaking changes

- **Node.js 20 or later** is required (`@stellar/stellar-sdk` 14).
- The `PiNetwork` constructor no longer takes a third `options` argument (`{ baseUrl }`); the Platform API URL is always `https://api.minepi.com`.
- Payment methods throw `PiPaymentError` (with a `code`) instead of plain `Error`s or raw axios errors, and validate their arguments up front (e.g. `missing_api_key`, `invalid_wallet_private_seed`).

### Fixed

- Requests to the Soroban RPC server made by `process` are aborted when they time out, so their connections are closed instead of being left reading a response that never ends.
- `Subscription.process`: the retry also reads the inner result of a fee-bump around the sent transaction; a getTransaction reply whose envelope isn't the sent transaction is polled again, `latestLedger` must be a valid ledger number in getLedgerEntries answers, and each returned entry must be the one its key names.
- The package's config file is found when the package is loaded as an ES module.
- Dependencies are no longer bundled into the build, so the Stellar SDK's own `require()` calls keep working.

## 0.1.3

The version current users run. Node.js versions older than 20 are supported. A2U payments only.
