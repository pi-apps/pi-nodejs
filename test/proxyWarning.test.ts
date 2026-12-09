import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { envProxySupport, proxyIgnoredByFetch, warnIfProxyIgnored } from "../src/proxyWarning.js";

class Agent {}
class EnvHttpProxyAgent {}

describe("proxy warning", () => {
  it("says fetch ignores a proxy variable only when nothing routes it through the proxy", () => {
    const proxy = { HTTPS_PROXY: "http://user:pass@proxy.example:3128" };
    const v = "24.14.0";
    assert.equal(proxyIgnoredByFetch({}, [], undefined, v), false, "no proxy variable");
    assert.equal(proxyIgnoredByFetch(proxy, [], undefined, v), true, "proxy set, fetch not used yet");
    assert.equal(proxyIgnoredByFetch({ http_proxy: "http://p:1" }, [], new Agent(), v), true, "Node.js's default dispatcher");
    assert.equal(proxyIgnoredByFetch({ ...proxy, NODE_USE_ENV_PROXY: "1" }, [], undefined, v), false, "NODE_USE_ENV_PROXY");
    assert.equal(proxyIgnoredByFetch(proxy, ["--use-env-proxy"], undefined, v), false, "--use-env-proxy");
    assert.equal(proxyIgnoredByFetch({ ...proxy, NODE_OPTIONS: "--max-old-space-size=512 --use-env-proxy" }, [], undefined, v), false);
    assert.equal(proxyIgnoredByFetch(proxy, [], new EnvHttpProxyAgent(), v), false, "a dispatcher the app set");
  });

  it("doesn't count NODE_USE_ENV_PROXY or --use-env-proxy on Node.js versions that ignore them", () => {
    const proxy = { HTTPS_PROXY: "http://p:1" };
    for (const [version, variable, flag] of [
      ["22.12.0", false, false],
      ["22.20.0", false, false],
      ["22.21.0", true, true],
      ["23.11.1", false, false],
      ["24.0.0", true, false],
      ["24.4.1", true, false],
      ["24.5.0", true, true],
      ["25.0.0", true, true],
    ] as const) {
      assert.deepEqual(envProxySupport(version), { variable, flag }, version);
      assert.equal(proxyIgnoredByFetch({ ...proxy, NODE_USE_ENV_PROXY: "1" }, [], undefined, version), !variable, `${version} variable`);
      assert.equal(proxyIgnoredByFetch(proxy, ["--use-env-proxy"], undefined, version), !flag, `${version} flag`);
    }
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
