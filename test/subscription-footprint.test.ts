import { afterEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import * as StellarSdk from "@stellar/stellar-sdk";
import { SmartContract } from "../src/subscription.js";
import { PiSubscriptionError } from "../src/PiSubscriptionError.js";
import {
  FetchedEntry,
  INSTRUCTIONS_PER_FAILED_CHARGE,
  keysToPromote,
  NETWORK_COST_KEYS,
  NetworkCosts,
  planWidening,
  readNetworkCosts,
} from "../src/footprintGuard.js";

const { Subscription } = SmartContract;
const { rpc, xdr } = StellarSdk;

const merchant = StellarSdk.Keypair.random();
const subscriber = StellarSdk.Keypair.random();
const CONTRACT = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 1));
const TOKEN = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 3));
const options = { rpcUrl: "https://rpc.example", networkPassphrase: "Pi Testnet", contractAddress: CONTRACT };

// Ledger keys of every kind a process() footprint holds.
const accountKey = (kp: StellarSdk.Keypair) =>
  xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: kp.xdrAccountId() }));
const dataKey = (name: string, id: number, contract = CONTRACT, durability = xdr.ContractDataDurability.persistent()) =>
  xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new StellarSdk.Address(contract).toScAddress(),
      key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(name), xdr.ScVal.scvU64(xdr.Uint64.fromString(String(id)))]),
      durability,
    })
  );
const instanceKey = (contract = CONTRACT) =>
  xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new StellarSdk.Address(contract).toScAddress(),
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent(),
    })
  );
const codeKey = () => xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: Buffer.alloc(32, 2) }));
const usd = new StellarSdk.Asset("USD", StellarSdk.Keypair.random().publicKey());
const trustlineKey = (kp: StellarSdk.Keypair) =>
  xdr.LedgerKey.trustline(
    new xdr.LedgerKeyTrustLine({ accountId: kp.xdrAccountId(), asset: usd.toTrustLineXDRObject() })
  );

const accountData = (kp: StellarSdk.Keypair, sequence = "41") =>
  xdr.LedgerEntryData.account(
    new xdr.AccountEntry({
      accountId: kp.xdrAccountId(),
      balance: xdr.Int64.fromString("10000000"),
      seqNum: xdr.Int64.fromString(sequence),
      numSubEntries: 0,
      inflationDest: null,
      flags: 0,
      homeDomain: "",
      thresholds: Buffer.from([1, 0, 0, 0]),
      signers: [],
      ext: new xdr.AccountEntryExt(0),
    })
  );

// The entry the ledger holds for a key (any value of the right type).
const entryFor = (key: StellarSdk.xdr.LedgerKey): StellarSdk.xdr.LedgerEntryData => {
  switch (key.switch().name) {
    case "account":
      return accountData(
        StellarSdk.Keypair.fromPublicKey(StellarSdk.StrKey.encodeEd25519PublicKey(key.account().accountId().ed25519()))
      );
    case "trustline":
      return xdr.LedgerEntryData.trustline(
        new xdr.TrustLineEntry({
          accountId: key.trustLine().accountId(),
          asset: key.trustLine().asset(),
          balance: xdr.Int64.fromString("5"),
          limit: xdr.Int64.fromString("100"),
          flags: 1,
          ext: new xdr.TrustLineEntryExt(0),
        })
      );
    case "contractData": {
      const k = key.contractData();
      return xdr.LedgerEntryData.contractData(
        new xdr.ContractDataEntry({
          ext: new xdr.ExtensionPoint(0),
          contract: k.contract(),
          key: k.key(),
          durability: k.durability(),
          val: xdr.ScVal.scvI128(
            new xdr.Int128Parts({ hi: xdr.Int64.fromString("0"), lo: xdr.Uint64.fromString("7") })
          ),
        })
      );
    }
    default:
      throw new Error(`no test entry for ${key.switch().name}`);
  }
};

// The network's per-transaction limits and fee rates, as Pi Testnet has them.
const COSTS = {
  txMaxInstructions: 400_000_000,
  txMaxWriteEntries: 200,
  txMaxWriteBytes: 132_096,
  feeRatePerInstructionsIncrement: 7,
  feeWriteEntry: 2500,
  feeWrite1Kb: 875,
};
type Costs = typeof COSTS;

