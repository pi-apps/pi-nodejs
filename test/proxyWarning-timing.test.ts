// Its own file, so its own process: warnIfProxyIgnored warns once per process.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as StellarSdk from "@stellar/stellar-sdk";
import PiNetwork from "../src/index.js";
import { proxyIgnoredByFetch } from "../src/proxyWarning.js";
describe("proxy warning timing in PiNetwork", () => {
  it("warns at the first Horizon client, not when PiNetwork is constructed", (t) => {
    const saved = process.env.HTTPS_PROXY;
    process.env.HTTPS_PROXY = "http://proxy.example:3128";
    t.after(() => (saved === undefined ? delete process.env.HTTPS_PROXY : (process.env.HTTPS_PROXY = saved)));
    const codes: string[] = [];
    t.mock.method(process, "emitWarning", (_message: string, options?: { code?: string }) => codes.push(options?.code ?? ""));
    if (!proxyIgnoredByFetch()) {
      t.skip("this process routes fetch through a proxy");
      return;
    }
    const pi = new PiNetwork("k".repeat(64), StellarSdk.Keypair.random().secret());
    assert.equal(codes.length, 0, "an app may set its proxy dispatcher after constructing PiNetwork");
    (pi as unknown as { getHorizonClient: (network: string) => unknown }).getHorizonClient("Pi Testnet");
    assert.ok(codes.includes("PI_BACKEND_PROXY_IGNORED"));
  });
});
