import { afterEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import * as StellarSdk from "@stellar/stellar-sdk";
import { SmartContract } from "../src/subscription.js";
import { PiSubscriptionError } from "../src/PiSubscriptionError.js";
import {
  FetchedEntry,
  hasFootprintError,
  INSTRUCTIONS_PER_ADDED_ENTRY,
  INSTRUCTIONS_PER_FAILED_CHARGE,
  keysToAdd,
  keysToPromote,
  MAX_GUARD_ADDED_FEE,
  NETWORK_COST_KEYS,
  NetworkCosts,
  planWidening,
  planWideningWithReason,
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
  txMaxDiskReadEntries: 200,
  txMaxDiskReadBytes: 200_000,
  txMaxFootprintEntries: 400,
  feeDiskReadEntry: 1563,
  feeDiskRead1Kb: 447,
  feeTxSize1Kb: 406,
  feeHistorical1Kb: 4059,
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
        txMaxDiskReadEntries: costs.txMaxDiskReadEntries,
        txMaxDiskReadBytes: costs.txMaxDiskReadBytes,
        txMaxWriteLedgerEntries: costs.txMaxWriteEntries,
        txMaxWriteBytes: costs.txMaxWriteBytes,
        feeDiskReadLedgerEntry: xdr.Int64.fromString(String(costs.feeDiskReadEntry)),
        feeWriteLedgerEntry: xdr.Int64.fromString(String(costs.feeWriteEntry)),
        feeDiskRead1Kb: xdr.Int64.fromString(String(costs.feeDiskRead1Kb)),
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
        txMaxFootprintEntries: costs.txMaxFootprintEntries,
        feeWrite1Kb: xdr.Int64.fromString(String(costs.feeWrite1Kb)),
      })
    )
  ),
  xdr.LedgerEntryData.configSetting(
    xdr.ConfigSettingEntry.configSettingContractBandwidthV0(
      new xdr.ConfigSettingContractBandwidthV0({
        ledgerMaxTxsSizeBytes: 133_120,
        txMaxSizeBytes: 132_096,
        feeTxSize1Kb: xdr.Int64.fromString(String(costs.feeTxSize1Kb)),
      })
    )
  ),
  xdr.LedgerEntryData.configSetting(
    xdr.ConfigSettingEntry.configSettingContractHistoricalDataV0(
      new xdr.ConfigSettingContractHistoricalDataV0({
        feeHistorical1Kb: xdr.Int64.fromString(String(costs.feeHistorical1Kb)),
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

// A diagnostic event as the host emits it for an error, with data [message, ...args].
const diagnosticError = (message: string) =>
  new xdr.DiagnosticEvent({
    inSuccessfulContractCall: false,
    event: new xdr.ContractEvent({
      ext: new xdr.ExtensionPoint(0),
      contractId: null,
      type: xdr.ContractEventType.diagnostic(),
      body: new xdr.ContractEventBody(
        0,
        new xdr.ContractEventV0({
          topics: [
            xdr.ScVal.scvSymbol("error"),
            xdr.ScVal.scvError(xdr.ScError.sceStorage(xdr.ScErrorCode.scecExceededLimit())),
          ],
          data: xdr.ScVal.scvVec([
            xdr.ScVal.scvString(message),
            new StellarSdk.Address(subscriber.publicKey()).toScVal(),
          ]),
        })
      ),
    }),
  });
// A contract call that ran out of its declared resources, as getTransaction reports it.
const resourceLimitExceeded = () => ({
  ...trapped(),
  resultXdr: transactionResultXdr(
    xdr.TransactionResultResult.txFailed([
      xdr.OperationResult.opInner(
        xdr.OperationResultTr.invokeHostFunction(xdr.InvokeHostFunctionResult.invokeHostFunctionResourceLimitExceeded())
      ),
    ])
  ),
});

const FOOTPRINT_MESSAGE = "trying to access account outside of the footprint";

// A trapped contract call, as getTransaction reports it, with these diagnostic events (top-level XDR list).
const trapped = (events: StellarSdk.xdr.DiagnosticEvent[] = []) => ({
  status: "FAILED",
  ledger: 100,
  resultXdr: transactionResultXdr(
    xdr.TransactionResultResult.txFailed([
      xdr.OperationResult.opInner(
        xdr.OperationResultTr.invokeHostFunction(xdr.InvokeHostFunctionResult.invokeHostFunctionTrapped())
      ),
    ])
  ),
  diagnosticEventsXdr: events.map((event) => event.toXDR("base64")),
});

type LedgerReply = (keys: StellarSdk.xdr.LedgerKey[]) => unknown;

// The most keys Pi's RPC server (like the reference Soroban RPC) accepts in one getLedgerEntries request.
const MAX_KEYS_PER_REQUEST = 200;

// The ledger: the merchant account, every entry of a non-config key unless listed in missing, and the cost settings.
const ledger =
  ({
    missing = [] as StellarSdk.xdr.LedgerKey[],
    costs = costEntries() as StellarSdk.xdr.LedgerEntryData[],
  } = {}): LedgerReply =>
  (keys) => {
    // As Pi's RPC server answers a request for too many keys.
    if (keys.length > MAX_KEYS_PER_REQUEST) {
      throw new Error(`key count (${keys.length}) exceeds maximum supported (${MAX_KEYS_PER_REQUEST})`);
    }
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
  txMaxDiskReadEntries: BigInt(costs.txMaxDiskReadEntries),
  txMaxDiskReadBytes: BigInt(costs.txMaxDiskReadBytes),
  txMaxFootprintEntries: BigInt(costs.txMaxFootprintEntries),
  feeDiskReadEntry: BigInt(costs.feeDiskReadEntry),
  feeDiskRead1Kb: BigInt(costs.feeDiskRead1Kb),
  feeTxSize1Kb: BigInt(costs.feeTxSize1Kb),
  feeHistorical1Kb: BigInt(costs.feeHistorical1Kb),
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
      const swapped = [costEntries()[1], costEntries()[0], ...costEntries().slice(2)];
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

    it("reserves instructions per failed charge, so a large batch falls back instead of failing on chain", () => {
      // 14 charges failed in simulation in a live Pi Testnet batch (16.9M instructions declared after widening, of
      // 400M allowed); 50 here, with the instruction limit just at, then just under, what that reserves.
      const failed = 50;
      const needed = SIM_INSTRUCTIONS + INSTRUCTIONS_PER_FAILED_CHARGE * failed;
      const at = plan(failed, { ...COSTS, txMaxInstructions: needed });
      assert.ok(at.widening, "fits exactly");
      assert.equal(plan(failed, { ...COSTS, txMaxInstructions: needed - 1 }).widening, null, "one instruction short");
      assert.ok(plan(failed - 1, { ...COSTS, txMaxInstructions: needed - 1 }).widening, "one failed charge fewer fits");
    });

    it("names the limit the widened transaction would exceed, and gives no reason when there is nothing to widen", () => {
      const promoted = promotedKeys();
      const planned = (costs: Partial<Costs>, present = promoted) => {
        const data = new StellarSdk.SorobanDataBuilder(transactionData());
        return planWideningWithReason(
          data,
          keysToPromote(data),
          fetched([...present, ...rwKeys()], entryFor),
          networkCosts({ ...COSTS, ...costs }),
          1
        );
      };
      for (const [limit, value, name] of [
        ["txMaxInstructions", SIM_INSTRUCTIONS + INSTRUCTIONS_PER_FAILED_CHARGE - 1, "txMaxInstructions"],
        ["txMaxWriteBytes", SIM_WRITE_BYTES + reserved(promoted) - 1, "txMaxWriteBytes"],
        ["txMaxWriteEntries", rwKeys().length + promoted.length - 1, "txMaxWriteLedgerEntries"],
      ] as const) {
        const result = planned({ [limit]: value });
        assert.equal(result.widening, null, limit);
        assert.equal(result.fallback, `fallback: widened transaction exceeds ${name}`, limit);
      }
      assert.deepEqual(planned({ feeWrite1Kb: -1 }), {
        widening: null,
        fallback: "fallback: the network settings report a negative fee rate",
      });
      assert.deepEqual(planned({}, []), { widening: null }, "no entry to promote: nothing to widen, no fallback");
      const fits = planned({});
      assert.ok(fits.widening);
      assert.equal(fits.fallback, undefined);
    });
  });

  describe("footprint errors in a failed transaction", () => {
    const meta4 = (events: StellarSdk.xdr.DiagnosticEvent[]) =>
      new xdr.TransactionMeta(
        4,
        new xdr.TransactionMetaV4({
          ext: new xdr.ExtensionPoint(0),
          txChangesBefore: [],
          operations: [],
          txChangesAfter: [],
          sorobanMeta: null,
          events: [],
          diagnosticEvents: events,
        })
      ).toXDR("base64");

    it("finds the error in the diagnostic events list, the grouped events, or the result metadata", () => {
      const event = diagnosticError(FOOTPRINT_MESSAGE);
      assert.equal(hasFootprintError({ diagnosticEventsXdr: [event.toXDR("base64")] }), true);
      assert.equal(hasFootprintError({ events: { diagnosticEventsXdr: [event.toXDR("base64")] } }), true);
      assert.equal(hasFootprintError({ resultMetaXdr: resultMetaXdr(null, [event]) }), true);
      assert.equal(hasFootprintError({ resultMetaXdr: meta4([event]) }), true);
    });

    it("ignores other errors and unreadable diagnostics without throwing", () => {
      const other = diagnosticError("resulting balance is not within the allowed range");
      assert.equal(hasFootprintError({ diagnosticEventsXdr: [other.toXDR("base64")] }), false);
      assert.equal(
        hasFootprintError({ diagnosticEventsXdr: ["not xdr", 7], events: "x", resultMetaXdr: "not xdr" }),
        false
      );
      assert.equal(hasFootprintError({}), false);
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

    it("includes the ledger entry extension of a sponsored account in the write byte budget", async () => {
      const sponsoredKey = accountKey(subscriber);
      const ext = new xdr.LedgerEntryExt(
        1,
        new xdr.LedgerEntryExtensionV1({
          sponsoringId: merchant.xdrAccountId(),
          ext: new xdr.LedgerEntryExtensionV1Ext(0),
        })
      );
      const base = ledger();
      const calls = stubServer({
        simulate: () => rawSimulation(1),
        entries: (keys) => {
          const reply = base(keys) as { latestLedger: number; entries: { key: string; extXdr?: string }[] };
          const sponsoredEntry = reply.entries.find((entry) => entry.key === sponsoredKey.toXDR("base64"));
          if (sponsoredEntry) sponsoredEntry.extXdr = ext.toXDR("base64");
          return reply;
        },
      });

      await Subscription.process(merchant.secret(), 7, 0, 20, options);

      const entry = new xdr.LedgerEntry({ lastModifiedLedgerSeq: 90, data: accountData(subscriber), ext });
      const otherWritableKeys = [...rwKeys(), ...promotedKeys().slice(1)];
      const writeBytes = sorobanData(calls.sent[0]).resources().writeBytes();
      assert.equal(writeBytes, SIM_WRITE_BYTES + sizes(otherWritableKeys) + entry.toXDR().length);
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

    it("sends as simulated, reading nothing extra, with footprintGuard: false", async () => {
      const calls = stubServer({ simulate: () => rawSimulation(1) });
      await Subscription.process(merchant.secret(), 7, 0, 20, { ...options, footprintGuard: false });
      assert.equal(calls.ledgerRequests.length, 1, "only the account");
      assert.equal(sorobanData(calls.sent[0]).toXDR("base64"), asSimulated(60000));
    });

    it("refuses a footprintGuard that isn't a boolean", async () => {
      const err = await rejectsWith(
        Subscription.process(merchant.secret(), 7, 0, 20, { ...options, footprintGuard: "no" as unknown as boolean }),
        "invalid_options"
      );
      assert.match(String(err.detail), /footprintGuard/);
    });

    for (const [name, costs] of [
      ["a negative write fee", { ...COSTS, feeWriteEntry: -1 }],
      ["a negative per-KB fee", { ...COSTS, feeWrite1Kb: -1 }],
    ] as const) {
      it(`sends as simulated, never throwing, when the network settings hold ${name}`, async () => {
        const calls = stubServer({ simulate: () => rawSimulation(1), entries: ledger({ costs: costEntries(costs as Costs) }) });
        const result = await Subscription.process(merchant.secret(), 7, 0, 20, options);
        assert.equal(calls.sent.length, 1);
        assert.equal(sorobanData(calls.sent[0]).toXDR("base64"), asSimulated(60000));
        assert.equal(result.footprintGuardError, "fallback: the network settings report a negative fee rate");
      });
    }

    it("sends as simulated when the widened transaction would exceed a network limit", async () => {
      const calls = stubServer({
        simulate: () => rawSimulation(1),
        entries: ledger({ costs: costEntries({ ...COSTS, txMaxWriteEntries: rwKeys().length + 2 }) }),
      });
      const result = await Subscription.process(merchant.secret(), 7, 0, 20, options);
      assert.equal(sorobanData(calls.sent[0]).toXDR("base64"), asSimulated(60000));
      assert.equal(result.footprintGuardError, "fallback: widened transaction exceeds txMaxWriteLedgerEntries");
    });

    describe("with a footprint larger than one getLedgerEntries request", () => {
      // 150 subscriber accounts that are only read, and 60 more subscriptions that are written: 213 keys to read,
      // more than the RPC server accepts in one request. Pi Testnet allows 400 footprint entries per transaction.
      const manyRo = () => [
        ...Array.from({ length: 150 }, (_, i) =>
          accountKey(StellarSdk.Keypair.fromRawEd25519Seed(Buffer.alloc(32, i + 10)))
        ),
        instanceKey(),
        codeKey(),
      ];
      const manyRw = () => [...rwKeys(), ...Array.from({ length: 60 }, (_, i) => dataKey("Sub", 1000 + i))];
      const simulateMany = () => rawSimulation(1, manyRo(), manyRw());

      it("splits the entries request and sends as simulated when the widened transaction would write too many entries", async () => {
        const calls = stubServer({ simulate: simulateMany });
        const result = await Subscription.process(merchant.secret(), 7, 0, 20, options);
        assert.equal(result.footprintGuardError, "fallback: widened transaction exceeds txMaxWriteLedgerEntries");
        assert.ok(calls.ledgerRequests.every((keys) => keys.length <= MAX_KEYS_PER_REQUEST));
        assert.equal(calls.ledgerRequests.length, 3, "the account, then the 213 keys in two requests");
        const data = sorobanData(calls.sent[0]);
        assert.equal(data.resources().footprint().readWrite().length, manyRw().length);
        assert.equal(data.resources().writeBytes(), SIM_WRITE_BYTES);
      });

      it("widens across split requests when the network allows that many written entries", async () => {
        const calls = stubServer({
          simulate: simulateMany,
          entries: ledger({ costs: costEntries({ ...COSTS, txMaxWriteEntries: 400 }) }),
        });
        await Subscription.process(merchant.secret(), 7, 0, 20, options);
        assert.ok(calls.ledgerRequests.every((keys) => keys.length <= MAX_KEYS_PER_REQUEST));
        const requested = calls.ledgerRequests.slice(1).flat();
        assert.equal(new Set(ids(requested)).size, requested.length, "no key requested twice");
        assert.equal(requested.length, 150 + manyRw().length + NETWORK_COST_KEYS.length);
        const promoted = manyRo().slice(0, 150);
        const footprint = sorobanData(calls.sent[0]).resources().footprint();
        assert.deepEqual(ids(footprint.readWrite()), ids([...manyRw(), ...promoted]));
        assert.deepEqual(ids(footprint.readOnly()), ids([instanceKey(), codeKey()]));
      });

      it("stops reading entries once the validity window has ended", async () => {
        const base = ledger();
        const realNow = Date.now;
        let guardRequests = 0;
        const calls = stubServer({
          simulate: simulateMany,
          entries: (keys) => {
            if (keys.length > 1 && ++guardRequests === 1) mock.method(Date, "now", () => realNow() + 101_000);
            return base(keys);
          },
        });
        const err = await rejectsWith(
          Subscription.process(merchant.secret(), 7, 0, 20, { ...options, timeoutSecs: 100 }),
          "rpc_error"
        );
        assert.match(String(err.detail), /validity window ended/);
        assert.equal(guardRequests, 1, "no second chunk was requested");
        assert.equal(calls.sent.length, 0);
      });

      it("doesn't send the retry when its validity window ends while the retry's guard reads entries", async () => {
        const base = ledger({ costs: costEntries({ ...COSTS, txMaxWriteEntries: 400 }) });
        const realNow = Date.now;
        let guardRequests = 0;
        const calls = stubServer({
          simulate: simulateMany,
          transaction: () => trapped([diagnosticError(FOOTPRINT_MESSAGE)]),
          entries: (keys) => {
            // The first attempt reads in two requests; the window ends during the retry's first one.
            if (keys.length > 1 && ++guardRequests === 3) mock.method(Date, "now", () => realNow() + 200_000);
            return base(keys);
          },
        });
        const err = await rejectsWith(Subscription.process(merchant.secret(), 7, 0, 20, options), "transaction_failed");
        assert.equal(guardRequests, 3, "the retry's second chunk was never requested");
        assert.equal(calls.simulated, 2, "the retry was prepared");
        assert.equal(calls.sent.length, 1, "but not sent");
        assert.equal(err.txid, calls.sent[0].hash().toString("hex"));
        assert.equal(err.detail, "txFailed: invokeHostFunctionTrapped");
        assert.equal(err.firstAttempt, undefined, "reported as the original failure, like other retries not sent");
      });

      it("sends as simulated when an entry is returned twice across the split requests", async () => {
        const base = ledger();
        const repeated = manyRo()[0];
        let entriesRequests = 0;
        const calls = stubServer({
          simulate: simulateMany,
          entries: (keys) => {
            if (keys.length === 1) return base(keys);
            const reply = base(keys) as { latestLedger: number; entries: unknown[] };
            // The second request's reply also holds an entry the first one returned.
            if (++entriesRequests === 2) reply.entries.push(...(base([repeated]) as typeof reply).entries);
            return reply;
          },
        });
        // The guard can't be trusted, so the first attempt goes out as simulated rather than failing the batch.
        await Subscription.process(merchant.secret(), 7, 0, 20, options);
        assert.equal(calls.sent.length, 1);
        assert.equal(sorobanData(calls.sent[0]).resources().footprint().readWrite().length, manyRw().length);
      });
    });

    it("sends as simulated when the network lacks a cost setting", async () => {
      const calls = stubServer({
        simulate: () => rawSimulation(1),
        entries: ledger({ costs: costEntries().slice(0, 2) }),
      });
      const result = await Subscription.process(merchant.secret(), 7, 0, 20, options);
      assert.equal(sorobanData(calls.sent[0]).resources().writeBytes(), SIM_WRITE_BYTES);
      assert.match(String(result.footprintGuardError), /^fallback: the network lacks the ConfigSetting entries/);
    });

    it("sends as simulated rather than failing with fee_too_high when only the widened fee is too large", async () => {
      // 1.5x the simulated fee fits in a u32 with the inclusion fee; adding the widening's fee doesn't.
      const minResourceFee = Math.floor(((2 ** 32 - 1 - 100000) * 100) / 150) - 10;
      const calls = stubServer({ simulate: () => rawSimulation(1, roKeys(), rwKeys(), String(minResourceFee)) });
      const result = await Subscription.process(merchant.secret(), 7, 0, 20, options);
      assert.equal(sorobanData(calls.sent[0]).resources().writeBytes(), SIM_WRITE_BYTES);
      assert.equal(
        result.footprintGuardError,
        "fallback: the widened transaction's fee would exceed what a transaction can carry (u32)"
      );
    });

    it("sends as simulated when the entries request fails or its reply is unusable", async () => {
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
        [() => ({ latestLedger: 0, entries: [] }), "unexpected_response"],
        [() => ({ latestLedger: 100.5, entries: [] }), "unexpected_response"],
        // An entry of the right type that isn't the one its key names.
        [
          () => ({
            latestLedger: 100,
            entries: [{ key: accountKey(subscriber).toXDR("base64"), xdr: entryFor(accountKey(merchant)).toXDR("base64") }],
          }),
          "unexpected_response",
        ],
        [
          () => ({
            latestLedger: 100,
            entries: [
              {
                key: dataKey("Service", 557).toXDR("base64"),
                xdr: entryFor(dataKey("Service", 558)).toXDR("base64"),
              },
            ],
          }),
          "unexpected_response",
        ],
        [
          () => ({
            latestLedger: 100,
            entries: [
              {
                key: dataKey("Service", 557).toXDR("base64"),
                xdr: entryFor(dataKey("Service", 557, TOKEN)).toXDR("base64"),
              },
            ],
          }),
          "unexpected_response",
        ],
      ] as const) {
        const base = ledger();
        const calls = stubServer({
          simulate: () => rawSimulation(1),
          entries: (keys) => (keys.length === 1 ? base(keys) : (reply as () => unknown)()),
        });
        const result = await Subscription.process(merchant.secret(), 7, 0, 20, options);
        assert.equal(calls.sent.length, 1, code);
        assert.equal(sorobanData(calls.sent[0]).toXDR("base64"), asSimulated(60000), code);
        // The result says the guard couldn't prepare the transaction.
        assert.ok(result.footprintGuardError?.startsWith(`${code}: `), `${code}: ${result.footprintGuardError}`);
        mock.restoreAll();
      }
    });

    it("has no footprintGuardError when the guard prepared the transaction or had nothing to do", async () => {
      for (const failed of [1, 0]) {
        stubServer({ simulate: () => rawSimulation(failed) });
        const result = await Subscription.process(merchant.secret(), 7, 0, 20, options);
        assert.equal("footprintGuardError" in result, false, `failed: ${failed}`);
        mock.restoreAll();
      }
    });

    it("names the guard's failure on an error too, when the unprepared first transaction fails", async () => {
      const base = ledger();
      const calls = stubServer({
        simulate: () => rawSimulation(1),
        transaction: () => trapped([diagnosticError(FOOTPRINT_MESSAGE)]),
        entries: (keys) => (keys.length === 1 ? base(keys) : Promise.reject(new Error("socket hang up"))),
      });
      const err = await rejectsWith(
        Subscription.process(merchant.secret(), 7, 0, 20, { ...options, retry: false }),
        "transaction_failed"
      );
      assert.equal(calls.sent.length, 1);
      assert.equal(err.footprintGuardError, "rpc_error: getLedgerEntries: socket hang up");
    });

    it("stops before signing when the network settings would add more than its bound to the fee", async () => {
      // 600,000 instructions at 1,000,000 stroops per 10,000: 60,000,000 stroops (6 Pi) for one failed charge.
      const calls = stubServer({
        simulate: () => rawSimulation(1),
        entries: ledger({ costs: costEntries({ ...COSTS, feeRatePerInstructionsIncrement: 1_000_000 }) }),
      });
      const sign = mock.method(StellarSdk.Transaction.prototype, "sign");
      const err = await rejectsWith(Subscription.process(merchant.secret(), 7, 0, 20, options), "fee_too_high");
      assert.match(String(err.detail), /footprint guard would add 60\d{6} stroops.*Nothing was sent/);
      assert.match(err.message, /^The fee exceeds a limit: .*maxFee, or the footprint guard's bound/);
      assert.equal(sign.mock.callCount(), 0);
      assert.equal(calls.sent.length, 0);
    });

    it("widens as usual when the added fee is within its bound", async () => {
      // 600,000 instructions at 150,000 per 10,000: 9,000,000 stroops, plus the write fees, under 10,000,000.
      const costs = { ...COSTS, feeRatePerInstructionsIncrement: 150_000 };
      assert.ok(addedFee(promotedKeys(), 1, costs) <= Number(MAX_GUARD_ADDED_FEE));
      const calls = stubServer({ simulate: () => rawSimulation(1), entries: ledger({ costs: costEntries(costs) }) });
      await Subscription.process(merchant.secret(), 7, 0, 20, options);
      assert.equal(calls.sent.length, 1);
      assert.equal(sorobanData(calls.sent[0]).resources().footprint().readWrite().length, rwKeys().length + 3);
    });

    it("sends as simulated when a ConfigSetting entry is of the wrong kind", async () => {
      const swapped = costEntries();
      const calls = stubServer({
        simulate: () => rawSimulation(1),
        entries: ledger({ costs: [swapped[1], swapped[0], ...swapped.slice(2)] }),
      });
      await Subscription.process(merchant.secret(), 7, 0, 20, options);
      assert.equal(calls.sent.length, 1);
      assert.equal(sorobanData(calls.sent[0]).toXDR("base64"), asSimulated(60000));
    });

    it("never puts the rpcUrl, or the credentials in it, in footprintGuardError", async () => {
      const rpcUrl = "https://rpcuser:hunter2pw@rpc.example/soroban";
      const base = ledger();
      const replies: [string, LedgerReply][] = [
        [
          "request failed",
          (keys) =>
            keys.length === 1
              ? base(keys)
              : Promise.reject(Object.assign(new Error("Request failed with status code 502"), { config: { url: rpcUrl } })),
        ],
        ["unusable reply", (keys) => (keys.length === 1 ? base(keys) : { latestLedger: 0, entries: [] })],
        ["fallback", ledger({ costs: costEntries().slice(0, 2) })],
      ];
      for (const [name, entries] of replies) {
        for (const failOnChain of [false, true]) {
          stubServer({
            simulate: () => rawSimulation(1),
            entries,
            transaction: () => (failOnChain ? trapped() : rawSuccess()),
          });
          const call = Subscription.process(merchant.secret(), 7, 0, 20, { ...options, rpcUrl, retry: false });
          const guardError = failOnChain
            ? (await rejectsWith(call, "transaction_failed")).footprintGuardError
            : (await call).footprintGuardError;
          assert.ok(guardError, `${name}: the guard's failure is reported`);
          for (const secret of [rpcUrl, "rpcuser", "hunter2pw", "rpc.example"]) {
            assert.equal(guardError.includes(secret), false, `${name}: ${guardError}`);
          }
          mock.restoreAll();
        }
      }
    });

    it("removes the rpcUrl's credentials from footprintGuardError when the RPC error text quotes the URL", async () => {
      const rpcUrl = "https://rpcuser:hunter2pw@rpc.example/soroban";
      const base = ledger();
      for (const failOnChain of [false, true]) {
        stubServer({
          simulate: () => rawSimulation(1),
          entries: (keys) =>
            keys.length === 1
              ? base(keys)
              : Promise.reject(new Error(`request to ${rpcUrl} failed`)),
          transaction: () => (failOnChain ? trapped() : rawSuccess()),
        });
        const call = Subscription.process(merchant.secret(), 7, 0, 20, { ...options, rpcUrl, retry: false });
        const guardError = failOnChain
          ? (await rejectsWith(call, "transaction_failed")).footprintGuardError
          : (await call).footprintGuardError;
        assert.match(String(guardError), /^rpc_error: .*request to https:\/\/rpc\.example\/soroban failed/);
        for (const secret of ["rpcuser", "hunter2pw"]) {
          assert.equal(String(guardError).includes(secret), false, String(guardError));
        }
        mock.restoreAll();
      }
    });

    describe("the retry", () => {
      // The first attempt's guard falls back (the transaction is sent as simulated) in these networks; the retry's
      // would fall back the same way.
      const fallbacks: [string, LedgerReply, (n: number) => unknown, RegExp][] = [
        [
          "a per-transaction limit",
          ledger({ costs: costEntries({ ...COSTS, txMaxWriteEntries: rwKeys().length + 2 }) }),
          () => rawSimulation(1),
          /^fallback: widened transaction exceeds txMaxWriteLedgerEntries$/,
        ],
        [
          "missing network settings",
          ledger({ costs: costEntries().slice(0, 2) }),
          () => rawSimulation(1),
          /^fallback: the network lacks the ConfigSetting entries/,
        ],
        [
          "a widened fee over u32",
          ledger(),
          () => rawSimulation(1, roKeys(), rwKeys(), String(Math.floor(((2 ** 32 - 1 - 100000) * 100) / 150) - 10)),
          /^fallback: the widened transaction's fee would exceed what a transaction can carry/,
        ],
      ];
      for (const [name, entries, simulate, reason] of fallbacks) {
        it(`isn't retried after a footprint error when the first attempt's guard fell back (${name})`, async () => {
          const calls = stubServer({
            simulate,
            entries,
            transaction: (n) => (n === 1 ? trapped([diagnosticError(FOOTPRINT_MESSAGE)]) : rawSuccess()),
          });
          const err = await rejectsWith(Subscription.process(merchant.secret(), 7, 0, 20, options), "transaction_failed");
          assert.equal(calls.sent.length, 1, "no second fee");
          assert.equal(calls.simulated, 1, "no retry was prepared");
          assert.equal(err.txid, calls.sent[0].hash().toString("hex"));
          assert.equal(err.detail, "txFailed: invokeHostFunctionTrapped");
          assert.equal(err.firstAttempt, undefined);
          assert.match(String(err.footprintGuardError), reason);
        });
      }

      it("is still retried after a fallback when the trap wasn't a footprint error", async () => {
        const [, entries, simulate] = fallbacks[0];
        const calls = stubServer({
          simulate,
          entries,
          transaction: (n) => (n === 1 ? trapped([diagnosticError("some other failure")]) : rawSuccess()),
        });
        const result = await Subscription.process(merchant.secret(), 7, 0, 20, options);
        assert.equal(calls.sent.length, 2);
        assert.equal(result.firstAttempt?.detail, "txFailed: invokeHostFunctionTrapped");
        // Both attempts fell back: the result names the retry's, firstAttempt the first one's.
        assert.match(String(result.footprintGuardError), /^fallback: /);
        assert.match(String(result.firstAttempt?.footprintGuardError), /^fallback: /);
      });

      // A trap whose reply has no diagnostic events at all can't be told from a footprint error.
      it("isn't retried after a trap with no diagnostic events when the guard is off", async () => {
        const calls = stubServer({
          simulate: () => rawSimulation(0),
          transaction: (n) => (n === 1 ? trapped() : rawSuccess()),
        });
        const err = await rejectsWith(
          Subscription.process(merchant.secret(), 7, 0, 20, { ...options, footprintGuard: false }),
          "transaction_failed"
        );
        assert.equal(calls.sent.length, 1, "no second fee");
        assert.equal(calls.simulated, 1, "no retry was prepared");
        assert.equal(err.detail, "txFailed: invokeHostFunctionTrapped");
        assert.equal(err.firstAttempt, undefined);
      });

      it("isn't retried after a trap with no diagnostic events when the first attempt's guard fell back", async () => {
        const [, entries, simulate, reason] = fallbacks[0];
        const calls = stubServer({ simulate, entries, transaction: (n) => (n === 1 ? trapped() : rawSuccess()) });
        const err = await rejectsWith(Subscription.process(merchant.secret(), 7, 0, 20, options), "transaction_failed");
        assert.equal(calls.sent.length, 1, "no second fee");
        assert.equal(calls.simulated, 1, "no retry was prepared");
        assert.equal(err.firstAttempt, undefined);
        assert.match(String(err.footprintGuardError), reason);
      });

      it("isn't retried after a trap with no diagnostic events when the first attempt's guard failed", async () => {
        const base = ledger();
        const calls = stubServer({
          simulate: () => rawSimulation(1),
          transaction: (n) => (n === 1 ? trapped() : rawSuccess()),
          entries: (keys) => (keys.length === 1 ? base(keys) : Promise.reject(new Error("socket hang up"))),
        });
        const err = await rejectsWith(Subscription.process(merchant.secret(), 7, 0, 20, options), "transaction_failed");
        assert.equal(calls.sent.length, 1, "no second fee");
        assert.equal(calls.simulated, 1, "no retry was prepared");
        assert.equal(err.firstAttempt, undefined);
        assert.equal(err.footprintGuardError, "rpc_error: getLedgerEntries: socket hang up");
      });

      it("is still retried after a trap with no diagnostic events when the first attempt needed no guard", async () => {
        const calls = stubServer({
          simulate: () => rawSimulation(0),
          transaction: (n) => (n === 1 ? trapped() : rawSuccess()),
        });
        const result = await Subscription.process(merchant.secret(), 7, 0, 20, options);
        assert.equal(calls.sent.length, 2);
        assert.equal(result.firstAttempt?.detail, "txFailed: invokeHostFunctionTrapped");
      });

      it("is still retried after a resource limit failure with no diagnostic events with the guard off, when the retry reserves more", async () => {
        // The retry's simulation reserves more instructions (a renewal fell due in between).
        const simulate = (n: number) => ({
          ...rawSimulation(0),
          transactionData: new StellarSdk.SorobanDataBuilder()
            .setFootprint(roKeys(), rwKeys())
            .setResources(SIM_INSTRUCTIONS * (n === 1 ? 1 : 2), SIM_DISK_READ, SIM_WRITE_BYTES)
            .build()
            .toXDR("base64"),
        });
        const calls = stubServer({ simulate, transaction: (n) => (n === 1 ? resourceLimitExceeded() : rawSuccess()) });
        const result = await Subscription.process(merchant.secret(), 7, 0, 20, { ...options, footprintGuard: false });
        assert.equal(calls.sent.length, 2);
        assert.equal(result.firstAttempt?.detail, "txFailed: invokeHostFunctionResourceLimitExceeded");
      });

      it("names the retry's own guard fallback in footprintGuardError when the retry is sent as simulated", async () => {
        const [, entries, , reason] = fallbacks[0];
        for (const retryLands of [true, false]) {
          const calls = stubServer({
            // The first simulation has no failed charge (no guard); the retry's has one, and its widening won't fit.
            simulate: (n) => rawSimulation(n === 1 ? 0 : 1),
            entries,
            transaction: (n) =>
              n === 1 ? trapped([diagnosticError("some other failure")]) : retryLands ? rawSuccess() : trapped([diagnosticError("again")]),
          });
          const call = Subscription.process(merchant.secret(), 7, 0, 20, options);
          const outcome = retryLands ? await call : await rejectsWith(call, "transaction_failed");
          assert.equal(calls.sent.length, 2);
          assert.equal(sorobanData(calls.sent[1]).resources().writeBytes(), SIM_WRITE_BYTES, "the retry wasn't widened");
          assert.match(String(outcome.footprintGuardError), reason, `retry lands: ${retryLands}`);
          assert.equal(outcome.firstAttempt?.footprintGuardError, undefined, "the first attempt needed no guard");
          mock.restoreAll();
        }
      });

      it("names the first attempt's guard error on firstAttempt, not on the result, when the retry was prepared", async () => {
        const base = ledger();
        let guardRequests = 0;
        const calls = stubServer({
          simulate: () => rawSimulation(1),
          transaction: (n) => (n === 1 ? trapped([diagnosticError(FOOTPRINT_MESSAGE)]) : rawSuccess()),
          entries: (keys) =>
            keys.length > 1 && ++guardRequests === 1 ? Promise.reject(new Error("socket hang up")) : base(keys),
        });
        const result = await Subscription.process(merchant.secret(), 7, 0, 20, options);
        assert.equal(calls.sent.length, 2);
        assert.equal(sorobanData(calls.sent[1]).resources().footprint().readWrite().length, rwKeys().length + 3, "retry widened");
        assert.equal("footprintGuardError" in result, false, "the retry was prepared");
        assert.equal(result.firstAttempt?.footprintGuardError, "rpc_error: getLedgerEntries: socket hang up");
      });

      it("doesn't send a retry after a footprint error that its own guard can't widen, even when the first attempt needed no guard", async () => {
        const calls = stubServer({
          simulate: () => rawSimulation(0),
          entries: ledger({ costs: costEntries({ ...COSTS, txMaxWriteEntries: rwKeys().length + 2 }) }),
          transaction: (n) => (n === 1 ? trapped([diagnosticError(FOOTPRINT_MESSAGE)]) : rawSuccess()),
        });
        const err = await rejectsWith(Subscription.process(merchant.secret(), 7, 0, 20, options), "transaction_failed");
        assert.equal(calls.simulated, 2, "the retry was prepared");
        assert.equal(calls.sent.length, 1, "but not sent: it would be sent as the first one was");
        assert.equal(err.detail, "txFailed: invokeHostFunctionTrapped");
        assert.equal(err.firstAttempt, undefined);
        assert.equal(err.footprintGuardError, undefined, "the first attempt didn't need the guard");
      });

      it("sends the retry as simulated after a footprint error when its guard has nothing to widen (no fallback)", async () => {
        // The new simulation already writes every key a charge writes, so the guard promotes nothing and adds no
        // account: that isn't a fallback, and the fresh simulation is what the retry is for.
        const calls = stubServer({
          simulate: (n) =>
            n === 1 ? rawSimulation(0) : rawSimulation(0, roKeys().slice(3), [...rwKeys(), ...promotedKeys()]),
          transaction: (n) => (n === 1 ? trapped([diagnosticError(FOOTPRINT_MESSAGE)]) : rawSuccess()),
        });
        const result = await Subscription.process(merchant.secret(), 7, 0, 20, options);
        assert.equal(calls.sent.length, 2, "the retry was sent");
        const retry = sorobanData(calls.sent[1]).resources();
        assert.deepEqual(ids(retry.footprint().readWrite()), ids([...rwKeys(), ...promotedKeys()]), "as simulated");
        assert.deepEqual(ids(retry.footprint().readOnly()), ids(roKeys().slice(3)), "as simulated");
        assert.equal(retry.writeBytes(), SIM_WRITE_BYTES, "not widened");
        assert.equal("footprintGuardError" in result, false, "no fallback to report");
        assert.equal(result.firstAttempt?.detail, "txFailed: invokeHostFunctionTrapped");
      });

      it("widens the retry when the first attempt touched an entry outside its footprint, even if the new simulation has no failed charge", async () => {
        const calls = stubServer({
          simulate: () => rawSimulation(0),
          transaction: (n) => (n === 1 ? trapped([diagnosticError(FOOTPRINT_MESSAGE)]) : rawSuccess()),
        });
        const result = await Subscription.process(merchant.secret(), 7, 0, 20, options);
        assert.equal(calls.sent.length, 2);
        assert.equal(
          sorobanData(calls.sent[0]).resources().writeBytes(),
          SIM_WRITE_BYTES,
          "first attempt as simulated"
        );
        const retry = sorobanData(calls.sent[1]).resources();
        assert.deepEqual(ids(retry.footprint().readWrite()), ids([...rwKeys(), ...promotedKeys()]));
        assert.equal(retry.instructions(), SIM_INSTRUCTIONS + INSTRUCTIONS_PER_FAILED_CHARGE);
        assert.deepEqual(result.firstAttempt, {
          txid: calls.sent[0].hash().toString("hex"),
          detail: "txFailed: invokeHostFunctionTrapped",
        });
      });

      it("finds the footprint error in the failed transaction's result metadata too", async () => {
        const calls = stubServer({
          simulate: () => rawSimulation(0),
          transaction: (n) =>
            n === 1
              ? { ...trapped(), resultMetaXdr: resultMetaXdr(null, [diagnosticError(FOOTPRINT_MESSAGE)]) }
              : rawSuccess(),
        });
        await Subscription.process(merchant.secret(), 7, 0, 20, options);
        assert.equal(sorobanData(calls.sent[1]).resources().footprint().readWrite().length, rwKeys().length + 3);
      });

      it("doesn't widen a retry after a trap without a footprint error when the new simulation has no failed charge", async () => {
        const calls = stubServer({
          simulate: () => rawSimulation(0),
          transaction: (n) => (n === 1 ? trapped([diagnosticError("some other failure")]) : rawSuccess()),
        });
        await Subscription.process(merchant.secret(), 7, 0, 20, options);
        assert.equal(calls.sent.length, 2);
        assert.equal(sorobanData(calls.sent[1]).resources().writeBytes(), SIM_WRITE_BYTES);
        assert.equal(calls.ledgerRequests.length, 2, "the account, twice");
      });

      it("widens both attempts when both simulations have a failed charge, reading the network settings once", async () => {
        const calls = stubServer({
          simulate: () => rawSimulation(1),
          transaction: (n) => (n === 1 ? trapped([diagnosticError(FOOTPRINT_MESSAGE)]) : rawSuccess()),
        });
        await Subscription.process(merchant.secret(), 7, 0, 20, options);
        for (const tx of calls.sent) assert.equal(sorobanData(tx).resources().footprint().readWrite().length, 6);
        const settingIds = new Set(ids(NETWORK_COST_KEYS));
        const settingRequests = calls.ledgerRequests.filter((keys) => ids(keys).some((id) => settingIds.has(id)));
        assert.equal(settingRequests.length, 1);
        assert.equal(calls.ledgerRequests.length, 4, "account, entries and settings, account, entries");
      });

      it("isn't retried with retry: false, even after a footprint error", async () => {
        const calls = stubServer({
          simulate: () => rawSimulation(1),
          transaction: () => trapped([diagnosticError(FOOTPRINT_MESSAGE)]),
        });
        const err = await rejectsWith(
          Subscription.process(merchant.secret(), 7, 0, 20, { ...options, retry: false }),
          "transaction_failed"
        );
        assert.equal(calls.sent.length, 1);
        assert.equal(err.detail, "txFailed: invokeHostFunctionTrapped");
        assert.equal(err.firstAttempt, undefined);
      });

      it("isn't retried after a footprint error with footprintGuard: false, which couldn't widen the retry", async () => {
        const calls = stubServer({
          simulate: () => rawSimulation(1),
          transaction: (n) => (n === 1 ? trapped([diagnosticError(FOOTPRINT_MESSAGE)]) : rawSuccess()),
        });
        const err = await rejectsWith(
          Subscription.process(merchant.secret(), 7, 0, 20, { ...options, footprintGuard: false }),
          "transaction_failed"
        );
        assert.equal(calls.sent.length, 1);
        assert.equal(calls.simulated, 1, "no retry was prepared");
        assert.equal(err.detail, "txFailed: invokeHostFunctionTrapped");
        assert.equal(err.firstAttempt, undefined);
      });

      it("is still retried with footprintGuard: false after a trap without a footprint error", async () => {
        const calls = stubServer({
          simulate: () => rawSimulation(0),
          transaction: (n) => (n === 1 ? trapped([diagnosticError("some other failure")]) : rawSuccess()),
        });
        const result = await Subscription.process(merchant.secret(), 7, 0, 20, { ...options, footprintGuard: false });
        assert.equal(calls.sent.length, 2);
        assert.equal(result.firstAttempt?.detail, "txFailed: invokeHostFunctionTrapped");
      });

      it("isn't retried when a widened first attempt runs out of resources: a retry would reserve by the same formula", async () => {
        const calls = stubServer({
          simulate: () => rawSimulation(1),
          transaction: (n) => (n === 1 ? resourceLimitExceeded() : rawSuccess()),
        });
        const err = await rejectsWith(Subscription.process(merchant.secret(), 7, 0, 20, options), "transaction_failed");
        assert.equal(calls.sent.length, 1);
        assert.equal(calls.simulated, 1, "no retry was prepared");
        assert.equal(sorobanData(calls.sent[0]).resources().footprint().readWrite().length, rwKeys().length + 3);
        assert.equal(err.detail, "txFailed: invokeHostFunctionResourceLimitExceeded");
        assert.equal(err.firstAttempt, undefined);
      });

      it("retries an unwidened first attempt that ran out of resources when the retry is widened (it reserves more)", async () => {
        const calls = stubServer({
          simulate: (n) => rawSimulation(n === 1 ? 0 : 1),
          transaction: (n) => (n === 1 ? resourceLimitExceeded() : rawSuccess()),
        });
        const result = await Subscription.process(merchant.secret(), 7, 0, 20, options);
        assert.equal(calls.sent.length, 2);
        assert.equal(sorobanData(calls.sent[1]).resources().instructions(), SIM_INSTRUCTIONS + INSTRUCTIONS_PER_FAILED_CHARGE);
        assert.equal(result.firstAttempt?.detail, "txFailed: invokeHostFunctionResourceLimitExceeded");
      });

      it("names the first attempt when the retry's entries request fails", async () => {
        const base = ledger();
        let guardRequests = 0;
        const calls = stubServer({
          simulate: () => rawSimulation(1),
          transaction: () => trapped([diagnosticError(FOOTPRINT_MESSAGE)]),
          entries: (keys) =>
            keys.length > 1 && ++guardRequests === 2 ? Promise.reject(new Error("down")) : base(keys),
        });
        const err = await rejectsWith(Subscription.process(merchant.secret(), 7, 0, 20, options), "rpc_error");
        assert.equal(calls.sent.length, 1);
        assert.equal(err.firstAttempt?.txid, calls.sent[0].hash().toString("hex"));
      });
    });
  });

  // The native Pi asset contract (SAC) moves the charge: transfer_from spends the subscriber's allowance, debits the
  // subscriber's account entry and credits the merchant's. A charge that failed in simulation may not have reached
  // either account, and when no charge in the batch succeeded, neither is in the footprint.
  describe("keys a charge that goes through writes but the simulation never touched", () => {
    const NATIVE_SAC = StellarSdk.Asset.native().contractId(options.networkPassphrase);
    const scAddress = (address: string) => new StellarSdk.Address(address).toScVal();
    // The SAC's allowance entry: Vec[Symbol("Allowance"), Map{from, spender}], temporary, under the SAC.
    const allowanceKey = (from: string, spender = CONTRACT, contract = NATIVE_SAC) =>
      xdr.LedgerKey.contractData(
        new xdr.LedgerKeyContractData({
          contract: new StellarSdk.Address(contract).toScAddress(),
          key: xdr.ScVal.scvVec([
            xdr.ScVal.scvSymbol("Allowance"),
            xdr.ScVal.scvMap([
              new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("from"), val: scAddress(from) }),
              new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("spender"), val: scAddress(spender) }),
            ]),
          ]),
          durability: xdr.ContractDataDurability.temporary(),
        })
      );
    // The subscription contract's chg_fail event: topics [Symbol("chg_fail")], data (subscriber, service_id, sub_id).
    const chargeFailed = (who: string, contract = CONTRACT, topic = "chg_fail") =>
      new xdr.DiagnosticEvent({
        inSuccessfulContractCall: true,
        event: new xdr.ContractEvent({
          ext: new xdr.ExtensionPoint(0),
          contractId: StellarSdk.StrKey.decodeContract(contract) as unknown as StellarSdk.xdr.Hash,
          type: xdr.ContractEventType.contract(),
          body: new xdr.ContractEventBody(
            0,
            new xdr.ContractEventV0({
              topics: [xdr.ScVal.scvSymbol(topic)],
              data: xdr.ScVal.scvVec([
                scAddress(who),
                xdr.ScVal.scvU64(xdr.Uint64.fromString("557")),
                xdr.ScVal.scvU64(xdr.Uint64.fromString("290")),
              ]),
            })
          ),
        }),
      });

    // A one-subscriber batch whose only charge failed at the balance step (Pi RPC's stricter minimum balance): the
    // SAC read the allowance and the subscriber's account, never the merchant's.
    const balanceStepRo = () => [
      accountKey(subscriber),
      dataKey("SubReservedAmount", 290),
      dataKey("Service", 557),
      instanceKey(),
      instanceKey(NATIVE_SAC),
      codeKey(),
    ];
    const balanceStepRw = () => [dataKey("Sub", 290), allowanceKey(subscriber.publicKey())];
    // The same batch failing at the allowance step: the SAC read the allowance only.
    const allowanceStepRo = () => [
      dataKey("SubReservedAmount", 290),
      dataKey("Service", 557),
      instanceKey(),
      instanceKey(NATIVE_SAC),
      codeKey(),
      allowanceKey(subscriber.publicKey()),
    ];
    const allowanceStepRw = () => [dataKey("Sub", 290)];

    const builder = (ro: StellarSdk.xdr.LedgerKey[], rw: StellarSdk.xdr.LedgerKey[]) =>
      new StellarSdk.SorobanDataBuilder(transactionData(ro, rw));
    const add = (ro: StellarSdk.xdr.LedgerKey[], rw: StellarSdk.xdr.LedgerKey[], events: StellarSdk.xdr.DiagnosticEvent[] = []) =>
      ids(
        keysToAdd(builder(ro, rw), {
          merchant: merchant.publicKey(),
          contractAddress: CONTRACT,
          networkPassphrase: options.networkPassphrase,
          events,
        })
      ).sort();
    const sorted = (keys: StellarSdk.xdr.LedgerKey[]) => ids(keys).sort();

    // A simulation of that batch: nothing charged, one charge failed.
    const allFailed = (ro: StellarSdk.xdr.LedgerKey[], rw: StellarSdk.xdr.LedgerKey[], events: StellarSdk.xdr.DiagnosticEvent[] = []) => ({
      ...rawSimulation(1, ro, rw),
      results: [
        { auth: [], xdr: processResultScVal({ charged: 0, failed: 1, skipped: 0, total: 1 }).toXDR("base64") },
      ],
      ...(events.length ? { events: events.map((event) => event.toXDR("base64")) } : {}),
    });

    describe("keysToAdd", () => {
      it("adds the merchant's account when the batch's only charge failed at the balance step", () => {
        assert.deepEqual(add(balanceStepRo(), balanceStepRw()), sorted([accountKey(merchant)]));
        assert.deepEqual(
          add(balanceStepRo(), balanceStepRw(), [chargeFailed(subscriber.publicKey())]),
          sorted([accountKey(merchant)]),
          "the subscriber's account is already in the footprint (it is promoted)"
        );
      });

      it("adds the subscriber's account after an allowance-step failure, named by the allowance entry or the chg_fail event", () => {
        const both = sorted([accountKey(merchant), accountKey(subscriber)]);
        assert.deepEqual(add(allowanceStepRo(), allowanceStepRw()), both, "allowance entry, no events");
        const withoutAllowance = allowanceStepRo().slice(0, -1);
        assert.deepEqual(
          add(withoutAllowance, allowanceStepRw(), [chargeFailed(subscriber.publicKey())]),
          both,
          "chg_fail event only"
        );
        assert.deepEqual(add(allowanceStepRo(), allowanceStepRw(), [chargeFailed(subscriber.publicKey())]), both);
      });

      it("adds every failed subscriber of the batch once", () => {
        const other = StellarSdk.Keypair.random();
        const third = StellarSdk.Keypair.random();
        const events = [chargeFailed(other.publicKey()), chargeFailed(other.publicKey()), chargeFailed(third.publicKey())];
        assert.deepEqual(
          add([...allowanceStepRo(), allowanceKey(other.publicKey())], allowanceStepRw(), events),
          sorted([accountKey(merchant), accountKey(subscriber), accountKey(other), accountKey(third)])
        );
      });

      it("adds nothing that is already in the footprint, read-only or read-write", () => {
        assert.deepEqual(add([...balanceStepRo()], [...balanceStepRw(), accountKey(merchant)]), []);
        assert.deepEqual(add([accountKey(merchant), ...allowanceStepRo()], [accountKey(subscriber), ...allowanceStepRw()]), []);
      });

      it("adds nothing when no charge reached the asset contract (no allowance read, no chg_fail event)", () => {
        assert.deepEqual(add(roKeys(), [dataKey("Sub", 290)]), []);
        assert.deepEqual(add([], []), []);
      });

      it("ignores other contracts' events and allowances, other events, unreadable events and contract-address subscribers", () => {
        const stranger = StellarSdk.Keypair.random().publicKey();
        const otherContract = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 5));
        const unreadable = new xdr.DiagnosticEvent({
          inSuccessfulContractCall: true,
          event: new xdr.ContractEvent({
            ext: new xdr.ExtensionPoint(0),
            contractId: StellarSdk.StrKey.decodeContract(CONTRACT) as unknown as StellarSdk.xdr.Hash,
            type: xdr.ContractEventType.contract(),
            body: new xdr.ContractEventBody(
              0,
              new xdr.ContractEventV0({ topics: [xdr.ScVal.scvSymbol("chg_fail")], data: xdr.ScVal.scvU32(1) })
            ),
          }),
        });
        assert.deepEqual(
          add(
            [allowanceKey(stranger, otherContract), allowanceKey(stranger, CONTRACT, otherContract)],
            [dataKey("Sub", 290)],
            [
              chargeFailed(stranger, otherContract),
              chargeFailed(stranger, CONTRACT, "sub_exh"),
              unreadable,
              diagnosticError(FOOTPRINT_MESSAGE),
            ]
          ),
          []
        );
        // A contract-address subscriber's balance isn't an account entry: only the merchant's account is added.
        assert.deepEqual(add([], [dataKey("Sub", 290)], [chargeFailed(otherContract)]), sorted([accountKey(merchant)]));
      });
    });

    describe("planning with added keys", () => {
      it("adds them read-write after the promoted keys and reserves their entries, reads, writes, instructions, size and fee", () => {
        const data = builder(balanceStepRo(), balanceStepRw());
        const candidates = keysToPromote(data);
        const additions = [accountKey(merchant)];
        const entries = fetched([...candidates, ...additions, ...balanceStepRw()], entryFor);
        const widening = planWidening(data, candidates, entries, networkCosts(), 1, additions);
        assert.ok(widening);
        const promoted = balanceStepRo().slice(0, 3);
        assert.equal(widening.promoted, 3);
        assert.equal(widening.added, 1);
        const addedSize = sizes(additions);
        const writeBytes = sizes([...balanceStepRw(), ...promoted, ...additions]);
        assert.equal(widening.addedWriteBytes, writeBytes);
        assert.equal(widening.addedDiskReadBytes, addedSize);
        assert.equal(widening.addedInstructions, INSTRUCTIONS_PER_FAILED_CHARGE + INSTRUCTIONS_PER_ADDED_ENTRY);
        const txBytes = additions[0].toXDR().length;
        assert.equal(
          widening.addedFee,
          BigInt(
            COSTS.feeWriteEntry * 4 +
              ceilDiv(writeBytes * COSTS.feeWrite1Kb, 1024) +
              ceilDiv((INSTRUCTIONS_PER_FAILED_CHARGE + INSTRUCTIONS_PER_ADDED_ENTRY) * COSTS.feeRatePerInstructionsIncrement, 10000) +
              COSTS.feeDiskReadEntry * 1 +
              ceilDiv(addedSize * COSTS.feeDiskRead1Kb, 1024) +
              ceilDiv(txBytes * COSTS.feeTxSize1Kb, 1024) +
              ceilDiv(txBytes * COSTS.feeHistorical1Kb, 1024)
          )
        );

        widening.apply();
        const built = data.build().resources();
        assert.deepEqual(ids(built.footprint().readWrite()), ids([...balanceStepRw(), ...promoted, ...additions]));
        assert.deepEqual(ids(built.footprint().readOnly()), ids(balanceStepRo().slice(3)));
        assert.equal(built.diskReadBytes(), SIM_DISK_READ + addedSize);
        assert.equal(built.writeBytes(), SIM_WRITE_BYTES + writeBytes);
        assert.equal(built.instructions(), SIM_INSTRUCTIONS + INSTRUCTIONS_PER_FAILED_CHARGE + INSTRUCTIONS_PER_ADDED_ENTRY);
      });

      it("widens with additions alone, and never adds a key twice or one already in the footprint", () => {
        // Nothing left to promote: everything the simulation read is read-write already.
        const rw = [...balanceStepRw(), accountKey(subscriber)];
        const data = builder([], rw);
        const additions = [accountKey(merchant), accountKey(merchant), accountKey(subscriber)];
        const widening = planWidening(data, [], fetched([...additions, ...rw], entryFor), networkCosts(), 1, additions);
        assert.ok(widening);
        assert.equal(widening.promoted, 0);
        assert.equal(widening.added, 1);
        widening.apply();
        assert.deepEqual(ids(data.getReadWrite()), ids([...rw, accountKey(merchant)]));
      });

      it("leaves out an added key whose entry the RPC server doesn't have", () => {
        const data = builder([], balanceStepRw());
        const missing = accountKey(StellarSdk.Keypair.random());
        assert.equal(planWidening(data, [], fetched(balanceStepRw(), entryFor), networkCosts(), 1, [missing]), null);
      });

      it("doesn't widen when the added keys would exceed a disk read or footprint limit, and does when they just fit", () => {
        const ro = balanceStepRo();
        const rw = balanceStepRw();
        const additions = [accountKey(merchant)];
        const fits = {
          txMaxDiskReadBytes: SIM_DISK_READ + sizes(additions),
          // The disk-read entries: the subscriber's account and the added merchant account.
          txMaxDiskReadEntries: 2,
          txMaxFootprintEntries: ro.length + rw.length + 1,
          txMaxWriteEntries: rw.length + 3 + 1,
        };
        const planWith = (costs: Costs) => {
          const data = builder(ro, rw);
          const candidates = keysToPromote(data);
          return planWidening(data, candidates, fetched([...candidates, ...additions, ...rw], entryFor), networkCosts(costs), 1, additions);
        };
        assert.ok(planWith({ ...COSTS, ...fits }));
        for (const [limit, value] of Object.entries(fits)) {
          assert.equal(planWith({ ...COSTS, ...fits, [limit]: value - 1 }), null, limit);
        }
      });

      for (const name of ["feeDiskReadEntry", "feeDiskRead1Kb", "feeTxSize1Kb", "feeHistorical1Kb"] as const) {
        it(`doesn't widen when the network reports a negative ${name}`, () => {
          const data = builder(balanceStepRo(), balanceStepRw());
          const candidates = keysToPromote(data);
          const entries = fetched([...candidates, accountKey(merchant), ...balanceStepRw()], entryFor);
          assert.equal(planWidening(data, candidates, entries, networkCosts({ ...COSTS, [name]: -1 }), 1, [accountKey(merchant)]), null);
        });
      }
    });

    describe("in Subscription.process", () => {
      it("adds the merchant's account read-write to a one-subscriber batch whose only charge failed", async () => {
        const calls = stubServer({ simulate: () => allFailed(balanceStepRo(), balanceStepRw()) });
        await Subscription.process(merchant.secret(), 7, 0, 20, options);
        const footprint = sorobanData(calls.sent[0]).resources().footprint();
        assert.deepEqual(
          ids(footprint.readWrite()),
          ids([...balanceStepRw(), ...balanceStepRo().slice(0, 3), accountKey(merchant)])
        );
        assert.ok(ids(calls.ledgerRequests[1]).includes(accountKey(merchant).toXDR("base64")), "its size was read");
      });

      it("adds the subscriber's and the merchant's accounts after an allowance-step failure named by a chg_fail event", async () => {
        const ro = allowanceStepRo().slice(0, -1);
        const calls = stubServer({
          simulate: () => allFailed(ro, allowanceStepRw(), [chargeFailed(subscriber.publicKey())]),
        });
        await Subscription.process(merchant.secret(), 7, 0, 20, options);
        const data = sorobanData(calls.sent[0]);
        const rw = ids(data.resources().footprint().readWrite());
        assert.ok(rw.includes(accountKey(subscriber).toXDR("base64")));
        assert.ok(rw.includes(accountKey(merchant).toXDR("base64")));
        assert.equal(data.resources().diskReadBytes(), SIM_DISK_READ + sizes([accountKey(subscriber), accountKey(merchant)]));
      });

      it("prices the added keys into the fee before the margin", async () => {
        const calls = stubServer({ simulate: () => allFailed(balanceStepRo(), balanceStepRw()) });
        await Subscription.process(merchant.secret(), 7, 0, 20, options);
        const data = builder(balanceStepRo(), balanceStepRw());
        const candidates = keysToPromote(data);
        const additions = [accountKey(merchant)];
        // The ledger stub gives the merchant's account its own entry (as entryFor does), so sizes match.
        const widening = planWidening(data, candidates, fetched([...candidates, ...additions, ...balanceStepRw()], entryFor), networkCosts(), 1, additions);
        assert.ok(widening);
        const resourceFee = ((BigInt(40000) + widening.addedFee) * BigInt(150)) / BigInt(100);
        assert.equal(sorobanData(calls.sent[0]).resourceFee().toString(), String(resourceFee));
      });

      it("adds only account keys for whatever a hostile simulation names, and changes nothing but the footprint, resources and fee", async () => {
        // Events and allowance keys that name accounts outside the batch, contract addresses and the contract
        // itself: a lying RPC server can make the guard add accounts (and pay for them), nothing else.
        const strangers = [StellarSdk.Keypair.random(), StellarSdk.Keypair.random()];
        const otherContract = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 9));
        const ro = [...allowanceStepRo(), allowanceKey(strangers[1].publicKey()), allowanceKey(otherContract)];
        const rw = allowanceStepRw();
        const events = [chargeFailed(strangers[0].publicKey()), chargeFailed(otherContract), chargeFailed(CONTRACT)];
        const simulate = () => allFailed(ro, rw, events);

        const guarded = stubServer({ simulate });
        await Subscription.process(merchant.secret(), 7, 0, 20, options);
        mock.restoreAll();
        const plain = stubServer({ simulate });
        await Subscription.process(merchant.secret(), 7, 0, 20, { ...options, footprintGuard: false });
        const [widened] = guarded.sent;
        const [simulated] = plain.sent;

        const footprint = sorobanData(widened).resources().footprint();
        const before = new Set(ids([...ro, ...rw]));
        const added = footprint.readWrite().filter((key) => !before.has(key.toXDR("base64")));
        assert.ok(added.every((key) => key.switch().name === "account"), "only account keys are added");
        assert.deepEqual(
          ids(added).sort(),
          sorted([accountKey(merchant), accountKey(subscriber), ...strangers.map(accountKey)])
        );
        // Contract instances and code stay read-only; nothing leaves the footprint.
        const readOnly = ids(footprint.readOnly());
        for (const key of [instanceKey(), instanceKey(NATIVE_SAC), codeKey()]) assert.ok(readOnly.includes(key.toXDR("base64")));
        assert.equal(footprint.readOnly().length + footprint.readWrite().length, ro.length + rw.length + added.length);

        // The call itself is the same; only what it may touch and what it costs changed.
        const operation = (tx: StellarSdk.Transaction) => tx.toEnvelope().v1().tx().operations()[0].toXDR("base64");
        assert.equal(operation(widened), operation(simulated));
        assert.equal(widened.source, simulated.source);
        assert.equal(widened.sequence, simulated.sequence);
        assert.ok(BigInt(widened.fee) > BigInt(simulated.fee));
        assert.ok(BigInt(widened.fee) - BigInt(simulated.fee) <= (MAX_GUARD_ADDED_FEE * BigInt(150)) / BigInt(100) + BigInt(1));
      });

      it("adds nothing with footprintGuard: false", async () => {
        const calls = stubServer({ simulate: () => allFailed(balanceStepRo(), balanceStepRw()) });
        await Subscription.process(merchant.secret(), 7, 0, 20, { ...options, footprintGuard: false });
        assert.deepEqual(ids(sorobanData(calls.sent[0]).resources().footprint().readWrite()), ids(balanceStepRw()));
        assert.equal(calls.ledgerRequests.length, 1);
      });
    });
  });
});
