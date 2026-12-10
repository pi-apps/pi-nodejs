import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import * as StellarSdk from "@stellar/stellar-sdk";
import { SmartContract } from "../src/subscription.js";
import { PiSubscriptionError } from "../src/PiSubscriptionError.js";

// Subscription.process against a local Soroban RPC stub that requires HTTP Basic authentication, with the
// credentials given in rpcUrl (https://user:pass@host/...). They must reach the server as an Authorization header,
// never as part of the request URL, and never appear in an error.

const { xdr } = StellarSdk;
const merchant = StellarSdk.Keypair.random();
const CONTRACT = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 3));
const RESULT = { charged: 1, failed: 0, skipped: 2, total: 3 };
// Synthetic credentials. The password has characters that must be percent-encoded in a URL.
const USER = "rpc-user";
const PASSWORD = "s3cr:et@/pw";
const EXPECTED_AUTH = `Basic ${Buffer.from(`${USER}:${PASSWORD}`).toString("base64")}`;

const processResultScVal = () =>
  StellarSdk.nativeToScVal(RESULT, {
    type: {
      charged: ["symbol", "u32"],
      failed: ["symbol", "u32"],
      skipped: ["symbol", "u32"],
      total: ["symbol", "u32"],
    },
  });

const accountEntryXdr = () =>
  xdr.LedgerEntryData.account(
    new xdr.AccountEntry({
      accountId: merchant.xdrAccountId(),
      balance: xdr.Int64.fromString("1000000000"),
      seqNum: xdr.Int64.fromString("10"),
      numSubEntries: 0,
      inflationDest: null,
      flags: 0,
      homeDomain: "",
      thresholds: Buffer.from([1, 0, 0, 0]),
      signers: [],
      ext: new xdr.AccountEntryExt(0),
    })
  ).toXDR("base64");

const resultMetaXdr = () =>
  new xdr.TransactionMeta(
    3,
    new xdr.TransactionMetaV3({
      ext: new xdr.ExtensionPoint(0),
      txChangesBefore: [],
      operations: [],
      txChangesAfter: [],
      sorobanMeta: new xdr.SorobanTransactionMeta({
        ext: new xdr.SorobanTransactionMetaExt(0),
        events: [],
        returnValue: processResultScVal(),
        diagnosticEvents: [],
      }),
    })
  ).toXDR("base64");

// The hash of the transaction the SDK sent with sendTransaction.
const sentHash = () => {
  const send = requests.find((r) => r.method === "sendTransaction");
  assert.ok(send, "no transaction was sent");
  return new StellarSdk.Transaction(send.params.transaction as string, "Pi Testnet").hash().toString("hex");
};

type Request = { method: string; url: string; authorization: string | undefined; params: Record<string, unknown> };

let server: http.Server;
let port: number;
let requests: Request[];
let failSimulation: boolean;
let simulationError: string | undefined;
// When set, the stub answers this RPC method with a 307 to `location`, `times` times, after checking the credentials.
let redirect: { method: string; times: number; location: string } | undefined;

const reply = (request: Request): Record<string, unknown> => {
  switch (request.method) {
    case "getLedgerEntries":
      return { result: { latestLedger: 100, entries: [{ key: request.params.keys, xdr: accountEntryXdr() }] } };
    case "simulateTransaction":
      if (failSimulation) return { error: { code: -32603, message: "internal error" } };
      if (simulationError) return { result: { latestLedger: 100, error: simulationError } };
      return {
        result: {
          latestLedger: 100,
          minResourceFee: "1000",
          transactionData: new StellarSdk.SorobanDataBuilder().build().toXDR("base64"),
          results: [{ auth: [], xdr: processResultScVal().toXDR("base64") }],
        },
      };
    case "sendTransaction":
      return { result: { status: "PENDING", hash: sentHash(), latestLedger: 100 } };
    case "getTransaction":
      return {
        result: {
          status: "SUCCESS",
          txHash: sentHash(),
          latestLedger: 101,
          ledger: 101,
          resultMetaXdr: resultMetaXdr(),
        },
      };
    default:
      return { error: { code: -32601, message: `method not found: ${request.method}` } };
  }
};