const costEntries = (costs: Costs = COSTS) => [
  xdr.LedgerEntryData.configSetting(
    xdr.ConfigSettingEntry.configSettingContractComputeV0(
      new xdr.ConfigSettingContractComputeV0({
        ledgerMaxInstructions: xdr.Int64.fromString("580000000"),
        txMaxInstructions: xdr.Int64.fromString(String(costs.txMaxInstructions)),
        feeRatePerInstructionsIncrement: xdr.Int64.fromString(String(costs.feeRatePerInstructionsIncrement)),
        txMemoryLimit: 41943040,
      })
    )
  ),
  xdr.LedgerEntryData.configSetting(
    xdr.ConfigSettingEntry.configSettingContractLedgerCostV0(
      new xdr.ConfigSettingContractLedgerCostV0({
        ledgerMaxDiskReadEntries: 1000,
        ledgerMaxDiskReadBytes: 400000,
        ledgerMaxWriteLedgerEntries: 1000,
        ledgerMaxWriteBytes: 286720,
        txMaxDiskReadEntries: 200,
        txMaxDiskReadBytes: 200000,
        txMaxWriteLedgerEntries: costs.txMaxWriteEntries,
        txMaxWriteBytes: costs.txMaxWriteBytes,
        feeDiskReadLedgerEntry: xdr.Int64.fromString("1563"),
        feeWriteLedgerEntry: xdr.Int64.fromString(String(costs.feeWriteEntry)),
        feeDiskRead1Kb: xdr.Int64.fromString("447"),
        sorobanStateTargetSizeBytes: xdr.Int64.fromString("3000000000"),
        rentFee1KbSorobanStateSizeLow: xdr.Int64.fromString("-17000"),
        rentFee1KbSorobanStateSizeHigh: xdr.Int64.fromString("10000"),
        sorobanStateRentFeeGrowthFactor: 5000,
      })
    )
  ),
  xdr.LedgerEntryData.configSetting(
    xdr.ConfigSettingEntry.configSettingContractLedgerCostExtV0(
      new xdr.ConfigSettingContractLedgerCostExtV0({
        txMaxFootprintEntries: 400,
        feeWrite1Kb: xdr.Int64.fromString(String(costs.feeWrite1Kb)),
      })
    )
  ),
];

// A whole LedgerEntry's size: the data plus lastModifiedLedgerSeq and an empty ext.
const sizeOf = (data: StellarSdk.xdr.LedgerEntryData) => data.toXDR().length + 8;

const processResultScVal = (result: { charged: number; failed: number; skipped: number; total: number }) =>
  StellarSdk.nativeToScVal(result, {
    type: {
      charged: ["symbol", "u32"],
      failed: ["symbol", "u32"],
      skipped: ["symbol", "u32"],
      total: ["symbol", "u32"],
    },
  });

// What process() simulates for a batch where one subscriber's charge failed: that subscriber's account and reserved
// amount are only read, next to the service entries, the contract instance and code.
const roKeys = () => [
  accountKey(subscriber),
  dataKey("SubReservedAmount", 290),
  dataKey("Service", 557),
  instanceKey(),
  instanceKey(TOKEN),
  codeKey(),
];
const rwKeys = () => [
  accountKey(merchant),
  dataKey("Sub", 290),
  dataKey("Allowance", 1, TOKEN, xdr.ContractDataDurability.temporary()),
];
const SIM_INSTRUCTIONS = 2_000_000;
const SIM_DISK_READ = 432;
const SIM_WRITE_BYTES = 1000;

const transactionData = (ro = roKeys(), rw = rwKeys()) =>
  new StellarSdk.SorobanDataBuilder()
    .setFootprint(ro, rw)
    .setResources(SIM_INSTRUCTIONS, SIM_DISK_READ, SIM_WRITE_BYTES)
    .build();

const rawSimulation = (failed: number, ro = roKeys(), rw = rwKeys(), minResourceFee = "40000") => ({
  latestLedger: 100,
  minResourceFee,
  transactionData: transactionData(ro, rw).toXDR("base64"),
  results: [
    { auth: [], xdr: processResultScVal({ charged: 1, failed, skipped: 0, total: 1 + failed }).toXDR("base64") },
  ],
});

const resultMetaXdr = (
  returnValue: StellarSdk.xdr.ScVal | null,
  diagnosticEvents: StellarSdk.xdr.DiagnosticEvent[] = []
) =>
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
        returnValue: returnValue ?? xdr.ScVal.scvVoid(),
        diagnosticEvents,
      }),
    })
  ).toXDR("base64");

