# Changelog

## 1.0.0 (unreleased)

A new major version. Projects on 0.1.x are not affected: their `^0.1.3` range never resolves to 1.x, and 0.1.3 stays published. See "Upgrading from 0.1.x to 1.x" in the README.

Published under the npm `next` tag (`npm install pi-backend@next`). The default `latest` tag stays on 0.1.3 until 1.x is announced as the new default.

### Added

- `SmartContract.Subscription.process(merchantSecret, serviceId, offset, limit, options?)`: runs the Pi Subscription contract's `process` from your server. It signs with the merchant wallet's secret seed and sends the call straight to the Pi Soroban RPC server, so renewals can be collected by a scheduled job instead of through the Pi Browser. Same path and argument order as the client SDK's `Pi.SmartContract.Subscription.process`.
  - `serviceId`, `offset` and `limit` each take a number, a bigint or a string of digits.
  - The return type follows `options.mode`: `ProcessSubmitResult` for `"submit"` (the default), `ProcessResult` for `"simulate"`.
- `options.retry` for `SmartContract.Subscription.process` (off by default): retries once after a confirmed footprint trap when a fresh simulation gains the missing access. A retried call pays two fees; `firstAttempt` names the first transaction. See the README's known-issue note on the RPC's reserve mismatch.
- `options.footprintGuard` for `SmartContract.Subscription.process` (off by default): an interim mitigation for the RPC's reserve mismatch. Before signing, it makes writable only what a transfer that failed in simulation writes, within the network's limits and a 1 Pi bound on the signed fee increase; `guardFallback` says why it didn't widen.
- `PiSubscriptionError`, with a `code` for each failure and the contract error's name when the contract refuses a call.
- A CommonJS build (`dist/index.cjs`) next to the ES module build (`dist/index.js`), so both `import` and `require()` work.

### Breaking changes

- **Node.js 22.12 or later** is required. `@stellar/stellar-sdk` 16 needs Node.js 22 or later and its CommonJS build uses `require()` to load ES-module-only dependencies. Node.js 22 enables that support by default from 22.12. Apps on older Node.js can use 0.1.x.
- Pi Blockchain requests (Horizon and Soroban RPC) go through `@stellar/stellar-sdk` 16's `fetch`-based client instead of axios, so they no longer follow `HTTP_PROXY`/`HTTPS_PROXY` by default. To route them through a proxy, start Node.js 22.21+ or 24.5+ with `NODE_USE_ENV_PROXY=1` or `--use-env-proxy` (24.0–24.4: only `NODE_USE_ENV_PROXY=1`); on Node.js 22.12–22.20 and 23.x, set undici's `EnvHttpProxyAgent` as the global dispatcher (see the README's upgrade notes). Pi Platform API requests still use axios.
- `SmartContract.Subscription.process` refuses an `rpcUrl` that carries credentials (`user:password@`) with `invalid_rpc_url`, before any request; the error doesn't include the URL.
- The `PiNetwork` constructor no longer takes a third `options` argument (`{ baseUrl }`); the Platform API URL is always `https://api.minepi.com`.
- Payment methods throw `PiPaymentError` (with a `code`) instead of plain `Error`s or raw axios errors, and validate their arguments up front (e.g. `missing_api_key`, `invalid_wallet_private_seed`).

### Changed

- Dependencies: `@stellar/stellar-sdk` ^14.5.0 → ~16.4.1 (the Stellar SDK's LTS line) and `axios` ^1.8.4 → ^1.21.1.

### Fixed

- `npm audit` reports no vulnerabilities: `@stellar/stellar-sdk` 16 replaces the `toml` package (high-severity advisories) with `smol-toml`, and Pi Platform API requests use `axios` 1.21.1 or later.

- The package's config file is found when the package is loaded as an ES module.
- Dependencies are no longer bundled into the build, so the Stellar SDK's own `require()` calls keep working.
- The type declarations resolve for CommonJS under TypeScript's `node10` and `node16` modes and for ES modules under `nodenext` and `bundler` (checked with TypeScript 5.6). The bare `types` and `utils` imports are now relative, and relative imports carry `.js` extensions. CommonJS consumers using conditional exports get their own declarations in `dist/cjs/`, avoiding TS1479 when TypeScript requires a CommonJS declaration.

## 0.1.3

The version current users run. Node.js versions older than 20 are supported. A2U payments only.