const handle = (req: http.IncomingMessage, res: http.ServerResponse) => {
  {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const rpc = JSON.parse(body) as { id: unknown; method: string; params: Record<string, unknown> };
      const request = {
        method: rpc.method,
        url: req.url ?? "",
        authorization: req.headers.authorization,
        params: rpc.params,
      };
      requests.push(request);
      if (request.authorization !== EXPECTED_AUTH) {
        res.writeHead(401, { "Content-Type": "text/plain", "WWW-Authenticate": 'Basic realm="rpc"' });
        res.end("unauthorized");
        return;
      }
      if (redirect && redirect.method === request.method && redirect.times > 0) {
        redirect.times -= 1;
        res.writeHead(307, { Location: redirect.location });
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, ...reply(request) }));
    });
  }
};

before(async () => {
  server = http.createServer(handle);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  requests = [];
  failSimulation = false;
  simulationError = undefined;
  redirect = undefined;
});

// Another origin (another port) that records the Authorization header of whatever reaches it.
const startOtherServer = async () => {
  const reached: Array<string | undefined> = [];
  const other = http.createServer((req, res) => {
    reached.push(req.headers.authorization);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }));
  });
  await new Promise<void>((resolve) => other.listen(0, "127.0.0.1", resolve));
  const location = `http://127.0.0.1:${(other.address() as AddressInfo).port}/collect`;
  const close = () => new Promise<void>((resolve) => other.close(() => resolve()));
  return { reached, location, close };
};

const authUrl = (user = USER, password = PASSWORD, path = "/soroban/rpc") =>
  `http://${encodeURIComponent(user)}:${encodeURIComponent(password)}@127.0.0.1:${port}${path}`;
const options = (rpcUrl = authUrl()) => ({ rpcUrl, networkPassphrase: "Pi Testnet", contractAddress: CONTRACT });

// Neither the raw nor the percent-encoded credentials may appear anywhere in the error.
const assertNoCredentials = (err: PiSubscriptionError) => {
  const text = [err.message, err.detail ?? "", JSON.stringify(err), String(err.stack)].join("\n");
  for (const secret of [PASSWORD, encodeURIComponent(PASSWORD), `${USER}:`]) {
    assert.ok(!text.includes(secret), `error contains ${secret}: ${text}`);
  }
};

const assertCredentialsInHeaderOnly = () => {
  assert.ok(requests.length > 0);
  for (const request of requests) {
    assert.equal(request.authorization, EXPECTED_AUTH);
    assert.equal(request.url, "/soroban/rpc");
    assert.ok(!request.url.includes(USER));
  }
};

