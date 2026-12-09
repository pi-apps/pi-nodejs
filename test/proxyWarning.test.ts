import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { proxyIgnoredByFetch, warnIfProxyIgnored } from "../src/proxyWarning.js";

class Agent {}
class EnvHttpProxyAgent {}

describe("proxy warning", () => {
  it("says fetch ignores a proxy variable only when nothing routes it through the proxy", () => {
    const proxy = { HTTPS_PROXY: "http://user:pass@proxy.example:3128" };
    assert.equal(proxyIgnoredByFetch({}, [], undefined), false, "no proxy variable");
    assert.equal(proxyIgnoredByFetch(proxy, [], undefined), true, "proxy set, fetch not used yet");
    assert.equal(proxyIgnoredByFetch({ http_proxy: "http://p:1" }, [], new Agent()), true, "Node.js's default dispatcher");
    assert.equal(proxyIgnoredByFetch({ ...proxy, NODE_USE_ENV_PROXY: "1" }, [], undefined), false, "NODE_USE_ENV_PROXY");
    assert.equal(proxyIgnoredByFetch(proxy, ["--use-env-proxy"], undefined), false, "--use-env-proxy");
    assert.equal(proxyIgnoredByFetch({ ...proxy, NODE_OPTIONS: "--max-old-space-size=512 --use-env-proxy" }, [], undefined), false);
    assert.equal(proxyIgnoredByFetch(proxy, [], new EnvHttpProxyAgent()), false, "a dispatcher the app set");
  });

  it("warns once per process, without the proxy's value", (t) => {
    const saved = process.env.HTTPS_PROXY;
    process.env.HTTPS_PROXY = "http://user:secret-proxy-pass@proxy.example:3128";
    t.after(() => (saved === undefined ? delete process.env.HTTPS_PROXY : (process.env.HTTPS_PROXY = saved)));
    const warnings: Array<{ message: string; code?: string }> = [];
    t.mock.method(process, "emitWarning", (message: string, options?: { code?: string }) =>
      warnings.push({ message, code: options?.code })
    );
    if (!proxyIgnoredByFetch()) {
      t.skip("this process routes fetch through a proxy");
      return;
    }
    warnIfProxyIgnored();
    warnIfProxyIgnored();
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0].code, "PI_BACKEND_PROXY_IGNORED");
    assert.ok(!warnings[0].message.includes("secret-proxy-pass") && !warnings[0].message.includes("proxy.example"));
  });
});