const RESULT = { charged: 2, failed: 0, skipped: 0, total: 2 };
const rawSuccess = () => ({ status: "SUCCESS", ledger: 101, resultMetaXdr: resultMetaXdr(processResultScVal(RESULT)) });

const transactionResultXdr = (result: StellarSdk.xdr.TransactionResultResult) =>
  new xdr.TransactionResult({
    feeCharged: xdr.Int64.fromString("100"),
    result,
    ext: new xdr.TransactionResultExt(0),
  }).toXDR("base64");

type LedgerReply = (keys: StellarSdk.xdr.LedgerKey[]) => unknown;

// The ledger: the merchant account, every entry of a non-config key unless listed in missing, and the cost settings.
const ledger =
  ({
    missing = [] as StellarSdk.xdr.LedgerKey[],
    costs = costEntries() as StellarSdk.xdr.LedgerEntryData[],
  } = {}): LedgerReply =>
  (keys) => {
    const missingIds = new Set(missing.map((key) => key.toXDR("base64")));
    const settings = new Map(
      NETWORK_COST_KEYS.map((key, i) => [key.toXDR("base64"), i] as const).filter(([, i]) => costs[i] !== undefined)
    );
    const entries = keys.flatMap((key) => {
      const id = key.toXDR("base64");
      if (missingIds.has(id)) return [];
      if (key.switch().name === "configSetting") {
        const i = settings.get(id);
        return i === undefined ? [] : [{ key: id, xdr: costs[i].toXDR("base64") }];
      }
      if (key.switch().name === "account" && key.account().accountId().ed25519().equals(merchant.rawPublicKey())) {
        return [{ key: id, xdr: accountData(merchant).toXDR("base64") }];
      }
      return [{ key: id, xdr: entryFor(key).toXDR("base64"), lastModifiedLedgerSeq: 90 }];
    });
    return { latestLedger: 100, entries };
  };

const stubServer = ({
  simulate,
  transaction = () => rawSuccess(),
  entries = ledger(),
}: {
  simulate: (n: number) => unknown;
  transaction?: (n: number) => unknown;
  entries?: LedgerReply;
}) => {
  const calls = {
    ledgerRequests: [] as StellarSdk.xdr.LedgerKey[][],
    simulated: 0,
    sent: [] as StellarSdk.Transaction[],
    polls: 0,
  };
  const proto = rpc.Server.prototype;
  mock.method(proto, "_getLedgerEntries", async (...keys: StellarSdk.xdr.LedgerKey[]) => {
    calls.ledgerRequests.push(keys);
    return entries(keys);
  });
  mock.method(proto, "_simulateTransaction", async () => simulate(++calls.simulated));
  mock.method(proto, "_sendTransaction", async (tx: StellarSdk.Transaction) => {
    calls.sent.push(tx);
    return { status: "PENDING", hash: tx.hash().toString("hex"), latestLedger: 100 };
  });
  mock.method(proto, "_getTransaction", async (hash: string) => {
    const reply = transaction(++calls.polls) as Record<string, unknown>;
    return { txHash: hash, ...reply };
  });
  return calls;
};

// The simulated transaction data with this resource fee: what is sent when the guard doesn't widen.
const asSimulated = (resourceFee: number) => {
  const data = transactionData();
  data.resourceFee(xdr.Int64.fromString(String(resourceFee)));
  return data.toXDR("base64");
};

// The Soroban data a sent transaction carries.
const sorobanData = (tx: StellarSdk.Transaction) => tx.toEnvelope().v1().tx().ext().sorobanData();
const ids = (keys: StellarSdk.xdr.LedgerKey[]) => keys.map((key) => key.toXDR("base64"));
const sizes = (keys: StellarSdk.xdr.LedgerKey[]) => keys.reduce((sum, key) => sum + sizeOf(entryFor(key)), 0);
const ceilDiv = (a: number, b: number) => Math.ceil(a / b);
// The write bytes the guard adds: the current size of every entry the transaction can write.
const reserved = (promoted: StellarSdk.xdr.LedgerKey[]) => sizes([...rwKeys(), ...promoted]);
// The non-refundable fee the guard adds for these promoted keys and failed charges.
const addedFee = (promoted: StellarSdk.xdr.LedgerKey[], failed: number, costs: Costs = COSTS) =>
  costs.feeWriteEntry * promoted.length +
  ceilDiv(reserved(promoted) * costs.feeWrite1Kb, 1024) +
  ceilDiv(INSTRUCTIONS_PER_FAILED_CHARGE * failed * costs.feeRatePerInstructionsIncrement, 10000);