describe("Subscription.process with credentials in rpcUrl", () => {
  it("simulate mode sends them as Basic auth", async () => {
    const result = await SmartContract.Subscription.process(merchant.secret(), 7, 0, 20, {
      ...options(),
      mode: "simulate",
    });

    assert.deepEqual(result, RESULT);
    assert.deepEqual(
      requests.map((r) => r.method),
      ["getLedgerEntries", "simulateTransaction"]
    );
    assertCredentialsInHeaderOnly();
  });

  it("submit mode sends them as Basic auth on every request", async () => {
    const outcome = await SmartContract.Subscription.process(merchant.secret(), 7, 0, 20, options());

    assert.deepEqual(outcome.result, RESULT);
    assert.equal(outcome.ledger, 101);
    assert.deepEqual(
      requests.map((r) => r.method),
      ["getLedgerEntries", "simulateTransaction", "sendTransaction", "getTransaction"]
    );
    assertCredentialsInHeaderOnly();
  });

  it("keeps the credentials out of an RPC error", async () => {
    failSimulation = true;

    await assert.rejects(SmartContract.Subscription.process(merchant.secret(), 7, 0, 20, options()), (err: unknown) => {
      assert.ok(err instanceof PiSubscriptionError);
      assert.equal(err.code, "rpc_error");
      assert.match(err.detail ?? "", /simulateTransaction: .*internal error/);
      assertNoCredentials(err);
      return true;
    });
    assertCredentialsInHeaderOnly();
  });

  it("removes URL credentials from a failed simulation result", async () => {
    simulationError = `Error(Contract, #9) from ${authUrl()}`;

    await assert.rejects(SmartContract.Subscription.process(merchant.secret(), 7, 0, 20, options()), (err: unknown) => {
      assert.ok(err instanceof PiSubscriptionError);
      assert.equal(err.code, "simulation_failed");
      assert.equal(err.contractErrorCode, 9);
      assert.equal(err.contractErrorName, "NotServiceOwner");
      assertNoCredentials(err);
      assert.equal(err.detail, `Error(Contract, #9) from http://127.0.0.1:${port}/soroban/rpc`);
      return true;
    });
    assert.deepEqual(
      requests.map((request) => request.method),
      ["getLedgerEntries", "simulateTransaction"]
    );
    assertCredentialsInHeaderOnly();
  });

  it("redacts URL credentials promptly in a long simulation diagnostic", async () => {
    const diagnostic = Buffer.alloc(96 * 1024, 0x61).toString("base64");
    const bareUrl = `http://127.0.0.1:${port}/soroban/rpc`;
    const suffix = `; see ${bareUrl}/trace@1`;
    simulationError = `${diagnostic} from ${authUrl()}${suffix}`;

    const start = performance.now();
    await assert.rejects(SmartContract.Subscription.process(merchant.secret(), 7, 0, 20, options()), (err: unknown) => {
      assert.ok(err instanceof PiSubscriptionError);
      assert.equal(err.code, "simulation_failed");
      assert.ok(err.detail === `${diagnostic} from ${bareUrl}${suffix}`);
      return true;
    });
    const elapsed = performance.now() - start;
    assert.ok(elapsed < 2_000, `processing the simulation diagnostic took ${Math.round(elapsed)} ms`);
  });

  it("keeps wrong credentials out of the error the server's refusal causes", async () => {
    await assert.rejects(
      SmartContract.Subscription.process(merchant.secret(), 7, 0, 20, options(authUrl(USER, `${PASSWORD}x`))),
      (err: unknown) => {
        assert.ok(err instanceof PiSubscriptionError);
        assert.equal(err.code, "rpc_error");
        assertNoCredentials(err);
        return true;
      }
    );
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, "/soroban/rpc");
  });

  it("keeps an unreachable server's URL credentials out of the error", async () => {
    const closed = http.createServer();
    await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
    const closedPort = (closed.address() as AddressInfo).port;
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    const url = `http://${USER}:${encodeURIComponent(PASSWORD)}@127.0.0.1:${closedPort}/`;

    await assert.rejects(
      SmartContract.Subscription.process(merchant.secret(), 7, 0, 20, options(url)),
      (err: unknown) => {
        assert.ok(err instanceof PiSubscriptionError);
        assert.equal(err.code, "rpc_error");
        assertNoCredentials(err);
        return true;
      }
    );
  });

  it("rejects invalid percent-encoding in the credentials as invalid_options without echoing them", async () => {
    const url = `http://${USER}:bad%zzpw@127.0.0.1:${port}/`;

    await assert.rejects(
      SmartContract.Subscription.process(merchant.secret(), 7, 0, 20, options(url)),
      (err: unknown) => {
        assert.ok(err instanceof PiSubscriptionError);
        assert.equal(err.code, "invalid_options");
        const text = [err.message, err.detail ?? "", JSON.stringify(err)].join("\n");
        assert.ok(!text.includes("bad%zzpw") && !text.includes(USER), text);
        return true;
      }
    );
    assert.equal(requests.length, 0);
  });
});

