// @stellar/stellar-sdk 16 sends Horizon and Soroban RPC requests with Node.js's built-in fetch, which ignores
// HTTP_PROXY/HTTPS_PROXY unless Node.js is told to use them. A server that needs the proxy then fails every Pi
// Blockchain request (unknown_error from submitPayment, rpc_error from process) with no hint why. This warns once per
// process when a proxy variable is set and nothing routes fetch through it. The proxy's value is never printed: it can
// carry credentials.

// The key Node.js's fetch (bundled undici) reads its global dispatcher from. Set by undici's setGlobalDispatcher, and
// by Node.js itself on the first fetch: an EnvHttpProxyAgent when it was told to use the proxy variables, a plain
// Agent otherwise.
const GLOBAL_DISPATCHER = Symbol.for("undici.globalDispatcher.1");

let warned = false;

// Which Node.js versions route fetch through the proxy variables when asked: NODE_USE_ENV_PROXY=1 from 22.21 and
// 24.0, the --use-env-proxy flag from 22.21 and 24.5. Earlier versions (22.12-22.20, 23.x) ignore both.
export const envProxySupport = (version: string): { variable: boolean; flag: boolean } => {
  const [major, minor] = version.split(".").map(Number);
  const from = (m22: number, m24: number) => (major === 22 && minor >= m22) || (major === 24 && minor >= m24) || major > 24;
  return { variable: from(21, 0), flag: from(21, 5) };
};

export const proxyIgnoredByFetch = (
  env: NodeJS.ProcessEnv = process.env,
  execArgv: readonly string[] = process.execArgv,
  dispatcher: unknown = (globalThis as Record<symbol, unknown>)[GLOBAL_DISPATCHER],
  nodeVersion: string = process.versions.node
): boolean => {
  if (!(env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy)) return false;
  const support = envProxySupport(nodeVersion);
  if (support.variable && env.NODE_USE_ENV_PROXY === "1") return false;
  if (support.flag && [...execArgv, ...(env.NODE_OPTIONS ?? "").split(/\s+/)].includes("--use-env-proxy")) return false;
  // A dispatcher the app set (an undici EnvHttpProxyAgent or ProxyAgent, for example) decides on its own.
  const name = (dispatcher as { constructor?: { name?: unknown } } | undefined)?.constructor?.name;
  return dispatcher === undefined || name === "Agent";
};

export const warnIfProxyIgnored = (): void => {
  if (warned || !proxyIgnoredByFetch()) return;
  warned = true;
  process.emitWarning(
    "HTTP_PROXY or HTTPS_PROXY is set, but pi-backend's Pi Blockchain requests (Horizon, Soroban RPC) use Node.js's fetch, " +
      "which doesn't go through it: start Node.js with NODE_USE_ENV_PROXY=1 (Node.js 22.21+ or 24+) or set an undici " +
      "proxy dispatcher (see \"Proxies\" in the pi-backend README). Ignore this if those hosts are reached directly.",
    { code: "PI_BACKEND_PROXY_IGNORED" }
  );
};
