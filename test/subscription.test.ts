import { afterEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import * as StellarSdk from "@stellar/stellar-sdk";
import { SmartContract } from "../src/subscription.js";
import { PiSubscriptionError } from "../src/PiSubscriptionError.js";
import type { ProcessMode, ProcessResult, ProcessSubmitResult } from "../src/types/subscription.js";

const { Subscription } = SmartContract;

const { rpc } = StellarSdk;
const merchant = StellarSdk.Keypair.random();
const CONTRACT = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 1));
const options = { rpcUrl: "https://rpc.example", networkPassphrase: "Pi Testnet", contractAddress: CONTRACT };

const processResultScVal = (result: { charged: number; failed: number; skipped: number; total: number }) =>
  StellarSdk.nativeToScVal(result, {
    type: {
      charged: ["symbol", "u32"],
      failed: ["symbol", "u32"],
      skipped: ["symbol", "u32"],
      total: ["symbol", "u32"],
    },
  });

const RESULT = { charged: 2, failed: 1, skipped: 3, total: 6 };
const { xdr } = StellarSdk;

// A value JSON.stringify can't format on any engine (as a very deeply nested RPC payload can't on some).
const unformattable = () => ({
  toJSON() {
    throw new RangeError("Maximum call stack size exceeded");
  },
});

// Raw RPC answers, in the shapes the Soroban RPC server sends them (what the _-prefixed Server methods return).
const accountEntries = (sequence = "41") => ({
  latestLedger: 100,
  entries: [
    {
      key: "",
      xdr: xdr.LedgerEntryData.account(
        new xdr.AccountEntry({
          accountId: merchant.xdrAccountId(),
          balance: xdr.Int64.fromString("1000000000"),
          seqNum: xdr.Int64.fromString(sequence),
          numSubEntries: 0,
          inflationDest: null,
          flags: 0,
          homeDomain: "",
          thresholds: Buffer.from([1, 0, 0, 0]),
          signers: [],
          ext: new xdr.AccountEntryExt(0),
        })
      ).toXDR("base64"),
    },
  ],
});

const rawSimulation = (
  retval: StellarSdk.xdr.ScVal = processResultScVal(RESULT),
  minResourceFee: unknown = "1000"
) => ({
  id: "sim",
  latestLedger: 100,
  minResourceFee,
  transactionData: new StellarSdk.SorobanDataBuilder().build().toXDR("base64"),
  results: [{ auth: [], xdr: retval.toXDR("base64") }],
});

// A simulation whose transaction data reserves this many CPU instructions (rawSimulation reserves none): what a
// retry's simulation reports when the state changed, e.g. a renewal fell due and is now charged.
const rawSimulationReserving = (instructions: number) => ({
  ...rawSimulation(),
  transactionData: new StellarSdk.SorobanDataBuilder().setResources(instructions, 0, 0).build().toXDR("base64"),
});

const resultMetaXdr = (returnValue: StellarSdk.xdr.ScVal | null) =>
  new xdr.TransactionMeta(
    3,
    new xdr.TransactionMetaV3({
      ext: new xdr.ExtensionPoint(0),
      txChangesBefore: [],
      operations: [],
      txChangesAfter: [],
      sorobanMeta:
        returnValue === null
          ? null
          : new xdr.SorobanTransactionMeta({
              ext: new xdr.SorobanTransactionMetaExt(0),
              events: [],
              returnValue,
              diagnosticEvents: [],
            }),
    })
  ).toXDR("base64");

const rawSuccess = (returnValue: StellarSdk.xdr.ScVal | null = processResultScVal(RESULT), ledger: unknown = 101) => ({
  status: "SUCCESS",
  ledger,
  resultMetaXdr: resultMetaXdr(returnValue),
});

const transactionResultXdr = (result: StellarSdk.xdr.TransactionResultResult) =>
  new xdr.TransactionResult({
    feeCharged: xdr.Int64.fromString("100"),
    result,
    ext: new xdr.TransactionResultExt(0),
  }).toXDR("base64");

type Hook = (arg: never) => unknown;

// Stubs the RPC server's raw methods. Each call records what it was given so a test can inspect the transaction.
const stubServer = (overrides: Partial<Record<"ledgerEntries" | "simulate" | "send" | "transaction", Hook>> = {}) => {
  const calls = {
    ledgerEntries: 0,
    simulated: [] as StellarSdk.Transaction[],
    sent: [] as StellarSdk.Transaction[],
    polled: [] as string[],
  };
  const proto = rpc.Server.prototype;
  mock.method(proto, "_getLedgerEntries", async () => {
    calls.ledgerEntries += 1;
    return overrides.ledgerEntries ? overrides.ledgerEntries(undefined as never) : accountEntries();
  });
  mock.method(proto, "_simulateTransaction", async (tx: StellarSdk.Transaction) => {
    calls.simulated.push(tx);
    return overrides.simulate ? overrides.simulate(tx as never) : rawSimulation();
  });
  mock.method(proto, "_sendTransaction", async (tx: StellarSdk.Transaction) => {
    calls.sent.push(tx);
    return overrides.send
      ? overrides.send(tx as never)
      : { status: "PENDING", hash: tx.hash().toString("hex"), latestLedger: 100 };
  });
  mock.method(proto, "_getTransaction", async (hash: string) => {
    calls.polled.push(hash);
    const response = overrides.transaction ? await overrides.transaction(hash as never) : rawSuccess();
    return response && typeof response === "object" ? { txHash: hash, ...response } : response;
  });
  return calls;
};

// Makes the polling deadline pass right after the first getTransaction, without waiting for it.
const expireAfterFirstPoll = () => {
  const realNow = Date.now;
  return () => {
    mock.method(Date, "now", () => realNow() + 10 * 365 * 24 * 3600 * 1000);
    return { status: "NOT_FOUND", latestLedger: 100 };
  };
};

const invokedArgs = (tx: StellarSdk.Transaction) => {
  const op = tx.operations[0] as StellarSdk.Operation.InvokeHostFunction;
  const call = op.func.invokeContract();
  return {
    contract: StellarSdk.StrKey.encodeContract(call.contractAddress().contractId() as unknown as Buffer),
    fn: call.functionName().toString(),
    args: call.args().map((arg) => StellarSdk.scValToNative(arg)),
  };
};

const rejectsWith = async (promise: Promise<unknown>, code: string) => {
  const err = await promise.then(
    () => assert.fail("expected a rejection"),
    (e: unknown) => e
  );
  assert.ok(err instanceof PiSubscriptionError, `expected PiSubscriptionError, got ${String(err)}`);
  assert.equal(err.code, code);
  return err;
};

afterEach(() => mock.restoreAll());

