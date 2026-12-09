# Changelog

## 1.0.0 (unreleased)

A new major version. Projects on 0.1.x are not affected: their `^0.1.3` range never resolves to 1.x, and 0.1.3 stays published. See "Upgrading from 0.1.x to 1.x" in the README.

Published under the npm `next` tag (`npm install pi-backend@next`). The default `latest` tag stays on 0.1.3 until 1.x is announced as the new default.

### Added

- `SmartContract.Subscription.process(merchantSecret, serviceId, offset, limit, options?)`: runs the Pi Subscription contract's `process` from your server. It signs with the merchant wallet's secret seed and sends the call straight to the Pi Soroban RPC server, so renewals can be collected by a scheduled job instead of through the Pi Browser. Same path and argument order as the client SDK's `Pi.SmartContract.Subscription.process`.
  - `serviceId`, `offset` and `limit` each take a number, a bigint or a string of digits.
  - `options.rpcUrl` may carry HTTP Basic credentials (`https://user:password@host/`). They are sent as an `Authorization` header, since the Stellar SDK's fetch client refuses URLs with credentials, and they are removed from error details. They need an `https:` URL (`http:` only to `localhost`, `127.0.0.0/8` or `[::1]`; otherwise `invalid_rpc_url`), and with them a redirect from the RPC server is reported as `rpc_error` instead of being followed, so the header can't reach another server.
  - The return type follows `options.mode`: `ProcessSubmitResult` for `"submit"` (the default), `ProcessResult` for `"simulate"`.
- `PiSubscriptionError`, with a `code` for each failure and the contract error's name when the contract refuses a call.
- A CommonJS build (`dist/index.cjs`) next to the ES module build (`dist/index.js`), so both `import` and `require()` work.

### Breaking changes

- **Node.js 22.12 or later** is required: `@stellar/stellar-sdk` 16 needs Node.js 22, and `require("pi-backend")` loads ES-module-only dependencies, which Node.js supports from 22.12.
- The `PiNetwork` constructor no longer takes a third `options` argument (`{ baseUrl }`); the Platform API URL is always `https://api.minepi.com`.
- Payment methods throw `PiPaymentError` (with a `code`) instead of plain `Error`s or raw axios errors, and validate their arguments up front (e.g. `missing_api_key`, `invalid_wallet_private_seed`).

### Changed

- Dependencies: `@stellar/stellar-sdk` ^14.5.0 → ^16.4.1 (the Stellar SDK's LTS line) and `axios` ^1.8.4 → ^1.21.1. Loading 1.x on Node.js older than 22.12 throws an error that says so.
- Pi Blockchain requests (Horizon and Soroban RPC) go through `@stellar/stellar-sdk` 16's `fetch`-based client instead of axios, so they no longer follow `HTTP_PROXY`/`HTTPS_PROXY` by default (see "Proxies" in the README's upgrade notes). Pi Platform API requests still use axios.

### Fixed

- `npm audit` reported no vulnerabilities at release time: `@stellar/stellar-sdk` 16 replaces the `toml` package (high-severity advisories) with `smol-toml`, and `axios` requires 1.21.1 or later. (`@stellar/stellar-sdk` pins its own copy of `axios`, currently 1.20.0, for its network requests; a later advisory against it is fixed by updating the Stellar SDK, or with an `overrides` entry in your app.)
- The package's config file is found when the package is loaded as an ES module.
- Dependencies are no longer bundled into the build, so the Stellar SDK's own `require()` calls keep working.
- The type declarations resolve in TypeScript's `node10`, `node16`, `nodenext` and `bundler` modes, with or without `skipLibCheck`. The bare `types` and `utils` imports are now relative, and relative imports carry `.js` extensions. CommonJS consumers using conditional exports get their own declarations in `dist/cjs/`, avoiding TS1479 when TypeScript requires a CommonJS declaration.

## 0.1.3

The version current users run. Node.js versions older than 20 are supported. A2U payments only.