describe("credential redaction in error details", () => {
  it("removes credentials whatever characters the password holds", () => {
    for (const password of ["pa'ss", 'pa"ss', "p<w>", "p`w", "p,w;x!"]) {
      const err = new PiSubscriptionError("simulation_failed", { data: { detail: `at https://u:${password}@h.example/rpc end` } });
      assert.equal(err.detail, "at https://h.example/rpc end", password);
    }
  });

  it("doesn't run past the end of a URL without credentials to a later @", () => {
    for (const text of [
      `{"url":"https://rpc.example.com","contact":"ops@example.com"}`,
      `'https://rpc.example.com';'ops@example.com'`,
      `<https://rpc.example.com>,<ops@example.com>`,
      `"https://rpc.example.com", "ops@example.com"`,
      `https://rpc.example.com;by=ops@example.com,more`,
    ]) {
      assert.equal(new PiSubscriptionError("rpc_error", { data: { detail: text } }).detail, text, text);
    }
  });

  it("still removes credentials from a URL in quotes or brackets, and before a port or an IPv6 host", () => {
    const cases: Array<[string, string]> = [
      [`{"url":"https://u:p%2Cw@rpc.example.com","by":"ops@example.com"}`, `{"url":"https://rpc.example.com","by":"ops@example.com"}`],
      [`'https://u:pw@rpc.example.com'`, `'https://rpc.example.com'`],
      [`<https://u:pw@rpc.example.com/rpc>`, `<https://rpc.example.com/rpc>`],
      [`at https://u:p'w@rpc.example.com:8443/rpc`, `at https://rpc.example.com:8443/rpc`],
      [`at https://u:p,w@[::1]:8000 end`, `at https://[::1]:8000 end`],
      [`at https://u:p;w@rpc.example.com`, `at https://rpc.example.com`],
    ];
    for (const [text, expected] of cases) {
      assert.equal(new PiSubscriptionError("rpc_error", { data: { detail: text } }).detail, expected, text);
    }
  });
});