describe("Subscription.process", () => {
  it("simulate: calls process(merchant, serviceId, offset, limit) on the contract and returns the result without sending", async () => {
    const calls = stubServer();
    const result = await Subscription.process(merchant.secret(), "7", 20, 10, { ...options, mode: "simulate" });

    assert.deepEqual(result, { charged: 2, failed: 1, skipped: 3, total: 6 });
    assert.deepEqual(invokedArgs(calls.simulated[0]), {
      contract: CONTRACT,
      fn: "process",
      args: [merchant.publicKey(), BigInt(7), 20, 10],
    });
    assert.equal(calls.simulated[0].source, merchant.publicKey());
    assert.equal(calls.sent.length, 0);
  });

  it("submit: signs with the merchant key, adds headroom to the resource fee, waits and returns hash, ledger and result", async () => {
    const calls = stubServer();
    const result = await Subscription.process(merchant.secret(), BigInt(7), "0", "20", options);

    const sent = calls.sent[0];
    const txid = sent.hash().toString("hex");
    assert.deepEqual(result, { txid, ledger: 101, result: { charged: 2, failed: 1, skipped: 3, total: 6 } });
    assert.deepEqual(calls.polled, [txid]);
    assert.equal(sent.signatures.length, 1);
    assert.ok(merchant.verify(sent.hash(), sent.signatures[0].signature()));
    // 100000 inclusion + 1000 simulated resource fee * 150%
    assert.equal(sent.fee, "101500");
    assert.equal(sent.toEnvelope().v1().tx().ext().sorobanData().resourceFee().toString(), "1500");
  });

  it("accepts offset and limit as bigints, like the service ID", async () => {
    const calls = stubServer();
    await Subscription.process(merchant.secret(), BigInt(7), BigInt(20), BigInt(10), { ...options, mode: "simulate" });
    assert.deepEqual(invokedArgs(calls.simulated[0]).args, [merchant.publicKey(), BigInt(7), 20, 10]);
  });

  it("types the result by mode, so mode-specific fields need no narrowing", async () => {
    stubServer();
    const preview: ProcessResult = await Subscription.process(merchant.secret(), 7, 0, 20, {
      ...options,
      mode: "simulate",
    });
    // @ts-expect-error a simulation has no txid
    assert.equal(preview.txid, undefined);
    const submitted: ProcessSubmitResult = await Subscription.process(merchant.secret(), 7, 0, 20, options);
    assert.equal(submitted.result.total, preview.total);
    const explicit: ProcessSubmitResult = await Subscription.process(merchant.secret(), 7, 0, 20, {
      ...options,
      mode: "submit",
    });
    assert.equal(explicit.ledger, 101);
    // A mode held in a ProcessMode variable resolves to either shape.
    const mode = "simulate" as ProcessMode;
    const either: ProcessResult | ProcessSubmitResult = await Subscription.process(merchant.secret(), 7, 0, 20, {
      ...options,
      mode,
    });
    assert.equal("total" in either && either.total, 6);
  });

  it("defaults to the Pi Testnet RPC, passphrase and subscription contract", async () => {
    const calls = stubServer();
    await Subscription.process(merchant.secret(), 7, 0, 20, { mode: "simulate" });
    assert.equal(invokedArgs(calls.simulated[0]).contract, "CCUF75B6W3HRJTJD6O7OXNI72HGJ7DERZ5MUNOMFMSK23ME5GUIKPFYV");
    assert.equal(calls.simulated[0].networkPassphrase, "Pi Testnet");
  });

  for (const [label, call, code] of [
    [
      "a public key instead of a secret",
      () => Subscription.process(merchant.publicKey(), 7, 0, 20, options),
      "invalid_merchant_secret",
    ],
    ["a malformed secret", () => Subscription.process("S123", 7, 0, 20, options), "invalid_merchant_secret"],
    ["a negative service ID", () => Subscription.process(merchant.secret(), -1, 0, 20, options), "invalid_service_id"],
    [
      "a service ID above u64",
      () => Subscription.process(merchant.secret(), "18446744073709551616", 0, 20, options),
      "invalid_service_id",
    ],
    ["a blank service ID", () => Subscription.process(merchant.secret(), "", 0, 20, options), "invalid_service_id"],
    ["a fractional offset", () => Subscription.process(merchant.secret(), 7, 1.5, 20, options), "invalid_offset"],
    [
      "a negative bigint offset",
      () => Subscription.process(merchant.secret(), 7, BigInt(-1), 20, options),
      "invalid_offset",
    ],
    ["a limit above u32", () => Subscription.process(merchant.secret(), 7, 0, 4294967296, options), "invalid_limit"],
    [
      "a bigint limit above u32",
      () => Subscription.process(merchant.secret(), 7, 0, BigInt("4294967296"), options),
      "invalid_limit",
    ],
    [
      "an unknown mode",
      () => Subscription.process(merchant.secret(), 7, 0, 20, { ...options, mode: "sign" as never }),
      "invalid_mode",
    ],
    [
      "a null mode",
      () => Subscription.process(merchant.secret(), 7, 0, 20, { ...options, mode: null as never }),
      "invalid_mode",
    ],
    [
      "a non-string mode",
      () => Subscription.process(merchant.secret(), 7, 0, 20, { ...options, mode: false as never }),
      "invalid_mode",
    ],
    ["null options", () => Subscription.process(merchant.secret(), 7, 0, 20, null as never), "invalid_options"],
    [
      "the mode as a 5th argument instead of in options",
      () => Subscription.process(merchant.secret(), 7, 0, 20, "simulate" as never),
      "invalid_options",
    ],
    [
      "a timeout too large for the time bounds",
      () => Subscription.process(merchant.secret(), 7, 0, 20, { ...options, timeoutSecs: 2 ** 32 }),
      "invalid_timeout",
    ],
    [
      "an infinite timeout",
      () => Subscription.process(merchant.secret(), 7, 0, 20, { ...options, timeoutSecs: Infinity }),
      "invalid_timeout",
    ],
    [
      "a zero timeout",
      () => Subscription.process(merchant.secret(), 7, 0, 20, { ...options, timeoutSecs: 0 }),
      "invalid_timeout",
    ],
    [
      "a null timeout",
      () => Subscription.process(merchant.secret(), 7, 0, 20, { ...options, timeoutSecs: null as never }),
      "invalid_timeout",
    ],
    [
      "a null RPC URL",
      () => Subscription.process(merchant.secret(), 7, 0, 20, { ...options, rpcUrl: null as never }),
      "invalid_rpc_url",
    ],
    [
      "an RPC URL that is not http(s)",
      () => Subscription.process(merchant.secret(), 7, 0, 20, { ...options, rpcUrl: "rpc.example" }),
      "invalid_rpc_url",
    ],
    [
      "an RPC URL with another scheme",
      () => Subscription.process(merchant.secret(), 7, 0, 20, { ...options, rpcUrl: "ftp://rpc.example" }),
      "invalid_rpc_url",
    ],
    [
      "an empty network passphrase",
      () => Subscription.process(merchant.secret(), 7, 0, 20, { ...options, networkPassphrase: "" }),
      "invalid_network_passphrase",
    ],
    [
      "a null network passphrase",
      () => Subscription.process(merchant.secret(), 7, 0, 20, { ...options, networkPassphrase: null as never }),
      "invalid_network_passphrase",
    ],
    [
      "an account address as the contract",
      () => Subscription.process(merchant.secret(), 7, 0, 20, { ...options, contractAddress: merchant.publicKey() }),
      "invalid_contract_address",
    ],
    [
      "a null contract address",
      () => Subscription.process(merchant.secret(), 7, 0, 20, { ...options, contractAddress: null as never }),
      "invalid_contract_address",
    ],
  ] as const) {
    it(`rejects ${label} before calling the RPC server`, async () => {
      const calls = stubServer();
      await rejectsWith(call(), code);
      assert.equal(calls.ledgerEntries, 0);
      assert.equal(calls.simulated.length, 0);
      assert.equal(calls.sent.length, 0);
    });
  }

  it("accepts an RPC URL whose scheme is upper case", async () => {
    const calls = stubServer();
    await Subscription.process(merchant.secret(), 7, 0, 20, {
      ...options,
      rpcUrl: "HTTPS://RPC.example",
      mode: "simulate",
    });
    assert.equal(calls.simulated.length, 1);
  });

  it("refuses a result with a negative count", async () => {
    const negative = StellarSdk.nativeToScVal(
      { charged: -3, failed: 1, skipped: 3, total: 6 },
      {
        type: {
          charged: ["symbol", "i32"],
          failed: ["symbol", "u32"],
          skipped: ["symbol", "u32"],
          total: ["symbol", "u32"],
        },
      }
    );
    stubServer({ simulate: () => rawSimulation(negative) });
    const err = await rejectsWith(
      Subscription.process(merchant.secret(), 7, 0, 20, { ...options, mode: "simulate" }),
      "unexpected_response"
    );
    assert.match(String(err.detail), /not u32/);
  });

  it("refuses a result whose counts are not encoded as u32", async () => {
    const asI32 = StellarSdk.nativeToScVal(RESULT, {
      type: {
        charged: ["symbol", "i32"],
        failed: ["symbol", "i32"],
        skipped: ["symbol", "i32"],
        total: ["symbol", "i32"],
      },
    });
    stubServer({ simulate: () => rawSimulation(asI32) });
    const err = await rejectsWith(
      Subscription.process(merchant.secret(), 7, 0, 20, { ...options, mode: "simulate" }),
      "unexpected_response"
    );
    assert.match(String(err.detail), /not u32/);
  });

  it("refuses a result map with a repeated or non-symbol field", async () => {
    const entry = (key: StellarSdk.xdr.ScVal, n: number) => new xdr.ScMapEntry({ key, val: xdr.ScVal.scvU32(n) });
    const sym = (name: string) => xdr.ScVal.scvSymbol(name);
    const base = [entry(sym("charged"), 2), entry(sym("failed"), 1), entry(sym("skipped"), 3), entry(sym("total"), 6)];
    for (const entries of [
      [...base, entry(sym("charged"), 9)],
      [...base, entry(xdr.ScVal.scvString("charged"), 9)],
      base.slice(1),
    ]) {
      stubServer({ simulate: () => rawSimulation(xdr.ScVal.scvMap(entries)) });
      await rejectsWith(
        Subscription.process(merchant.secret(), 7, 0, 20, { ...options, mode: "simulate" }),
        "unexpected_response"
      );
      mock.restoreAll();
    }
  });

  it("reports options whose getter throws as invalid_options, without the getter's text", async () => {
    const hostile = {
      get mode(): string {
        throw new Error("secret-text");
      },
    };
    stubServer();
    const err = await rejectsWith(
      Subscription.process(merchant.secret(), 7, 0, 20, hostile as never),
      "invalid_options"
    );
    assert.doesNotMatch(String(err.message) + String(err.detail), /secret-text/);
  });

  it("reads options inherited from a prototype, so a simulate request never submits", async () => {
    const calls = stubServer();
    const inherited = Object.create({ mode: "simulate" });
    Object.assign(inherited, options);
    const result = await Subscription.process(merchant.secret(), 7, 0, 20, inherited);
    assert.ok(!("txid" in result));
    assert.equal(calls.sent.length, 0);
  });

  it("uses the submit defaults when options are omitted", async () => {
    const calls = stubServer();
    const result = await Subscription.process(merchant.secret(), 7, 0, 20);
    assert.equal(result.txid, calls.sent[0].hash().toString("hex"));
  });

  describe("reading the merchant account", () => {
    it("reports an account the RPC server doesn't have as account_not_found", async () => {
      stubServer({ ledgerEntries: () => ({ latestLedger: 100, entries: [] }) });
      await rejectsWith(Subscription.process(merchant.secret(), 7, 0, 20, options), "account_not_found");
    });

    it("refuses an account answer whose latestLedger isn't a ledger number, before signing anything", async () => {
      for (const latestLedger of [0, -1, 100.5, 2 ** 32]) {
        const calls = stubServer({ ledgerEntries: () => ({ ...accountEntries(), latestLedger }) });
        await rejectsWith(Subscription.process(merchant.secret(), 7, 0, 20, options), "unexpected_response");
        assert.equal(calls.simulated.length, 0, String(latestLedger));
        assert.equal(calls.sent.length, 0, String(latestLedger));
        mock.restoreAll();
      }
    });

    it("refuses an account entry that belongs to another account, before signing anything", async () => {
      const other = StellarSdk.Keypair.random();
      const reply = accountEntries();
      const entry = xdr.LedgerEntryData.fromXDR(reply.entries[0].xdr, "base64");
      entry.account().accountId(other.xdrAccountId());
      reply.entries[0].xdr = entry.toXDR("base64");
      const calls = stubServer({ ledgerEntries: () => reply });
      await rejectsWith(Subscription.process(merchant.secret(), 7, 0, 20, options), "unexpected_response");
      assert.equal(calls.sent.length, 0);
    });

    it("keeps the message of a JSON-RPC error, which the Stellar SDK throws as a plain object", async () => {
      stubServer({ ledgerEntries: () => Promise.reject({ code: -32601, message: "method not found" }) });
      const err = await rejectsWith(Subscription.process(merchant.secret(), 7, 0, 20, options), "rpc_error");
      assert.equal(err.detail, "getLedgerEntries: method not found");
    });

    it("removes URL credentials from the error text it keeps", async () => {
      stubServer({
        ledgerEntries: () =>
          Promise.reject(
            new Error("fetch to https://user:p%40ss@rpc.example.com/rpc and HTTP://u2@other.example failed")
          ),
      });
      const err = await rejectsWith(Subscription.process(merchant.secret(), 7, 0, 20, options), "rpc_error");
      assert.equal(
        err.detail,
        "getLedgerEntries: fetch to https://rpc.example.com/rpc and HTTP://other.example failed"
      );

      mock.restoreAll();
      stubServer({ send: () => Promise.reject({ code: -1, message: "lost http://user:secret@rpc.example.com/" }) });
      const sendErr = await rejectsWith(
        Subscription.process(merchant.secret(), 7, 0, 20, options),
        "transaction_not_confirmed"
      );
      assert.equal(sendErr.detail, "lost http://rpc.example.com/");
    });

    it("doesn't wait forever for a request that never answers", async () => {
      mock.timers.enable({ apis: ["setTimeout"] });
      try {
        stubServer({ ledgerEntries: () => new Promise(() => {}) });
        const pending = Subscription.process(merchant.secret(), 7, 0, 20, options);
        for (let i = 0; i < 5; i++) await Promise.resolve(); // let process() reach the request
        mock.timers.tick(30_000);
        const err = await rejectsWith(pending, "rpc_error");
        assert.match(String(err.detail), /no answer within 30 s/);
      } finally {
        mock.timers.reset();
      }
    });

    it("reports a failing RPC server as rpc_error, not as a missing account", async () => {
      for (const ledgerEntries of [
        () => undefined,
        () => "<html>",
        () => Promise.reject(new Error("Method not found")),
      ]) {
        stubServer({ ledgerEntries });
        await rejectsWith(Subscription.process(merchant.secret(), 7, 0, 20, options), "rpc_error");
        mock.restoreAll();
      }
    });

    it("refuses a sequence number whose next one doesn't fit, before signing", async () => {
      const calls = stubServer({ ledgerEntries: () => accountEntries("9223372036854775807") });
      await rejectsWith(Subscription.process(merchant.secret(), 7, 0, 20, options), "unexpected_response");
      assert.equal(calls.sent.length, 0);
    });
  });

  describe("simulation", () => {
    it("reports an RPC failure whose error message isn't text as rpc_error", async () => {
      const failure = Object.assign(new Error(), { message: { toString: null } });
      stubServer({ simulate: () => Promise.reject(failure) });
      const err = await rejectsWith(Subscription.process(merchant.secret(), 7, 0, 20, options), "rpc_error");
      assert.match(err.detail ?? "", /^simulateTransaction: /);
    });

    it("names the contract error when the simulation fails", async () => {
      const calls = stubServer({
        simulate: () => ({ id: "sim", latestLedger: 100, error: "HostError: Error(Contract, #9)" }),
      });
      const err = await rejectsWith(Subscription.process(merchant.secret(), 7, 0, 20, options), "simulation_failed");
      assert.equal(err.contractErrorName, "NotServiceOwner");
      assert.equal(err.contractErrorCode, 9);
      assert.equal(calls.sent.length, 0);
    });

    it("preserves a simulation error returned before the RPC knows the ledger", async () => {
      const detail = "could not read latest ledger";
      for (const response of [{ error: detail, latestLedger: 0 }, { error: detail }]) {
        const calls = stubServer({ simulate: () => response });
        for (const mode of ["simulate", "submit"] as const) {
          const err = await rejectsWith(
            Subscription.process(merchant.secret(), 7, 0, 20, { ...options, mode }),
            "simulation_failed"
          );
          assert.equal(err.detail, detail);
        }
        assert.equal(calls.sent.length, 0);
        mock.restoreAll();
      }
    });

    it("reports archived contract state as state_archived", async () => {
      const sim = rawSimulation();
      stubServer({
        simulate: () => ({ ...sim, restorePreamble: { minResourceFee: "10", transactionData: sim.transactionData } }),
      });
      await rejectsWith(Subscription.process(merchant.secret(), 7, 0, 20, options), "state_archived");
    });

    it("reports an unreadable simulation as unexpected_response", async () => {
      stubServer({ simulate: () => ({ ...rawSimulation(), transactionData: "YWI=" }) });
      await rejectsWith(Subscription.process(merchant.secret(), 7, 0, 20, options), "unexpected_response");
    });

    it("rejects a raw simulation that claims it has already been parsed", async () => {
      const calls = stubServer({ simulate: () => ({ _parsed: true, latestLedger: 100, error: { toString: null } }) });
      const err = await rejectsWith(Subscription.process(merchant.secret(), 7, 0, 20, options), "unexpected_response");
      assert.match(err.detail ?? "", /parsed/);
      assert.equal(calls.sent.length, 0);
    });

    it("doesn't submit when a simulation contains a non-text error alongside success fields", async () => {
      const calls = stubServer({ simulate: () => ({ ...rawSimulation(), error: { message: "simulation failed" } }) });
      const sign = mock.method(StellarSdk.Transaction.prototype, "sign");
      const err = await rejectsWith(Subscription.process(merchant.secret(), 7, 0, 20, options), "unexpected_response");
      assert.match(err.detail ?? "", /error/);
      assert.equal(sign.mock.callCount(), 0);
      assert.equal(calls.sent.length, 0);
    });

    it("never signs a minResourceFee that isn't a non-negative integer", async () => {
      for (const fee of ["-2000000", "abc", "1.5", undefined, { toString: null }, ["1"]]) {
        const calls = stubServer({ simulate: () => ({ ...rawSimulation(), minResourceFee: fee }) });
        const err = await rejectsWith(
          Subscription.process(merchant.secret(), 7, 0, 20, options),
          "unexpected_response"
        );
        assert.equal(calls.sent.length, 0, JSON.stringify(fee));
        assert.equal(
          err.detail,
          `Simulation: minResourceFee is not a non-negative integer: ${JSON.stringify(fee) ?? "undefined"}`
        );
        mock.restoreAll();
      }
    });

    // fee_too_high's message, whichever limit the fee exceeded (detail says which).
    const FEE_TOO_HIGH_MESSAGE = "The fee exceeds a limit: what a transaction can carry, maxFee, or the footprint guard's bound (see detail).";

    it("refuses a fee larger than a transaction can carry", async () => {
      const calls = stubServer({ simulate: () => rawSimulation(undefined, "99999999999") });
      const err = await rejectsWith(Subscription.process(merchant.secret(), 7, 0, 20, options), "fee_too_high");
      assert.equal(calls.sent.length, 0);
      assert.equal(err.message, FEE_TOO_HIGH_MESSAGE);
    });

    describe("maxFee", () => {
      // rawSimulation's resource fee of 1000 with the 50% margin, plus the inclusion fee.
      const FEE = 101500;

      it("rejects a maxFee that isn't an integer of at least the inclusion fee, before simulating", async () => {
        for (const maxFee of [null, "abc", "1.5", -1, 1.5, 0, 99999, "99999", BigInt(-5), {}, true, Infinity]) {
          const calls = stubServer();
          const err = await rejectsWith(
            Subscription.process(merchant.secret(), 7, 0, 20, { ...options, maxFee } as never),
            "invalid_options"
          );
          assert.match(err.detail ?? "", /^maxFee must be an integer number of stroops/, String(maxFee));
          assert.equal(calls.simulated.length, 0, String(maxFee));
          mock.restoreAll();
        }
      });

      it("sends a transaction whose fee is at most maxFee, given as a number, a string or a bigint", async () => {
        for (const maxFee of [FEE, String(FEE), BigInt(FEE), "999999999999999999999999"]) {
          const calls = stubServer();
          await Subscription.process(merchant.secret(), 7, 0, 20, { ...options, maxFee });
          assert.deepEqual(
            calls.sent.map((tx) => tx.fee),
            [String(FEE)],
            String(maxFee)
          );
          mock.restoreAll();
        }
      });

      it("signs and sends nothing when the first attempt's fee exceeds maxFee", async () => {
        const calls = stubServer();
        const sign = mock.method(StellarSdk.Transaction.prototype, "sign");
        const err = await rejectsWith(
          Subscription.process(merchant.secret(), 7, 0, 20, { ...options, maxFee: FEE - 1 }),
          "fee_too_high"
        );
        assert.equal(sign.mock.callCount(), 0);
        assert.equal(calls.sent.length, 0);
        assert.equal(
          err.detail,
          `The transaction's fee, ${FEE} stroops, exceeds maxFee (${FEE - 1} stroops). Nothing was sent.`
        );
        assert.equal(err.message, FEE_TOO_HIGH_MESSAGE, "the message covers maxFee too");
        assert.equal(err.firstAttempt, undefined);
      });
    });
  });

  describe("sending", () => {
    it("reports a refused send as transaction_rejected, with the txid and the result code", async () => {
      for (const [answer, detail] of [
        [{ status: "TRY_AGAIN_LATER" }, "TRY_AGAIN_LATER"],
        [{ status: "ERROR", errorResultXdr: transactionResultXdr(xdr.TransactionResultResult.txBadSeq()) }, "txBadSeq"],
        [{ status: "ERROR", errorResultXdr: "!!! not base64" }, "ERROR"],
      ] as const) {
        // The rejection names the transaction just sent (in any letter case).
        const calls = stubServer({
          send: (tx: StellarSdk.Transaction) => ({ ...answer, hash: tx.hash().toString("hex").toUpperCase() }),
        });
        const err = await rejectsWith(
          Subscription.process(merchant.secret(), 7, 0, 20, options),
          "transaction_rejected"
        );
        assert.equal(err.detail, detail);
        assert.equal(err.txid, calls.sent[0].hash().toString("hex"));
        assert.equal(calls.polled.length, 0);
        mock.restoreAll();
      }
    });

    it("polls for a rejected transaction when the rejection names another hash or none, since it may still land", async () => {
      const otherHash = "ab".repeat(32);
      for (const status of ["ERROR", "TRY_AGAIN_LATER"]) {
        for (const hash of [otherHash, undefined, 42]) {
          const calls = stubServer({
            send: () => ({
              status,
              hash,
              errorResultXdr: transactionResultXdr(xdr.TransactionResultResult.txBadSeq()),
            }),
          });
          const result = await Subscription.process(merchant.secret(), 7, 0, 20, options);
          const txid = calls.sent[0].hash().toString("hex");
          assert.equal(result.txid, txid, `${status} ${String(hash)}`);
          assert.deepEqual(result.result, RESULT);
          assert.deepEqual(calls.polled, [txid]);
          mock.restoreAll();
        }
      }
    });

    it("reports a rejection for another hash as transaction_not_confirmed when the sent transaction isn't found", async () => {
      const calls = stubServer({
        send: () => ({ status: "ERROR", hash: "ab".repeat(32), errorResultXdr: "!!! not base64" }),
        transaction: expireAfterFirstPoll(),
      });
      const err = await rejectsWith(
        Subscription.process(merchant.secret(), 7, 0, 20, options),
        "transaction_not_confirmed"
      );
      const txid = calls.sent[0].hash().toString("hex");
      assert.equal(err.txid, txid);
      assert.equal(err.detail, "NOT_FOUND");
      assert.deepEqual(calls.polled, [txid]);
      assert.equal(calls.sent.length, 1);
    });

    it("polls when a matching send rejection contains a successful transaction result", async () => {
      const calls = stubServer({
        send: (tx: StellarSdk.Transaction) => ({
          status: "ERROR",
          hash: tx.hash().toString("hex"),
          errorResultXdr: transactionResultXdr(xdr.TransactionResultResult.txSuccess([])),
        }),
      });
      const result = await Subscription.process(merchant.secret(), 7, 0, 20, options);
      const txid = calls.sent[0].hash().toString("hex");
      assert.equal(result.txid, txid);
      assert.deepEqual(calls.polled, [txid]);
      assert.equal(calls.sent.length, 1);
    });

    it("polls for a send status it doesn't know, since the transaction may still land", async () => {
      const calls = stubServer({ send: () => ({ status: "SOMETHING_NEW" }) });
      const result = await Subscription.process(merchant.secret(), 7, 0, 20, options);
      assert.deepEqual(result.result, RESULT);
      assert.equal(calls.polled.length, 1);
    });

    it("keeps the txid when the send request fails or answers without a result", async () => {
      for (const send of [() => Promise.reject(new Error("socket hang up")), () => undefined]) {
        const calls = stubServer({ send });
        const err = await rejectsWith(
          Subscription.process(merchant.secret(), 7, 0, 20, options),
          "transaction_not_confirmed"
        );
        assert.equal(err.txid, calls.sent[0].hash().toString("hex"));
        mock.restoreAll();
      }
    });
  });

  describe("waiting for the outcome", () => {
    it("keeps the txid when the outcome is unknown at the deadline, so the caller can look it up", async () => {
      const calls = stubServer({ transaction: expireAfterFirstPoll() });
      const err = await rejectsWith(
        Subscription.process(merchant.secret(), 7, 0, 20, options),
        "transaction_not_confirmed"
      );
      assert.equal(err.txid, calls.sent[0].hash().toString("hex"));
      assert.equal(err.detail, "NOT_FOUND");
      // The first transaction may still land: never send another one.
      assert.equal(calls.sent.length, 1);
      assert.equal(err.firstAttempt, undefined);
    });

    it("keeps polling until 10 s after the transaction's validity window ends, and no longer", async () => {
      // Each poll moves the clock: 9.999 s past maxTime (the transaction can't land any more, but the RPC server may
      // not have ingested it yet), then 10.001 s past it. A third poll would find it, so polling too long fails too.
      const clockAfterMaxTimeMs = [9_999, 10_001];
      const realNow = Date.now;
      let polls = 0;
      const calls = stubServer({
        transaction: () => {
          const offsetMs = clockAfterMaxTimeMs[polls++];
          if (offsetMs === undefined) return rawSuccess();
          const maxTimeMs = Number(calls.sent[0].timeBounds?.maxTime) * 1000;
          assert.ok(maxTimeMs > realNow());
          mock.method(Date, "now", () => maxTimeMs + offsetMs);
          return { status: "NOT_FOUND", latestLedger: 100 };
        },
      });
      const err = await rejectsWith(
        Subscription.process(merchant.secret(), 7, 0, 20, options),
        "transaction_not_confirmed"
      );
      assert.equal(polls, 2);
      assert.equal(err.txid, calls.sent[0].hash().toString("hex"));
      assert.equal(err.detail, "NOT_FOUND");
      assert.equal(calls.sent.length, 1);
    });

    for (const [label, firstPoll] of [
      ["a failed request", () => Promise.reject(new Error("blip"))],
      ["an invalid status", () => ({ status: { toString: null } })],
    ] as const) {
      it(`polls getTransaction again after ${label}`, async () => {
        let polls = 0;
        const calls = stubServer({ transaction: () => (++polls === 1 ? firstPoll() : rawSuccess()) });
        const result = await Subscription.process(merchant.secret(), 7, 0, 20, options);
        assert.deepEqual(result.result, RESULT);
        assert.deepEqual(calls.polled, [result.txid, result.txid]);
        assert.equal(calls.sent.length, 1);
      });
    }

    it("keeps the txid when the RPC returns an invalid status at the deadline", async () => {
      const expire = expireAfterFirstPoll();
      const calls = stubServer({
        transaction: () => ({ ...expire(), status: { toString: null } }),
      });
      const err = await rejectsWith(
        Subscription.process(merchant.secret(), 7, 0, 20, options),
        "transaction_not_confirmed"
      );
      assert.equal(calls.sent.length, 1);
      assert.equal(err.txid, calls.sent[0].hash().toString("hex"));
      assert.equal(err.detail, "getTransaction: invalid status");
      assert.equal(err.firstAttempt, undefined);
    });

    it("looks up the requested transaction again when the RPC returns a different successful transaction", async () => {
      let polls = 0;
      const calls = stubServer({
        transaction: () => (++polls === 1 ? { ...rawSuccess(undefined, 999), txHash: "b".repeat(64) } : rawSuccess()),
      });
      const result = await Subscription.process(merchant.secret(), 7, 0, 20, options);
      assert.equal(result.ledger, 101);
      assert.deepEqual(calls.polled, [result.txid, result.txid]);
      assert.equal(calls.sent.length, 1);
    });

    it("accepts a reply without txHash when its envelope is the sent transaction's, and polls again when it has neither", async () => {
      let polls = 0;
      let sentXdr = "";
      const calls = stubServer({
        send: (tx: StellarSdk.Transaction) => {
          sentXdr = tx.toEnvelope().toXDR("base64");
          return { status: "PENDING", hash: tx.hash().toString("hex"), latestLedger: 100 };
        },
        transaction: () => {
          polls += 1;
          return polls === 1
            ? { ...rawSuccess(), txHash: undefined }
            : { ...rawSuccess(), txHash: undefined, envelopeXdr: sentXdr };
        },
      });
      const result = await Subscription.process(merchant.secret(), 7, 0, 20, options);
      assert.equal(result.ledger, 101);
      assert.equal(calls.polled.length, 2);
    });

    it("polls again when the looked-up envelope is another transaction's, and accepts the sent one", async () => {
      const other = new StellarSdk.TransactionBuilder(new StellarSdk.Account(merchant.publicKey(), "1"), {
        fee: "100",
        networkPassphrase: "Pi Testnet",
        timebounds: { minTime: 0, maxTime: 0 },
      })
        .addOperation(StellarSdk.Operation.bumpSequence({ bumpTo: "2" }))
        .build()
        .toEnvelope()
        .toXDR("base64");
      let polls = 0;
      const calls: ReturnType<typeof stubServer> = stubServer({
        transaction: () => {
          const envelopeXdr = ++polls === 1 ? other : calls.sent[0].toEnvelope().toXDR("base64");
          return { ...rawSuccess(undefined, 100), envelopeXdr };
        },
      });
      const result = await Subscription.process(merchant.secret(), 7, 0, 20, options);
      assert.equal(result.txid, calls.sent[0].hash().toString("hex"));
      assert.equal(calls.polled.length, 2);
    });

    it("accepts a fee-bump envelope whose inner transaction is the sent one", async () => {
      const calls: ReturnType<typeof stubServer> = stubServer({
        transaction: () => {
          const bump = StellarSdk.TransactionBuilder.buildFeeBumpTransaction(
            merchant,
            "100000000",
            calls.sent[0],
            "Pi Testnet"
          );
          return { ...rawSuccess(undefined, 100), envelopeXdr: bump.toEnvelope().toXDR("base64") };
        },
      });
      const result = await Subscription.process(merchant.secret(), 7, 0, 20, options);
      assert.equal(result.txid, calls.sent[0].hash().toString("hex"));
      assert.equal(calls.polled.length, 1);
    });

    it("refuses an account row keyed to another account", async () => {
      const reply = accountEntries();
      reply.entries[0].key = xdr.LedgerKey.account(
        new xdr.LedgerKeyAccount({ accountId: StellarSdk.Keypair.random().xdrAccountId() })
      ).toXDR("base64");
      const calls = stubServer({ ledgerEntries: () => reply });
      await rejectsWith(Subscription.process(merchant.secret(), 7, 0, 20, options), "unexpected_response");
      assert.equal(calls.sent.length, 0);
    });

    it("polls again when a successful lookup contains a failed transaction result", async () => {
      let polls = 0;
      const calls = stubServer({
        transaction: () =>
          ++polls === 1
            ? {
                ...rawSuccess(undefined, 100),
                resultXdr: transactionResultXdr(xdr.TransactionResultResult.txFailed([])),
              }
            : { ...rawSuccess(), resultXdr: transactionResultXdr(xdr.TransactionResultResult.txSuccess([])) },
      });
      const result = await Subscription.process(merchant.secret(), 7, 0, 20, options);
      assert.equal(result.ledger, 101);
      assert.deepEqual(calls.polled, [result.txid, result.txid]);
      assert.equal(calls.sent.length, 1);
    });

    it("reports a failed transaction as transaction_failed with its result code", async () => {
      const calls = stubServer({
        transaction: () => ({
          status: "FAILED",
          resultXdr: transactionResultXdr(xdr.TransactionResultResult.txFailed([])),
        }),
      });
      const err = await rejectsWith(Subscription.process(merchant.secret(), 7, 0, 20, options), "transaction_failed");
      assert.equal(err.detail, "txFailed");
      assert.equal(err.txid, calls.sent[0].hash().toString("hex"));
    });

    it("says so when a failed transaction's result can't be read, rather than leaving the detail empty", async () => {
      stubServer({ transaction: () => ({ status: "FAILED", resultXdr: "not xdr" }) });
      const err = await rejectsWith(Subscription.process(merchant.secret(), 7, 0, 20, options), "transaction_failed");
      assert.equal(err.detail, "unreadable transaction result");
    });

    describe("a contract call that failed on chain", () => {
      // A transaction whose contract call failed with this code, as getTransaction reports it.
      const failedCall = (code: string) => ({
        status: "FAILED",
        ledger: 100,
        resultXdr: transactionResultXdr(
          xdr.TransactionResultResult.txFailed([
            xdr.OperationResult.opInner(
              xdr.OperationResultTr.invokeHostFunction(
                (
                  xdr.InvokeHostFunctionResult as unknown as Record<
                    string,
                    () => StellarSdk.xdr.InvokeHostFunctionResult
                  >
                )[code]()
              )
            ),
          ])
        ),
      });

      // Every simulateTransaction reply outside the shapes the call accepts (error, restore needed, success with
      // exactly one readable result) is unexpected_response before anything is signed, on either attempt.
      describe("malformed simulation replies", () => {
        const good = rawSimulation();
        const [invocation] = good.results;
        const withoutKey = (key: string) => () => {
          const reply: Record<string, unknown> = rawSimulation();
          delete reply[key];
          return reply;
        };
        const malformed: [string, () => unknown][] = [
          ["missing transactionData", withoutKey("transactionData")],
          ["empty transactionData", () => ({ ...good, transactionData: "" })],
          ["undecodable transactionData", () => ({ ...good, transactionData: "YWI=" })],
          ["non-string transactionData", () => ({ ...good, transactionData: 7 })],
          ["missing results", withoutKey("results")],
          ["empty results", () => ({ ...good, results: [] })],
          ["results that aren't a list", () => ({ ...good, results: invocation })],
          ["a result that isn't an object", () => ({ ...good, results: [invocation.xdr] })],
          ["a result without xdr", () => ({ ...good, results: [{ auth: [] }] })],
          ["a result with empty xdr", () => ({ ...good, results: [{ auth: [], xdr: "" }] })],
          ["a result with undecodable xdr", () => ({ ...good, results: [{ auth: [], xdr: "YWI=" }] })],
          ["multiple results", () => ({ ...good, results: [invocation, invocation] })],
          ["auth that isn't a list", () => ({ ...good, results: [{ ...invocation, auth: "" }] })],
          ["a non-string auth entry", () => ({ ...good, results: [{ ...invocation, auth: [1] }] })],
          ["an undecodable auth entry", () => ({ ...good, results: [{ ...invocation, auth: ["YWI="] }] })],
          ["a non-string error", () => ({ id: "sim", latestLedger: 100, error: { message: "failed" } })],
          ["an empty error", () => ({ id: "sim", latestLedger: 100, error: "" })],
          ["an error alongside success fields", () => ({ ...good, error: "HostError: Error(Contract, #9)" })],
          ["_parsed on a success", () => ({ ...good, _parsed: true })],
          ["_parsed: false", () => ({ ...good, _parsed: false })],
          ["missing minResourceFee", withoutKey("minResourceFee")],
          ["missing latestLedger", withoutKey("latestLedger")],
          ["a non-integer latestLedger", () => ({ ...good, latestLedger: 100.5 })],
          ["a string latestLedger", () => ({ ...good, latestLedger: "100" })],
          ["events that aren't a list", () => ({ ...good, events: "AAAA" })],
          ["an undecodable event", () => ({ ...good, events: ["YWI="] })],
          [
            "a restorePreamble alongside an error",
            () => ({
              id: "sim",
              latestLedger: 100,
              error: "HostError",
              restorePreamble: { minResourceFee: "10", transactionData: good.transactionData },
            }),
          ],
          ["a restorePreamble that isn't an object", () => ({ ...good, restorePreamble: "yes" })],
          [
            "a restorePreamble with empty transactionData",
            () => ({ ...good, restorePreamble: { minResourceFee: "10", transactionData: "" } }),
          ],
          [
            "a restorePreamble without minResourceFee",
            () => ({ ...good, restorePreamble: { transactionData: good.transactionData } }),
          ],
        ];

        for (const [label, reply] of malformed) {
          it(`${label}: unexpected_response, nothing signed or sent, on the first attempt and on the retry`, async () => {
            // simulate mode
            let calls = stubServer({ simulate: reply });
            let err = await rejectsWith(
              Subscription.process(merchant.secret(), 7, 0, 20, { ...options, mode: "simulate" }),
              "unexpected_response"
            );
            assert.match(err.detail ?? "", /^Simulation: /);
            mock.restoreAll();

            // first attempt
            calls = stubServer({ simulate: reply });
            let sign = mock.method(StellarSdk.Transaction.prototype, "sign");
            err = await rejectsWith(Subscription.process(merchant.secret(), 7, 0, 20, options), "unexpected_response");
            assert.match(err.detail ?? "", /^Simulation: /);
            assert.equal(err.firstAttempt, undefined);
            assert.equal(sign.mock.callCount(), 0);
            assert.equal(calls.sent.length, 0);
            mock.restoreAll();

            // retry: the first attempt failed on chain, the retry's simulation is malformed
            let simulations = 0;
            calls = stubServer({
              simulate: () => (++simulations === 1 ? rawSimulation() : reply()),
              transaction: () => failedCall("invokeHostFunctionTrapped"),
            });
            sign = mock.method(StellarSdk.Transaction.prototype, "sign");
            err = await rejectsWith(Subscription.process(merchant.secret(), 7, 0, 20, options), "unexpected_response");
            assert.match(err.detail ?? "", /^Simulation: /);
            assert.equal(calls.simulated.length, 2);
            assert.equal(sign.mock.callCount(), 1, "only the first attempt was signed");
            assert.equal(calls.sent.length, 1, "only the first attempt was sent");
            assert.equal(err.txid, undefined);
            assert.deepEqual(err.firstAttempt, {
              txid: calls.sent[0].hash().toString("hex"),
              detail: "txFailed: invokeHostFunctionTrapped",
            });
          });
        }

        it("accepts a success reply without auth and with an empty events list, in both modes", async () => {
          const reply = () => ({ ...good, events: [], results: [{ xdr: invocation.xdr }] });
          stubServer({ simulate: reply });
          assert.deepEqual(
            await Subscription.process(merchant.secret(), 7, 0, 20, { ...options, mode: "simulate" }),
            RESULT
          );
          mock.restoreAll();
          const calls = stubServer({ simulate: reply });
          const result = await Subscription.process(merchant.secret(), 7, 0, 20, options);
          assert.deepEqual(result.result, RESULT);
          assert.equal(calls.sent.length, 1);
        });

        it("requires the simulated return value to be a ProcessResult before signing", async () => {
          const wrongResult = () => rawSimulation(xdr.ScVal.scvVoid());
          let simulations = 0;
          let calls = stubServer({
            simulate: () => (++simulations === 1 ? rawSimulation() : wrongResult()),
            transaction: () => failedCall("invokeHostFunctionTrapped"),
          });
          let sign = mock.method(StellarSdk.Transaction.prototype, "sign");
          const err = await rejectsWith(
            Subscription.process(merchant.secret(), 7, 0, 20, options),
            "unexpected_response"
          );
          assert.match(err.detail ?? "", /did not return a ProcessResult/);
          assert.equal(sign.mock.callCount(), 1);
          assert.equal(calls.sent.length, 1);
          assert.equal(err.txid, undefined);
          assert.equal(err.firstAttempt?.txid, calls.sent[0].hash().toString("hex"));
          mock.restoreAll();

          calls = stubServer({ simulate: wrongResult });
          sign = mock.method(StellarSdk.Transaction.prototype, "sign");
          for (const mode of ["simulate", "submit"] as const) {
            await rejectsWith(
              Subscription.process(merchant.secret(), 7, 0, 20, { ...options, mode }),
              "unexpected_response"
            );
          }
          assert.equal(sign.mock.callCount(), 0);
          assert.equal(calls.sent.length, 0);
        });
      });

      it("retries after a fee-bumped failure only when its inner result names the sent transaction", async () => {
        for (const ours of [true, false]) {
          // A result naming another transaction confirms nothing: polling goes on until the deadline.
          const expire = expireAfterFirstPoll();
          const calls: ReturnType<typeof stubServer> = stubServer({
            transaction: () => (!ours && expire(), {
              status: "FAILED",
              ledger: 100,
              resultXdr: transactionResultXdr(
                xdr.TransactionResultResult.txFeeBumpInnerFailed(
                  new xdr.InnerTransactionResultPair({
                    transactionHash: ours ? calls.sent[calls.sent.length - 1].hash() : Buffer.alloc(32),
                    result: new xdr.InnerTransactionResult({
                      feeCharged: xdr.Int64.fromString("100"),
                      result: xdr.InnerTransactionResultResult.txFailed([
                        xdr.OperationResult.opInner(
                          xdr.OperationResultTr.invokeHostFunction(xdr.InvokeHostFunctionResult.invokeHostFunctionTrapped())
                        ),
                      ]),
                      ext: new xdr.InnerTransactionResultExt(0),
                    }),
                  })
                )
              ),
            }),
          });
          await Subscription.process(merchant.secret(), 7, 0, 20, options).catch(() => undefined);
          assert.equal(calls.sent.length > 1, ours, ours ? "retried" : "not retried");
          mock.restoreAll();
        }
      });

      it("doesn't take a failed fee-bump wrapping a successful inner result as a confirmed failure", async () => {
        const expire = expireAfterFirstPoll();
        const calls: ReturnType<typeof stubServer> = stubServer({
          transaction: () => (
            expire(),
            {
              status: "FAILED",
              ledger: 100,
              resultXdr: transactionResultXdr(
                xdr.TransactionResultResult.txFeeBumpInnerFailed(
                  new xdr.InnerTransactionResultPair({
                    transactionHash: calls.sent[0].hash(),
                    result: new xdr.InnerTransactionResult({
                      feeCharged: xdr.Int64.fromString("100"),
                      result: xdr.InnerTransactionResultResult.txSuccess([]),
                      ext: new xdr.InnerTransactionResultExt(0),
                    }),
                  })
                )
              ),
            }
          ),
        });
        await rejectsWith(Subscription.process(merchant.secret(), 7, 0, 20, options), "transaction_not_confirmed");
        assert.equal(calls.sent.length, 1);
      });

      it("doesn't retry an apparent failure with a missing or different transaction hash", async () => {
        for (const txHash of [undefined, "b".repeat(64)]) {
          let polls = 0;
          const expire = expireAfterFirstPoll();
          const calls = stubServer({
            transaction: () => {
              if (++polls === 2) expire();
              return { ...failedCall("invokeHostFunctionTrapped"), txHash };
            },
          });
          const err = await rejectsWith(
            Subscription.process(merchant.secret(), 7, 0, 20, options),
            "transaction_not_confirmed"
          );
          assert.equal(calls.sent.length, 1);
          assert.equal(calls.simulated.length, 1);
          assert.equal(err.txid, calls.sent[0].hash().toString("hex"));
          assert.deepEqual(calls.polled, [err.txid, err.txid]);
          assert.match(String(err.detail), /hash did not match/);
          assert.equal(err.firstAttempt, undefined);
          mock.restoreAll();
        }
      });

      it("doesn't report a confirmed failure when the result XDR says the transaction succeeded", async () => {
        const expire = expireAfterFirstPoll();
        const calls = stubServer({
          transaction: () => ({
            ...expire(),
            status: "FAILED",
            ledger: 100,
            resultXdr: transactionResultXdr(xdr.TransactionResultResult.txSuccess([])),
          }),
        });
        const err = await rejectsWith(
          Subscription.process(merchant.secret(), 7, 0, 20, options),
          "transaction_not_confirmed"
        );
        assert.equal(calls.sent.length, 1);
        assert.equal(err.txid, calls.sent[0].hash().toString("hex"));
        assert.match(String(err.detail), /FAILED status with a successful transaction result/);
      });

      it("polls the first hash again when a retryable failure carries successful contract metadata", async () => {
        let polls = 0;
        const failed = failedCall("invokeHostFunctionTrapped");
        const success = rawSuccess();
        const calls = stubServer({
          transaction: () => (++polls === 1 ? { ...failed, resultMetaXdr: success.resultMetaXdr } : success),
        });
        const result = await Subscription.process(merchant.secret(), 7, 0, 20, options);
        const firstHash = calls.sent[0].hash().toString("hex");
        assert.equal(calls.sent.length, 1);
        assert.equal(calls.simulated.length, 1);
        assert.deepEqual(calls.polled, [firstHash, firstHash]);
        assert.equal(result.txid, firstHash);
        assert.equal(result.firstAttempt, undefined);
      });

      it("keeps a retry unconfirmed when its failed lookup carries successful contract metadata", async () => {
        const failed = failedCall("invokeHostFunctionTrapped");
        const successfulMeta = new xdr.TransactionMeta(
          4,
          new xdr.TransactionMetaV4({
            ext: new xdr.ExtensionPoint(0),
            txChangesBefore: [],
            operations: [],
            txChangesAfter: [],
            sorobanMeta: new xdr.SorobanTransactionMetaV2({
              ext: new xdr.SorobanTransactionMetaExt(0),
              returnValue: processResultScVal(RESULT),
            }),
            events: [],
            diagnosticEvents: [],
          })
        ).toXDR("base64");
        const expire = expireAfterFirstPoll();
        let polls = 0;
        const calls = stubServer({
          transaction: () => {
            if (++polls === 1) return failed;
            expire();
            return { ...failed, resultMetaXdr: successfulMeta };
          },
        });
        const err = await rejectsWith(
          Subscription.process(merchant.secret(), 7, 0, 20, options),
          "transaction_not_confirmed"
        );
        assert.equal(calls.sent.length, 2);
        assert.equal(err.txid, calls.sent[1].hash().toString("hex"));
        assert.equal(err.firstAttempt?.txid, calls.sent[0].hash().toString("hex"));
        assert.equal(err.detail, "getTransaction: FAILED status with a contract return value");
      });

      it("doesn't retry a failure result with more operations than the submitted transaction", async () => {
        const { resultXdr } = failedCall("invokeHostFunctionTrapped");
        const [op] = xdr.TransactionResult.fromXDR(resultXdr, "base64").result().results();
        const calls = stubServer({
          transaction: () => ({
            status: "FAILED",
            ledger: 100,
            resultXdr: transactionResultXdr(xdr.TransactionResultResult.txFailed([op, op])),
          }),
        });
        const err = await rejectsWith(Subscription.process(merchant.secret(), 7, 0, 20, options), "transaction_failed");
        assert.equal(calls.sent.length, 1);
        assert.equal(err.detail, "txFailed");
        assert.equal(err.firstAttempt, undefined);
      });

      for (const code of [
        "invokeHostFunctionTrapped",
        "invokeHostFunctionResourceLimitExceeded",
        "invokeHostFunctionInsufficientRefundableFee",
      ]) {
        it(`is simulated and sent once more after ${code}, and returns the retry's result`, async () => {
          let polls = 0;
          // The first attempt used sequence 42, so the RPC server now reports 42. The retry's simulation charges a
          // renewal that fell due, so it reserves more.
          const calls = stubServer({
            ledgerEntries: () => accountEntries(calls.ledgerEntries === 1 ? "41" : "42"),
            simulate: () => (calls.simulated.length === 1 ? rawSimulation() : rawSimulationReserving(2_000_000)),
            transaction: () =>
              ++polls === 1
                ? { ...failedCall(code), resultMetaXdr: resultMetaXdr(xdr.ScVal.scvBool(false)) }
                : rawSuccess(),
          });
          const result = await Subscription.process(merchant.secret(), 7, 0, 20, options);

          assert.equal(calls.sent.length, 2);
          assert.equal(calls.simulated.length, 2, "simulated again, so the retry covers what changed");
          assert.equal(calls.ledgerEntries, 2, "account reloaded");
          assert.deepEqual(
            calls.sent.map((tx) => tx.sequence),
            ["42", "43"]
          );
          const [first, second] = calls.sent.map((tx) => tx.hash().toString("hex"));
          assert.notEqual(first, second);
          // The first attempt's fee was paid too, so the result names it.
          assert.deepEqual(result, {
            txid: second,
            ledger: 101,
            result: RESULT,
            firstAttempt: { txid: first, detail: `txFailed: ${code}` },
          });
        });
      }

      it("doesn't send a retry after invokeHostFunctionResourceLimitExceeded that reserves no more than the first attempt", async () => {
        let polls = 0;
        const calls = stubServer({
          simulate: () => rawSimulationReserving(calls.simulated.length === 1 ? 2_000_000 : 1_999_999),
          transaction: () => (++polls === 1 ? failedCall("invokeHostFunctionResourceLimitExceeded") : rawSuccess()),
        });
        const err = await rejectsWith(Subscription.process(merchant.secret(), 7, 0, 20, options), "transaction_failed");
        assert.equal(calls.simulated.length, 2, "the retry was prepared");
        assert.equal(calls.sent.length, 1, "but not sent: it would run out of resources the same way");
        // Reported as if there had been no retry: nothing else was sent.
        assert.equal(err.txid, calls.sent[0].hash().toString("hex"));
        assert.equal(err.detail, "txFailed: invokeHostFunctionResourceLimitExceeded");
        assert.equal(err.firstAttempt, undefined);
      });

      it("still sends a retry with the same reservation after a trap or an insufficient refundable fee", async () => {
        for (const code of ["invokeHostFunctionTrapped", "invokeHostFunctionInsufficientRefundableFee"]) {
          let polls = 0;
          const calls = stubServer({
            transaction: () => (++polls === 1 ? failedCall(code) : rawSuccess()),
          });
          const result = await Subscription.process(merchant.secret(), 7, 0, 20, options);
          assert.equal(calls.sent.length, 2, code);
          assert.equal(result.firstAttempt?.detail, `txFailed: ${code}`);
          mock.restoreAll();
        }
      });

      it("has no firstAttempt on a result that needed no retry", async () => {
        stubServer();
        const result = await Subscription.process(merchant.secret(), 7, 0, 20, options);
        assert.equal("firstAttempt" in result, false);
      });

      it("isn't retried with retry: false", async () => {
        const calls = stubServer({ transaction: () => failedCall("invokeHostFunctionTrapped") });
        const err = await rejectsWith(
          Subscription.process(merchant.secret(), 7, 0, 20, { ...options, retry: false }),
          "transaction_failed"
        );
        assert.equal(calls.sent.length, 1);
        assert.equal(err.txid, calls.sent[0].hash().toString("hex"));
        assert.equal(err.detail, "txFailed: invokeHostFunctionTrapped");
        assert.equal(err.firstAttempt, undefined);
      });

      it("rejects a retry option that isn't a boolean, before sending anything", async () => {
        for (const retry of ["no", null, 1, {}] as unknown as boolean[]) {
          const calls = stubServer();
          const err = await rejectsWith(
            Subscription.process(merchant.secret(), 7, 0, 20, { ...options, retry }),
            "invalid_options"
          );
          assert.equal(err.detail, "retry must be true or false", String(retry));
          assert.equal(calls.simulated.length, 0, String(retry));
          mock.restoreAll();
        }
      });

      it("names both transactions when the retry is sent but its outcome isn't known", async () => {
        let polls = 0;
        const expire = expireAfterFirstPoll();
        const calls = stubServer({
          transaction: () => (++polls === 1 ? failedCall("invokeHostFunctionTrapped") : expire()),
        });
        const err = await rejectsWith(
          Subscription.process(merchant.secret(), 7, 0, 20, options),
          "transaction_not_confirmed"
        );
        assert.equal(calls.sent.length, 2);
        const [first, second] = calls.sent.map((tx) => tx.hash().toString("hex"));
        // The retry may still land: its txid is the one to look up, and the first one's fee was paid.
        assert.equal(err.txid, second);
        assert.equal(err.detail, "NOT_FOUND");
        assert.deepEqual(err.firstAttempt, { txid: first, detail: "txFailed: invokeHostFunctionTrapped" });
        assert.match(err.message, new RegExp(`retried once: the first attempt, ${first}, failed with`));
      });

      it("names both transactions when the retry lookup returns an invalid status at the deadline", async () => {
        let polls = 0;
        const expire = expireAfterFirstPoll();
        const calls = stubServer({
          transaction: () =>
            ++polls === 1 ? failedCall("invokeHostFunctionTrapped") : { ...expire(), status: { toString: null } },
        });
        const err = await rejectsWith(
          Subscription.process(merchant.secret(), 7, 0, 20, options),
          "transaction_not_confirmed"
        );
        assert.equal(calls.sent.length, 2);
        const [first, second] = calls.sent.map((tx) => tx.hash().toString("hex"));
        assert.equal(err.txid, second);
        assert.equal(err.detail, "getTransaction: invalid status");
        assert.deepEqual(err.firstAttempt, { txid: first, detail: "txFailed: invokeHostFunctionTrapped" });
      });

      it("keeps the retry unconfirmed when its successful lookup contradicts the result XDR", async () => {
        const expire = expireAfterFirstPoll();
        const calls = stubServer({
          transaction: () => {
            const failed = failedCall("invokeHostFunctionTrapped");
            if (calls.sent.length === 1) return failed;
            expire();
            return { ...rawSuccess(), resultXdr: failed.resultXdr };
          },
        });
        const err = await rejectsWith(
          Subscription.process(merchant.secret(), 7, 0, 20, options),
          "transaction_not_confirmed"
        );
        assert.equal(calls.sent.length, 2);
        const [first, second] = calls.sent.map((tx) => tx.hash().toString("hex"));
        assert.equal(err.txid, second);
        assert.equal(err.detail, "getTransaction: SUCCESS status with a failed transaction result");
        assert.deepEqual(err.firstAttempt, { txid: first, detail: "txFailed: invokeHostFunctionTrapped" });
        assert.deepEqual(calls.polled, [first, second]);
      });

      it("keeps the retry hash when the send error can't be formatted", async () => {
        const calls = stubServer({
          send: () => {
            if (calls.sent.length === 2) {
              throw { code: -32603, data: unformattable(), toString: null };
            }
            return { status: "PENDING" };
          },
          transaction: () => failedCall("invokeHostFunctionTrapped"),
        });
        const err = await rejectsWith(
          Subscription.process(merchant.secret(), 7, 0, 20, options),
          "transaction_not_confirmed"
        );
        const [first, second] = calls.sent.map((tx) => tx.hash().toString("hex"));
        assert.equal(err.txid, second);
        assert.equal(err.detail, "<unreadable value>");
        assert.deepEqual(err.firstAttempt, { txid: first, detail: "txFailed: invokeHostFunctionTrapped" });
        assert.deepEqual(calls.polled, [first]);
      });

      it("keeps the retry hash when a successful retry's ledger can't be formatted", async () => {
        const calls = stubServer({
          transaction: () =>
            calls.sent.length === 1 ? failedCall("invokeHostFunctionTrapped") : rawSuccess(undefined, unformattable()),
        });
        const err = await rejectsWith(
          Subscription.process(merchant.secret(), 7, 0, 20, options),
          "unexpected_response"
        );
        const [first, second] = calls.sent.map((tx) => tx.hash().toString("hex"));
        assert.equal(err.txid, second);
        assert.equal(err.detail, "Transaction ledger: <unreadable value>");
        assert.deepEqual(err.firstAttempt, { txid: first, detail: "txFailed: invokeHostFunctionTrapped" });
      });

      it("shortens a huge unreadable value in the detail, and keeps the retry hash", async () => {
        const huge = Array.from({ length: 20_000 }, (_, i) => i);
        const calls = stubServer({
          transaction: () =>
            calls.sent.length === 1 ? failedCall("invokeHostFunctionTrapped") : rawSuccess(undefined, huge),
        });
        const err = await rejectsWith(
          Subscription.process(merchant.secret(), 7, 0, 20, options),
          "unexpected_response"
        );
        const [first, second] = calls.sent.map((tx) => tx.hash().toString("hex"));
        assert.equal(err.txid, second);
        const full = JSON.stringify(huge);
        assert.equal(err.detail, `Transaction ledger: ${full.slice(0, 500)}... (${full.length} characters)`);
        assert.deepEqual(err.firstAttempt, { txid: first, detail: "txFailed: invokeHostFunctionTrapped" });
      });

      it("doesn't send the retry when the window has run short by the time it's ready", async () => {
        let simulations = 0;
        const realNow = Date.now;
        const calls = stubServer({
          simulate: () => {
            // The retry's simulation ends 11 s later, leaving under 90 s of the 100 s validity window.
            if (++simulations === 2) mock.method(Date, "now", () => realNow() + 11_000);
            return rawSimulation();
          },
          transaction: () => failedCall("invokeHostFunctionTrapped"),
        });
        const err = await rejectsWith(
          Subscription.process(merchant.secret(), 7, 0, 20, { ...options, timeoutSecs: 100 }),
          "transaction_failed"
        );
        assert.equal(calls.simulated.length, 2, "the retry got as far as simulating");
        assert.equal(calls.sent.length, 1, "but wasn't sent");
        // Reported like a call that wasn't retried.
        assert.equal(err.txid, calls.sent[0].hash().toString("hex"));
        assert.equal(err.detail, "txFailed: invokeHostFunctionTrapped");
        assert.equal(err.firstAttempt, undefined);
        assert.equal(err.message, "The transaction failed on chain.");
      });

      it("doesn't send the first transaction after its validity window has ended", async () => {
        const realNow = Date.now;
        const calls = stubServer({
          simulate: () => {
            // The simulation ends after the 100 s validity window.
            mock.method(Date, "now", () => realNow() + 101_000);
            return rawSimulation();
          },
        });
        const err = await rejectsWith(
          Subscription.process(merchant.secret(), 7, 0, 20, { ...options, timeoutSecs: 100 }),
          "rpc_error"
        );
        assert.match(String(err.detail), /validity window ended/);
        assert.equal(err.txid, undefined);
        assert.equal(calls.sent.length, 0);
      });

      it("doesn't sign a transaction whose assembled fee isn't the inclusion fee plus the declared resource fee", async () => {
        // As if the installed Stellar SDK assembled the transaction with another resource fee than the one set
        // (assembleTransaction builds it with TransactionBuilder.cloneFrom).
        const cloneFrom = StellarSdk.TransactionBuilder.cloneFrom;
        mock.method(
          StellarSdk.TransactionBuilder,
          "cloneFrom",
          (tx: StellarSdk.Transaction, opts: NonNullable<Parameters<typeof StellarSdk.TransactionBuilder.cloneFrom>[1]>) =>
            cloneFrom(tx, {
              ...opts,
              sorobanData: new StellarSdk.SorobanDataBuilder(opts.sorobanData).setResourceFee(1).build(),
            })
        );
        const calls = stubServer();
        const sign = mock.method(StellarSdk.Transaction.prototype, "sign");
        const err = await rejectsWith(Subscription.process(merchant.secret(), 7, 0, 20, options), "unexpected_response");
        assert.match(String(err.detail), /assembled transaction's fee .* Nothing was sent/);
        assert.equal(sign.mock.callCount(), 0);
        assert.equal(calls.sent.length, 0);
      });

      it("keeps about one ledger close (5 s) of the first transaction's window: with less left, nothing is sent", async () => {
        for (const [jumpMs, sent] of [
          [96_000, 0], // 3-4 s of the 100 s window left
          [93_000, 1], // 6-7 s left
        ] as const) {
          const realNow = Date.now;
          const calls = stubServer({
            simulate: () => {
              mock.method(Date, "now", () => realNow() + jumpMs);
              return rawSimulation();
            },
          });
          const call = Subscription.process(merchant.secret(), 7, 0, 20, { ...options, timeoutSecs: 100 });
          if (sent === 0) {
            const err = await rejectsWith(call, "rpc_error");
            assert.match(String(err.detail), /validity window ended.*Nothing was sent/);
            assert.equal(err.txid, undefined);
          } else {
            await call;
          }
          assert.equal(calls.sent.length, sent, `${jumpMs} ms`);
          mock.restoreAll();
        }
      });

      it("keeps no margin in a window of 10 s or less, which can't spare one", async () => {
        const realNow = Date.now;
        const calls = stubServer({
          simulate: () => {
            // 2-3 s of the 10 s window left.
            mock.method(Date, "now", () => realNow() + 7_000);
            return rawSimulation();
          },
        });
        await Subscription.process(merchant.secret(), 7, 0, 20, { ...options, timeoutSecs: 10 });
        assert.equal(calls.sent.length, 1);
      });

      it("is retried only once, and the error names both attempts", async () => {
        let polls = 0;
        const calls = stubServer({
          transaction: () =>
            failedCall(++polls === 1 ? "invokeHostFunctionTrapped" : "invokeHostFunctionResourceLimitExceeded"),
        });
        const err = await rejectsWith(Subscription.process(merchant.secret(), 7, 0, 20, options), "transaction_failed");

        assert.equal(calls.sent.length, 2);
        const [first, second] = calls.sent.map((tx) => tx.hash().toString("hex"));
        assert.notEqual(first, second);
        assert.equal(err.txid, second);
        assert.deepEqual(err.firstAttempt, { txid: first, detail: "txFailed: invokeHostFunctionTrapped" });
        // detail keeps its exact value; the retry is reported in firstAttempt and the message.
        assert.equal(err.detail, "txFailed: invokeHostFunctionResourceLimitExceeded");
        assert.equal(
          err.message,
          `The transaction failed on chain. (retried once: the first attempt, ${first}, failed with txFailed: invokeHostFunctionTrapped)`
        );
      });

      it("builds the retry on the next sequence number even if the RPC server hasn't seen the first one yet", async () => {
        let polls = 0;
        const calls = stubServer({
          ledgerEntries: () => accountEntries("41"),
          transaction: () => (++polls === 1 ? failedCall("invokeHostFunctionTrapped") : rawSuccess()),
        });
        await Subscription.process(merchant.secret(), 7, 0, 20, options);
        assert.deepEqual(
          calls.sent.map((tx) => tx.sequence),
          ["42", "43"]
        );
      });

      it("uses a newer sequence number when the RPC server reports one (another transaction from the wallet)", async () => {
        let polls = 0;
        const calls = stubServer({
          ledgerEntries: () => accountEntries(calls.ledgerEntries === 1 ? "41" : "50"),
          transaction: () => (++polls === 1 ? failedCall("invokeHostFunctionTrapped") : rawSuccess()),
        });
        await Subscription.process(merchant.secret(), 7, 0, 20, options);
        assert.equal(calls.sent[1].sequence, "51");
      });

      it("doesn't retry when the first transaction used the last representable sequence number", async () => {
        const calls = stubServer({
          ledgerEntries: () => accountEntries("9223372036854775806"),
          transaction: () => failedCall("invokeHostFunctionTrapped"),
        });
        const err = await rejectsWith(Subscription.process(merchant.secret(), 7, 0, 20, options), "transaction_failed");
        assert.deepEqual(
          calls.sent.map((tx) => tx.sequence),
          ["9223372036854775807"]
        );
        assert.equal(calls.simulated.length, 1);
        assert.equal(err.txid, calls.sent[0].hash().toString("hex"));
        assert.equal(err.firstAttempt, undefined);
      });

      it("keeps the retry within the first transaction's validity window", async () => {
        let polls = 0;
        const realNow = Date.now;
        const calls = stubServer({
          transaction: () => {
            if (++polls > 1) return rawSuccess();
            // The first attempt fails 60 s into its 300 s window.
            mock.method(Date, "now", () => realNow() + 60_000);
            return failedCall("invokeHostFunctionTrapped");
          },
        });
        await Subscription.process(merchant.secret(), 7, 0, 20, { ...options, timeoutSecs: 300 });
        const [first, second] = calls.sent.map((tx) => Number(tx.timeBounds?.maxTime));
        assert.equal(second, first, "the retry ends with the first transaction's window");
      });

      it("isn't retried when too little of the validity window is left", async () => {
        const calls = stubServer({ transaction: () => failedCall("invokeHostFunctionTrapped") });
        const err = await rejectsWith(
          Subscription.process(merchant.secret(), 7, 0, 20, { ...options, timeoutSecs: 20 }),
          "transaction_failed"
        );
        // Decided before the retry starts: no account reload and no new simulation.
        assert.equal(calls.ledgerEntries, 1);
        assert.equal(calls.simulated.length, 1);
        assert.equal(calls.sent.length, 1);
        assert.equal(err.detail, "txFailed: invokeHostFunctionTrapped");
        assert.equal(err.firstAttempt, undefined);
      });

      it("gives a retry after insufficient_refundable_fee 3x the simulated resource fee, and the others the usual 1.5x", async () => {
        for (const [code, resourceFee] of [
          ["invokeHostFunctionTrapped", "1500"],
          ["invokeHostFunctionResourceLimitExceeded", "1500"],
          ["invokeHostFunctionInsufficientRefundableFee", "3000"],
        ]) {
          let polls = 0;
          const calls = stubServer({
            // The retry reserves more, as after a renewal that fell due (or it isn't sent after a resource limit).
            simulate: () => (calls.simulated.length === 1 ? rawSimulation() : rawSimulationReserving(2_000_000)),
            transaction: () => (++polls === 1 ? failedCall(code) : rawSuccess()),
          });
          await Subscription.process(merchant.secret(), 7, 0, 20, options);
          const fees = calls.sent.map((tx) => tx.toEnvelope().v1().tx().ext().sorobanData().resourceFee().toString());
          assert.deepEqual(fees, ["1500", resourceFee], code);
          mock.restoreAll();
        }
      });

      it("caps the retry's larger fee at what a transaction can carry instead of failing with fee_too_high", async () => {
        let polls = 0;
        // 1.5x fits in a u32 with the inclusion fee, 3x doesn't.
        const calls = stubServer({
          simulate: () => rawSimulation(undefined, "2000000000"),
          transaction: () => (++polls === 1 ? failedCall("invokeHostFunctionInsufficientRefundableFee") : rawSuccess()),
        });
        await Subscription.process(merchant.secret(), 7, 0, 20, options);
        assert.deepEqual(
          calls.sent.map((tx) => tx.fee),
          ["3000100000", "4294967295"]
        );
      });

      it("doesn't sign a retry whose fee exceeds maxFee (per attempt), and names the first attempt", async () => {
        let polls = 0;
        const calls = stubServer({
          transaction: () => (++polls === 1 ? failedCall("invokeHostFunctionInsufficientRefundableFee") : rawSuccess()),
        });
        const sign = mock.method(StellarSdk.Transaction.prototype, "sign");
        // The retry's larger margin (resource fee 3000) goes over a cap the first attempt fits.
        const err = await rejectsWith(
          Subscription.process(merchant.secret(), 7, 0, 20, { ...options, maxFee: 101500 }),
          "fee_too_high"
        );
        assert.equal(sign.mock.callCount(), 1);
        assert.equal(calls.sent.length, 1);
        assert.equal(err.txid, undefined);
        assert.match(err.detail ?? "", /^The transaction's fee, 103000 stroops, exceeds maxFee \(101500 stroops\)/);
        assert.deepEqual(err.firstAttempt, {
          txid: calls.sent[0].hash().toString("hex"),
          detail: "txFailed: invokeHostFunctionInsufficientRefundableFee",
        });
      });

      it("doesn't sign a retry when even the usual fee margin exceeds the transaction limit", async () => {
        let simulations = 0;
        const calls = stubServer({
          simulate: () => rawSimulation(undefined, ++simulations === 1 ? "1000" : "3000000000"),
          transaction: () => failedCall("invokeHostFunctionInsufficientRefundableFee"),
        });
        const sign = mock.method(StellarSdk.Transaction.prototype, "sign");

        const err = await rejectsWith(Subscription.process(merchant.secret(), 7, 0, 20, options), "fee_too_high");

        assert.equal(calls.simulated.length, 2);
        assert.equal(sign.mock.callCount(), 1);
        assert.equal(calls.sent.length, 1);
        assert.equal(err.txid, undefined);
        assert.deepEqual(err.firstAttempt, {
          txid: calls.sent[0].hash().toString("hex"),
          detail: "txFailed: invokeHostFunctionInsufficientRefundableFee",
        });
      });

      it("waits for an RPC server that hasn't reached the failed transaction's ledger before simulating again", async () => {
        let polls = 0;
        let simulations = 0;
        // Simulation 1 is the first attempt; 2 comes from a server still one ledger behind; 3 from one that caught up.
        const calls = stubServer({
          simulate: () => ({ ...rawSimulation(), latestLedger: ++simulations === 2 ? 99 : 100 }),
          transaction: () => (++polls === 1 ? failedCall("invokeHostFunctionTrapped") : rawSuccess()),
        });
        await Subscription.process(merchant.secret(), 7, 0, 20, options);
        assert.equal(calls.simulated.length, 3);
        assert.equal(calls.sent.length, 2);
      });

      it("gives up on a server that stays behind, and names the first attempt", async () => {
        let simulations = 0;
        const realNow = Date.now;
        const calls = stubServer({
          simulate: () => {
            if (++simulations === 2) mock.method(Date, "now", () => realNow() + 60_000); // past the wait
            return { ...rawSimulation(), latestLedger: simulations === 1 ? 100 : 99 };
          },
          transaction: () => failedCall("invokeHostFunctionTrapped"),
        });
        const err = await rejectsWith(
          Subscription.process(merchant.secret(), 7, 0, 20, { ...options, timeoutSecs: 600 }),
          "rpc_error"
        );
        assert.equal(calls.sent.length, 1);
        assert.equal(err.firstAttempt?.txid, calls.sent[0].hash().toString("hex"));
      });

      it("waits up to 15 s for the RPC server to reach the failed ledger, and not a moment longer", async () => {
        for (const [elapsed, retried] of [
          [14_999, true],
          [15_000, false],
        ] as const) {
          // A frozen clock that only moves when the test says so.
          let now = Date.now();
          mock.method(Date, "now", () => now);
          let simulations = 0;
          let polls = 0;
          const calls = stubServer({
            simulate: () => {
              // Simulation 2 is the retry's first: the server is still one ledger behind, and by the time it
              // answers the wait has run this long.
              if (++simulations === 2) now += elapsed;
              return { ...rawSimulation(), latestLedger: simulations === 2 ? 99 : 100 };
            },
            transaction: () => (++polls === 1 ? failedCall("invokeHostFunctionTrapped") : rawSuccess()),
          });
          const pending = Subscription.process(merchant.secret(), 7, 0, 20, options);
          if (retried) {
            const result = await pending;
            assert.equal(calls.simulated.length, 3, "simulated again before the wait ran out");
            assert.equal(calls.sent.length, 2);
            assert.equal(result.firstAttempt?.txid, calls.sent[0].hash().toString("hex"));
          } else {
            const err = await rejectsWith(pending, "rpc_error");
            assert.equal(calls.ledgerEntries, 2, "no request once the wait has run out");
            assert.equal(calls.simulated.length, 2);
            assert.equal(calls.sent.length, 1);
            assert.equal(err.detail, "The RPC server did not reach ledger 100 within 15 s (still at ledger 99)");
            assert.equal(err.firstAttempt?.txid, calls.sent[0].hash().toString("hex"));
          }
          mock.restoreAll();
        }
      });

      it("cuts a request's timeout during the wait to what is left of the 15 s", { timeout: 5000 }, async () => {
        for (const stuck of ["ledgerEntries", "simulate"] as const) {
          let now = Date.now();
          mock.method(Date, "now", () => now);
          let simulations = 0;
          const calls = stubServer({
            // After the retry's first simulation (behind, 14.9 s into the wait) the next request never answers.
            ledgerEntries: () =>
              stuck === "ledgerEntries" && calls.ledgerEntries === 3 ? new Promise(() => {}) : accountEntries(),
            simulate: () => {
              if (++simulations === 2) now += 14_900;
              if (stuck === "simulate" && simulations === 3) return new Promise(() => {});
              return { ...rawSimulation(), latestLedger: simulations === 2 ? 99 : 100 };
            },
            transaction: () => failedCall("invokeHostFunctionTrapped"),
          });
          const started = performance.now();
          const err = await rejectsWith(Subscription.process(merchant.secret(), 7, 0, 20, options), "rpc_error");
          // The 100 ms left (plus the poll pause, also cut to it), not the usual 30 s.
          assert.ok(performance.now() - started < 2000, `${stuck}: gave up after ${performance.now() - started} ms`);
          const method = stuck === "ledgerEntries" ? "getLedgerEntries" : "simulateTransaction";
          assert.match(String(err.detail), new RegExp(`^${method}: .*no answer within 1 s$`));
          assert.equal(err.firstAttempt?.txid, calls.sent[0].hash().toString("hex"));
          assert.equal(calls.sent.length, 1);
          mock.restoreAll();
        }
      });

      it("doesn't send when a caught-up simulation is returned at the wait deadline", async () => {
        let now = Date.now();
        mock.method(Date, "now", () => now);
        let simulations = 0;
        const calls = stubServer({
          simulate: () => {
            if (++simulations === 2) now += 15_000;
            return rawSimulation();
          },
          transaction: () => failedCall("invokeHostFunctionTrapped"),
        });
        const err = await rejectsWith(Subscription.process(merchant.secret(), 7, 0, 20, options), "rpc_error");
        assert.equal(calls.simulated.length, 2);
        assert.equal(calls.sent.length, 1);
        assert.equal(err.firstAttempt?.txid, calls.sent[0].hash().toString("hex"));
      });

      it("doesn't send the retry when its simulation has no readable latestLedger, and names the first attempt", async () => {
        for (const latestLedger of [undefined, null, "100", 100.5, Number.NaN, -1, 0, 2 ** 32]) {
          let simulations = 0;
          const calls = stubServer({
            simulate: () => (++simulations === 1 ? rawSimulation() : { ...rawSimulation(), latestLedger }),
            transaction: () => failedCall("invokeHostFunctionTrapped"),
          });
          const err = await rejectsWith(
            Subscription.process(merchant.secret(), 7, 0, 20, options),
            "unexpected_response"
          );
          assert.equal(calls.simulated.length, 2, String(latestLedger));
          assert.equal(calls.sent.length, 1, `retry not sent with latestLedger ${String(latestLedger)}`);
          // Nothing new was sent (no txid), but the first attempt was included and its fee paid.
          assert.equal(err.txid, undefined);
          assert.deepEqual(err.firstAttempt, {
            txid: calls.sent[0].hash().toString("hex"),
            detail: "txFailed: invokeHostFunctionTrapped",
          });
          assert.match(String(err.detail), /^Simulation: latestLedger is not a ledger number: /);
          mock.restoreAll();
        }
      });

      it("requires a known ledger on an early simulation error during retry preparation", async () => {
        for (const latestLedger of [0, undefined]) {
          let simulations = 0;
          const calls = stubServer({
            simulate: () =>
              ++simulations === 1 ? rawSimulation() : { error: "could not read latest ledger", latestLedger },
            transaction: () => failedCall("invokeHostFunctionTrapped"),
          });
          const err = await rejectsWith(
            Subscription.process(merchant.secret(), 7, 0, 20, options),
            "unexpected_response"
          );
          assert.equal(calls.simulated.length, 2);
          assert.equal(calls.sent.length, 1);
          assert.equal(err.txid, undefined);
          assert.equal(err.firstAttempt?.txid, calls.sent[0].hash().toString("hex"));
          assert.match(err.detail ?? "", /could not read latest ledger/, "the server's reason is kept");
          mock.restoreAll();
        }
      });

      it("doesn't sign a retry when its fresh simulation omits transaction data", async () => {
        // The SDK substitutes an empty footprint for an empty string just as for a missing value.
        for (const transactionData of [undefined, ""]) {
          let simulations = 0;
          const calls = stubServer({
            simulate: () => (++simulations === 1 ? rawSimulation() : { ...rawSimulation(), transactionData }),
            transaction: () => failedCall("invokeHostFunctionTrapped"),
          });
          const sign = mock.method(StellarSdk.Transaction.prototype, "sign");
          const err = await rejectsWith(
            Subscription.process(merchant.secret(), 7, 0, 20, options),
            "unexpected_response"
          );
          assert.match(err.detail ?? "", /transactionData/, JSON.stringify(transactionData));
          assert.equal(sign.mock.callCount(), 1, JSON.stringify(transactionData));
          assert.equal(calls.sent.length, 1);
          assert.equal(err.txid, undefined);
          assert.deepEqual(err.firstAttempt, {
            txid: calls.sent[0].hash().toString("hex"),
            detail: "txFailed: invokeHostFunctionTrapped",
          });
          mock.restoreAll();
        }
      });

      const [invocationResult] = rawSimulation().results;
      for (const [label, results] of [
        ["a missing return value", [{ auth: [] }]],
        ["an empty return value", [{ auth: [], xdr: "" }]],
        ["multiple invocation results", [invocationResult, invocationResult]],
      ] as const) {
        it(`doesn't sign a retry when its simulation has ${label}`, async () => {
          let simulations = 0;
          const calls = stubServer({
            simulate: () => (++simulations === 1 ? rawSimulation() : { ...rawSimulation(), results }),
            transaction: () => failedCall("invokeHostFunctionTrapped"),
          });
          const sign = mock.method(StellarSdk.Transaction.prototype, "sign");
          const err = await rejectsWith(
            Subscription.process(merchant.secret(), 7, 0, 20, options),
            "unexpected_response"
          );
          assert.match(err.detail ?? "", /invocation result/);
          assert.equal(sign.mock.callCount(), 1);
          assert.equal(calls.sent.length, 1);
          assert.equal(err.txid, undefined);
          assert.deepEqual(err.firstAttempt, {
            txid: calls.sent[0].hash().toString("hex"),
            detail: "txFailed: invokeHostFunctionTrapped",
          });
        });
      }

      it("isn't retried when the failed transaction's ledger is missing or unreadable", async () => {
        for (const ledger of [undefined, null, "100", 100.5, Number.NaN, -1, 0, 2 ** 32]) {
          const calls = stubServer({
            transaction: () => ({ ...failedCall("invokeHostFunctionTrapped"), ledger }),
          });
          const err = await rejectsWith(
            Subscription.process(merchant.secret(), 7, 0, 20, options),
            "transaction_failed"
          );
          assert.equal(calls.sent.length, 1, `no retry with ledger ${String(ledger)}`);
          assert.equal(calls.simulated.length, 1);
          assert.equal(err.txid, calls.sent[0].hash().toString("hex"));
          assert.equal(err.detail, "txFailed: invokeHostFunctionTrapped");
          assert.equal(err.firstAttempt, undefined);
          mock.restoreAll();
        }
      });

      it("names the first attempt even when the retry fails with an error that isn't a PiSubscriptionError", async () => {
        const calls = stubServer({ transaction: () => failedCall("invokeHostFunctionTrapped") });
        // Signing the retry throws a plain Error.
        const sign = StellarSdk.Transaction.prototype.sign;
        let signed = 0;
        mock.method(
          StellarSdk.Transaction.prototype,
          "sign",
          function (this: StellarSdk.Transaction, ...keys: StellarSdk.Keypair[]) {
            if (++signed === 2) throw new Error("boom");
            return sign.apply(this, keys);
          }
        );
        const err = await rejectsWith(
          Subscription.process(merchant.secret(), 7, 0, 20, options),
          "unexpected_response"
        );
        assert.equal(err.firstAttempt?.txid, calls.sent[0].hash().toString("hex"));
        assert.equal(err.detail, "boom");
        assert.match(err.message, /\(retried once: the first attempt/);
      });

      it("names the first attempt when the retry is refused by the RPC server", async () => {
        let sends = 0;
        const calls = stubServer({
          send: (tx: StellarSdk.Transaction) =>
            ++sends === 1
              ? { status: "PENDING", hash: tx.hash().toString("hex"), latestLedger: 100 }
              : { status: "TRY_AGAIN_LATER", hash: tx.hash().toString("hex"), latestLedger: 100 },
          transaction: () => failedCall("invokeHostFunctionTrapped"),
        });
        const err = await rejectsWith(
          Subscription.process(merchant.secret(), 7, 0, 20, options),
          "transaction_rejected"
        );
        const [first, second] = calls.sent.map((tx) => tx.hash().toString("hex"));
        assert.equal(err.txid, second);
        assert.deepEqual(err.firstAttempt, { txid: first, detail: "txFailed: invokeHostFunctionTrapped" });
        assert.equal(err.detail, "TRY_AGAIN_LATER");
        assert.match(err.message, new RegExp(`retried once: the first attempt, ${first}, failed with`));
      });

      it("polls for the retry when its rejection names the first attempt's hash, since the retry may still land", async () => {
        const calls = stubServer({
          send: (tx: StellarSdk.Transaction) =>
            calls.sent.length === 1
              ? { status: "PENDING", hash: tx.hash().toString("hex"), latestLedger: 100 }
              : {
                  status: "ERROR",
                  hash: calls.sent[0].hash().toString("hex"),
                  errorResultXdr: transactionResultXdr(xdr.TransactionResultResult.txBadSeq()),
                },
          transaction: (hash: string) =>
            hash === calls.sent[0].hash().toString("hex") ? failedCall("invokeHostFunctionTrapped") : rawSuccess(),
        });
        const result = await Subscription.process(merchant.secret(), 7, 0, 20, options);
        const [first, second] = calls.sent.map((tx) => tx.hash().toString("hex"));
        assert.equal(result.txid, second);
        assert.deepEqual(result.result, RESULT);
        assert.deepEqual(result.firstAttempt, { txid: first, detail: "txFailed: invokeHostFunctionTrapped" });
        assert.deepEqual(calls.polled, [first, second]);
      });

      it("keeps a retry with a contradictory send result unconfirmed when its lookup expires", async () => {
        const expire = expireAfterFirstPoll();
        const calls = stubServer({
          send: (tx: StellarSdk.Transaction) => ({
            status: calls.sent.length === 1 ? "PENDING" : "ERROR",
            hash: tx.hash().toString("hex"),
            errorResultXdr: transactionResultXdr(xdr.TransactionResultResult.txSuccess([])),
          }),
          transaction: () => (calls.sent.length === 1 ? failedCall("invokeHostFunctionTrapped") : expire()),
        });
        const err = await rejectsWith(
          Subscription.process(merchant.secret(), 7, 0, 20, options),
          "transaction_not_confirmed"
        );
        assert.equal(calls.sent.length, 2);
        const [first, second] = calls.sent.map((tx) => tx.hash().toString("hex"));
        assert.equal(err.txid, second);
        assert.equal(err.detail, "NOT_FOUND");
        assert.deepEqual(err.firstAttempt, { txid: first, detail: "txFailed: invokeHostFunctionTrapped" });
        assert.deepEqual(calls.polled, [first, second]);
      });

      it("reports a retry rejected under another hash or none as transaction_not_confirmed when it isn't found", async () => {
        for (const otherHash of ["first", undefined]) {
          let polls = 0;
          const expire = expireAfterFirstPoll();
          const calls = stubServer({
            send: (tx: StellarSdk.Transaction) =>
              calls.sent.length === 1
                ? { status: "PENDING", hash: tx.hash().toString("hex"), latestLedger: 100 }
                : {
                    status: "TRY_AGAIN_LATER",
                    hash: otherHash && calls.sent[0].hash().toString("hex"),
                    latestLedger: 100,
                  },
            transaction: () => (++polls === 1 ? failedCall("invokeHostFunctionTrapped") : expire()),
          });
          const err = await rejectsWith(
            Subscription.process(merchant.secret(), 7, 0, 20, options),
            "transaction_not_confirmed"
          );
          const [first, second] = calls.sent.map((tx) => tx.hash().toString("hex"));
          assert.equal(err.txid, second, String(otherHash));
          assert.equal(err.detail, "NOT_FOUND");
          assert.deepEqual(err.firstAttempt, { txid: first, detail: "txFailed: invokeHostFunctionTrapped" });
          assert.match(err.message, new RegExp(`retried once: the first attempt, ${first}, failed with`));
          assert.deepEqual(calls.polled, [first, second]);
          assert.equal(calls.sent.length, 2);
          mock.restoreAll();
        }
      });

      it("isn't retried when a new simulation can't help, and names the contract call's result code", async () => {
        for (const code of ["invokeHostFunctionMalformed", "invokeHostFunctionEntryArchived"]) {
          const calls = stubServer({ transaction: () => failedCall(code) });
          const err = await rejectsWith(
            Subscription.process(merchant.secret(), 7, 0, 20, options),
            "transaction_failed"
          );
          assert.equal(calls.sent.length, 1);
          assert.equal(err.detail, `txFailed: ${code}`);
          assert.equal(err.txid, calls.sent[0].hash().toString("hex"));
          mock.restoreAll();
        }
      });

      it("isn't retried when the transaction failed for a reason other than its contract call", async () => {
        for (const result of [
          xdr.TransactionResultResult.txFailed([]),
          xdr.TransactionResultResult.txInsufficientBalance(),
        ]) {
          const calls = stubServer({
            transaction: () => ({ status: "FAILED", ledger: 100, resultXdr: transactionResultXdr(result) }),
          });
          const err = await rejectsWith(
            Subscription.process(merchant.secret(), 7, 0, 20, options),
            "transaction_failed"
          );
          assert.equal(calls.sent.length, 1);
          assert.equal(calls.simulated.length, 1);
          assert.equal(err.detail, result.switch().name);
          assert.equal(err.firstAttempt, undefined);
          mock.restoreAll();
        }
      });

      it("reports the retry's own error when the new simulation fails", async () => {
        let simulations = 0;
        const calls = stubServer({
          simulate: () =>
            ++simulations === 1
              ? rawSimulation()
              : { id: "sim", latestLedger: 100, error: "HostError: Error(Contract, #9)" },
          transaction: () => failedCall("invokeHostFunctionTrapped"),
        });
        const err = await rejectsWith(Subscription.process(merchant.secret(), 7, 0, 20, options), "simulation_failed");
        assert.equal(err.contractErrorName, "NotServiceOwner");
        assert.equal(calls.sent.length, 1);
        // The first transaction was included and its fee paid, so the error still names it.
        const first = calls.sent[0].hash().toString("hex");
        assert.equal(err.txid, undefined);
        assert.deepEqual(err.firstAttempt, { txid: first, detail: "txFailed: invokeHostFunctionTrapped" });
        assert.equal(err.detail, "HostError: Error(Contract, #9)");
        assert.match(
          err.message,
          new RegExp(`NotServiceOwner \\(#9\\) \\(retried once: the first attempt, ${first}, failed with`)
        );
      });

      it("never retries in simulate mode, which sends nothing", async () => {
        const calls = stubServer();
        await Subscription.process(merchant.secret(), 7, 0, 20, { ...options, mode: "simulate" });
        assert.equal(calls.simulated.length, 1);
        assert.equal(calls.sent.length, 0);
      });
    });

    it("keeps the txid when a successful transaction's result can't be read", async () => {
      for (const [answer, code] of [
        [rawSuccess(null), "unexpected_response"],
        [rawSuccess(StellarSdk.nativeToScVal("not a ProcessResult")), "unexpected_response"],
        [rawSuccess(undefined, "x"), "unexpected_response"],
        [{ status: "SUCCESS", ledger: 101, resultMetaXdr: "!!!" }, "unexpected_response"],
      ] as const) {
        const calls = stubServer({ transaction: () => answer });
        const err = await rejectsWith(Subscription.process(merchant.secret(), 7, 0, 20, options), code);
        assert.equal(err.txid, calls.sent[0].hash().toString("hex"));
        mock.restoreAll();
      }
    });
  });
});