// What the guard promotes from roKeys(): everything but the two instances and the code.
const promotedKeys = () => roKeys().slice(0, 3);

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

const fetched = (
  keys: StellarSdk.xdr.LedgerKey[],
  data: (key: StellarSdk.xdr.LedgerKey) => StellarSdk.xdr.LedgerEntryData
) =>
  new Map<string, FetchedEntry>(keys.map((key) => [key.toXDR("base64"), { data: data(key), size: sizeOf(data(key)) }]));
const networkCosts = (costs: Costs = COSTS): NetworkCosts => ({
  txMaxInstructions: BigInt(costs.txMaxInstructions),
  txMaxWriteEntries: BigInt(costs.txMaxWriteEntries),
  txMaxWriteBytes: BigInt(costs.txMaxWriteBytes),
  feeRatePerInstructionsIncrement: BigInt(costs.feeRatePerInstructionsIncrement),
  feeWriteEntry: BigInt(costs.feeWriteEntry),
  feeWrite1Kb: BigInt(costs.feeWrite1Kb),
});

describe("footprint guard", () => {
  describe("which keys it promotes", () => {
    it("promotes accounts, trustlines and contract data, and keeps instances, code and other keys read-only", () => {
      const temporary = dataKey("Allowance", 2, TOKEN, xdr.ContractDataDurability.temporary());
      const setting = NETWORK_COST_KEYS[0];
      const ro = [
        accountKey(subscriber),
        instanceKey(),
        trustlineKey(subscriber),
        codeKey(),
        dataKey("Anything", 1),
        temporary,
        instanceKey(TOKEN),
        setting,
      ];
      const data = new StellarSdk.SorobanDataBuilder().setFootprint(ro, []);
      assert.deepEqual(
        ids(keysToPromote(data)),
        ids([accountKey(subscriber), trustlineKey(subscriber), dataKey("Anything", 1), temporary])
      );
    });

    it("finds nothing to promote in an all-read-write or empty footprint", () => {
      assert.deepEqual(keysToPromote(new StellarSdk.SorobanDataBuilder()), []);
      assert.deepEqual(
        keysToPromote(new StellarSdk.SorobanDataBuilder().setFootprint([codeKey(), instanceKey()], rwKeys())),
        []
      );
    });
  });

  describe("network costs", () => {
    it("reads the limits and fee rates from the ConfigSetting entries", () => {
      const entries = fetched(
        NETWORK_COST_KEYS,
        (key) => costEntries()[NETWORK_COST_KEYS.findIndex((k) => k.toXDR("base64") === key.toXDR("base64"))]
      );
      assert.deepEqual(readNetworkCosts(entries), networkCosts());
    });

    it("is null when a setting is missing (e.g. a network without the fixed write fee)", () => {
      const entries = fetched(
        NETWORK_COST_KEYS.slice(0, 2),
        (key) => costEntries()[NETWORK_COST_KEYS.findIndex((k) => k.toXDR("base64") === key.toXDR("base64"))]
      );
      assert.equal(readNetworkCosts(entries), null);
    });

    it("throws when an entry isn't the setting its key names", () => {
      const swapped = [costEntries()[1], costEntries()[0], costEntries()[2]];
      const entries = fetched(
        NETWORK_COST_KEYS,
        (key) => swapped[NETWORK_COST_KEYS.findIndex((k) => k.toXDR("base64") === key.toXDR("base64"))]
      );
      assert.throws(() => readNetworkCosts(entries), /Expected configSettingContractComputeV0/);
    });
  });

  describe("planning", () => {
    // rw: the read-write keys whose entries exist (the others are created by the call).
    const plan = (failed: number, costs: Costs = COSTS, missing: StellarSdk.xdr.LedgerKey[] = [], rw = rwKeys()) => {
      const data = new StellarSdk.SorobanDataBuilder(transactionData());
      const candidates = keysToPromote(data);
      const missingIds = new Set(ids(missing));
      const present = candidates.filter((key) => !missingIds.has(key.toXDR("base64")));
      return {
        data,
        widening: planWidening(data, candidates, fetched([...present, ...rw], entryFor), networkCosts(costs), failed),
      };
    };

    it("adds each promoted entry's size in write bytes, instructions per failed charge, and their fee", () => {
      const { data, widening } = plan(2);
      assert.ok(widening);
      const promoted = promotedKeys();
      assert.equal(widening.promoted, 3);
      assert.equal(widening.addedWriteBytes, reserved(promoted));
      assert.equal(widening.addedInstructions, 2 * INSTRUCTIONS_PER_FAILED_CHARGE);
      assert.equal(widening.addedFee, BigInt(addedFee(promoted, 2)));

      // Nothing changes until it is applied.
      assert.equal(data.getReadWrite().length, 3);
      widening.apply();
      const built = data.build().resources();
      assert.deepEqual(ids(built.footprint().readOnly()), ids([instanceKey(), instanceKey(TOKEN), codeKey()]));
      assert.deepEqual(ids(built.footprint().readWrite()), ids([...rwKeys(), ...promoted]));
      assert.equal(built.instructions(), SIM_INSTRUCTIONS + 2 * INSTRUCTIONS_PER_FAILED_CHARGE);
      assert.equal(built.writeBytes(), SIM_WRITE_BYTES + reserved(promoted));
      assert.equal(built.diskReadBytes(), SIM_DISK_READ, "the same entries are read");
    });

    it("reserves instructions for one charge when called with no failed charges (a retry after a footprint error)", () => {
      assert.equal(plan(0).widening?.addedInstructions, INSTRUCTIONS_PER_FAILED_CHARGE);
    });

    it("reserves the current size of read-write entries too, which a charge that goes through can rewrite", () => {
      // The simulated write bytes only count what the failure path wrote; a subscriber's allowance, for one, was
      // read-write but unchanged. A read-write key without an entry is created by the call and already counted.
      const [created, ...existing] = rwKeys();
      const { widening } = plan(1, COSTS, [], existing);
      assert.equal(widening?.addedWriteBytes, sizes([...existing, ...promotedKeys()]));
      assert.equal(sizes([created]) > 0, true);
    });

    it("leaves a key read-only when the RPC server doesn't have its entry", () => {
      const missing = dataKey("SubReservedAmount", 290);
      const { data, widening } = plan(1, COSTS, [missing]);
      assert.ok(widening);
      widening.apply();
      assert.ok(ids(data.getReadOnly()).includes(missing.toXDR("base64")));
      assert.equal(widening.promoted, 2);
      assert.equal(plan(1, COSTS, promotedKeys()).widening, null, "nothing left to promote");
    });

    it("doesn't widen when the result would exceed a per-transaction limit, and does when it just fits", () => {
      const promoted = promotedKeys();
      const fits = {
        txMaxInstructions: SIM_INSTRUCTIONS + INSTRUCTIONS_PER_FAILED_CHARGE,
        txMaxWriteBytes: SIM_WRITE_BYTES + reserved(promoted),
        txMaxWriteEntries: rwKeys().length + promoted.length,
      };
      assert.ok(plan(1, { ...COSTS, ...fits }).widening);
      for (const [limit, value] of Object.entries(fits)) {
        assert.equal(plan(1, { ...COSTS, ...fits, [limit]: value - 1 }).widening, null, limit);
      }
    });
  });

  describe("in Subscription.process", () => {
    it("widens a batch with a failed charge before signing, and adds the added resources' fee before the margin", async () => {
      const calls = stubServer({ simulate: () => rawSimulation(1) });
      await Subscription.process(merchant.secret(), 7, 0, 20, options);

      const [sent] = calls.sent;
      assert.equal(sent.signatures.length, 1);
      assert.ok(merchant.verify(sent.hash(), sent.signatures[0].signature()));
      const data = sorobanData(sent);
      const promoted = promotedKeys();
      assert.deepEqual(ids(data.resources().footprint().readWrite()), ids([...rwKeys(), ...promoted]));
      assert.deepEqual(
        ids(data.resources().footprint().readOnly()),
        ids([instanceKey(), instanceKey(TOKEN), codeKey()])
      );
      assert.equal(data.resources().instructions(), SIM_INSTRUCTIONS + INSTRUCTIONS_PER_FAILED_CHARGE);
      assert.equal(data.resources().writeBytes(), SIM_WRITE_BYTES + reserved(promoted));
      const resourceFee = Math.floor(((40000 + addedFee(promoted, 1)) * 150) / 100);
      assert.equal(data.resourceFee().toString(), String(resourceFee));
      assert.equal(sent.fee, String(100000 + resourceFee));

      // One request for the account, one for the entries the transaction can write and the network settings.
      assert.equal(calls.ledgerRequests.length, 2);
      assert.deepEqual(ids(calls.ledgerRequests[1]), ids([...promoted, ...rwKeys(), ...NETWORK_COST_KEYS]));
    });

    it("sends a batch without failed charges as simulated, with no extra request", async () => {
      const calls = stubServer({ simulate: () => rawSimulation(0) });
      await Subscription.process(merchant.secret(), 7, 0, 20, options);
      const data = sorobanData(calls.sent[0]);
      assert.equal(data.toXDR("base64"), asSimulated(60000));
      assert.equal(calls.ledgerRequests.length, 1, "only the account");
    });

    it("never widens or reads more in simulate mode", async () => {
      const calls = stubServer({ simulate: () => rawSimulation(1) });
      const result = await Subscription.process(merchant.secret(), 7, 0, 20, { ...options, mode: "simulate" });
      assert.equal(result.failed, 1);
      assert.equal(calls.ledgerRequests.length, 1);
    });

    it("sends as simulated when the widened transaction would exceed a network limit", async () => {
      const calls = stubServer({
        simulate: () => rawSimulation(1),
        entries: ledger({ costs: costEntries({ ...COSTS, txMaxWriteEntries: rwKeys().length + 2 }) }),
      });
      await Subscription.process(merchant.secret(), 7, 0, 20, options);
      assert.equal(sorobanData(calls.sent[0]).toXDR("base64"), asSimulated(60000));
    });

    it("sends as simulated when the network lacks a cost setting", async () => {
      const calls = stubServer({
        simulate: () => rawSimulation(1),
        entries: ledger({ costs: costEntries().slice(0, 2) }),
      });
      await Subscription.process(merchant.secret(), 7, 0, 20, options);
      assert.equal(sorobanData(calls.sent[0]).resources().writeBytes(), SIM_WRITE_BYTES);
    });

    it("sends as simulated rather than failing with fee_too_high when only the widened fee is too large", async () => {
      // 1.5x the simulated fee fits in a u32 with the inclusion fee; adding the widening's fee doesn't.
      const minResourceFee = Math.floor(((2 ** 32 - 1 - 100000) * 100) / 150) - 10;
      const calls = stubServer({ simulate: () => rawSimulation(1, roKeys(), rwKeys(), String(minResourceFee)) });
      await Subscription.process(merchant.secret(), 7, 0, 20, options);
      assert.equal(sorobanData(calls.sent[0]).resources().writeBytes(), SIM_WRITE_BYTES);
    });

    it("reports a failed entries request as rpc_error and a reply with an unrequested entry as unexpected_response, before signing", async () => {
      for (const [reply, code] of [
        [() => Promise.reject(new Error("socket hang up")), "rpc_error"],
        [
          () => ({
            latestLedger: 100,
            entries: [{ key: dataKey("Other", 1).toXDR("base64"), xdr: entryFor(dataKey("Other", 1)).toXDR("base64") }],
          }),
          "unexpected_response",
        ],
        [
          () => ({
            latestLedger: 100,
            entries: [
              { key: accountKey(subscriber).toXDR("base64"), xdr: entryFor(dataKey("Other", 1)).toXDR("base64") },
            ],
          }),
          "unexpected_response",
        ],
        [
          () => ({ latestLedger: 100, entries: [{ key: accountKey(subscriber).toXDR("base64"), xdr: "not xdr" }] }),
          "unexpected_response",
        ],
        [() => ({ latestLedger: 100, entries: "none" }), "unexpected_response"],
        [() => ({ entries: [] }), "rpc_error"],
      ] as const) {
        const base = ledger();
        const calls = stubServer({
          simulate: () => rawSimulation(1),
          entries: (keys) => (keys.length === 1 ? base(keys) : (reply as () => unknown)()),
        });
        const err = await rejectsWith(Subscription.process(merchant.secret(), 7, 0, 20, options), code);
        assert.match(String(err.detail), /^getLedgerEntries: /);
        assert.equal(calls.sent.length, 0, code);
        mock.restoreAll();
      }
    });

    it("reports a ConfigSetting entry of the wrong kind as unexpected_response, before signing", async () => {
      const swapped = costEntries();
      const calls = stubServer({
        simulate: () => rawSimulation(1),
        entries: ledger({ costs: [swapped[1], swapped[0], swapped[2]] }),
      });
      const err = await rejectsWith(Subscription.process(merchant.secret(), 7, 0, 20, options), "unexpected_response");
      assert.match(String(err.detail), /^Network settings: /);
      assert.equal(calls.sent.length, 0);
    });
  });
});