describe("credentials in rpcUrl: redirects and plain http", () => {
  it("doesn't follow a redirect, so the Authorization header can't reach another server", async () => {
    // Another origin (another port) that records whatever reaches it.
    const reached: Array<string | undefined> = [];
    const other = http.createServer((req, res) => {
      reached.push(req.headers.authorization);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }));
    });
    await new Promise<void>((resolve) => other.listen(0, "127.0.0.1", resolve));
    const otherPort = (other.address() as AddressInfo).port;
    const redirector = http.createServer((req, res) => {
      reached.push(`redirector:${req.headers.authorization}`);
      res.writeHead(307, { Location: `http://127.0.0.1:${otherPort}/collect` });
      res.end();
    });
    await new Promise<void>((resolve) => redirector.listen(0, "127.0.0.1", resolve));
    const redirectorPort = (redirector.address() as AddressInfo).port;
    try {
      const url = `http://${USER}:${encodeURIComponent(PASSWORD)}@127.0.0.1:${redirectorPort}/soroban/rpc`;
      await assert.rejects(SmartContract.Subscription.process(merchant.secret(), 7, 0, 20, options(url)), (err: unknown) => {
        assert.ok(err instanceof PiSubscriptionError);
        assert.equal(err.code, "rpc_error");
        assertNoCredentials(err);
        return true;
      });
      assert.deepEqual(reached, [`redirector:${EXPECTED_AUTH}`], "only the rpcUrl's server was contacted");
    } finally {
      await new Promise<void>((resolve) => other.close(() => resolve()));
      await new Promise<void>((resolve) => redirector.close(() => resolve()));
    }
  });

  it("doesn't follow a redirect on sendTransaction: transaction_not_confirmed with the txid", async () => {
    const other = await startOtherServer();
    redirect = { method: "sendTransaction", times: Infinity, location: other.location };
    try {
      await assert.rejects(SmartContract.Subscription.process(merchant.secret(), 7, 0, 20, options()), (err: unknown) => {
        assert.ok(err instanceof PiSubscriptionError);
        // The request reached the RPC server, so the transaction may still land under this hash.
        assert.equal(err.code, "transaction_not_confirmed");
        assert.equal(err.txid, sentHash());
        assert.match(err.detail ?? "", /307/);
        assertNoCredentials(err);
        return true;
      });
      assert.deepEqual(other.reached, [], "the redirect target was never contacted");
      assert.deepEqual(
        requests.map((r) => r.method),
        ["getLedgerEntries", "simulateTransaction", "sendTransaction"]
      );
      assertCredentialsInHeaderOnly();
    } finally {
      await other.close();
    }
  });

  it("doesn't follow a redirect on getTransaction: the lookup is retried, never sent elsewhere", async () => {
    const other = await startOtherServer();
    redirect = { method: "getTransaction", times: 2, location: other.location };
    try {
      const outcome = await SmartContract.Subscription.process(merchant.secret(), 7, 0, 20, options());

      assert.deepEqual(outcome.result, RESULT);
      assert.equal(outcome.txid, sentHash());
      assert.deepEqual(other.reached, [], "the redirect target was never contacted");
      assert.deepEqual(
        requests.map((r) => r.method),
        ["getLedgerEntries", "simulateTransaction", "sendTransaction", "getTransaction", "getTransaction", "getTransaction"]
      );
      assertCredentialsInHeaderOnly();
    } finally {
      await other.close();
    }
  });

  it("refuses credentials in an http rpcUrl unless the host is this machine, without a request", async (t) => {
    for (const host of ["rpc.example.com", "10.0.0.1", "127.0.0.1.example.com", "[::2]"]) {
      await assert.rejects(
        SmartContract.Subscription.process(merchant.secret(), 7, 0, 20, options(`http://${USER}:${encodeURIComponent(PASSWORD)}@${host}/`)),
        (err: unknown) => {
          assert.ok(err instanceof PiSubscriptionError);
          assert.equal(err.code, "invalid_rpc_url", host);
          assertNoCredentials(err);
          return true;
        }
      );
    }
    assert.equal(requests.length, 0);
    // localhost and the loopback addresses are accepted (the stub listens on 127.0.0.1).
    for (const host of ["127.0.0.1", "localhost"]) {
      const result = await SmartContract.Subscription.process(merchant.secret(), 7, 0, 20, {
        ...options(`http://${USER}:${encodeURIComponent(PASSWORD)}@${host}:${port}/soroban/rpc`),
        mode: "simulate",
      });
      assert.deepEqual(result, RESULT, host);
    }
    // [::1], against the same stub listening on the IPv6 loopback address.
    // Skipped where the host has no IPv6 loopback, so it can't block a publish there.
    const server6 = http.createServer(handle);
    const listening = await new Promise<boolean>((resolve) => {
      server6.once("error", () => resolve(false));
      server6.listen(0, "::1", () => resolve(true));
    });
    if (!listening) {
      t.diagnostic("no IPv6 loopback on this host: the [::1] case was skipped");
      return;
    }
    // Only this case's requests count below.
    requests = [];
    try {
      const port6 = (server6.address() as AddressInfo).port;
      const result = await SmartContract.Subscription.process(merchant.secret(), 7, 0, 20, {
        ...options(`http://${USER}:${encodeURIComponent(PASSWORD)}@[::1]:${port6}/soroban/rpc`),
        mode: "simulate",
      });
      assert.deepEqual(result, RESULT, "[::1]");
      assert.ok(requests.length > 0);
      assertCredentialsInHeaderOnly();
    } finally {
      await new Promise<void>((resolve) => server6.close(() => resolve()));
    }
  });
});
