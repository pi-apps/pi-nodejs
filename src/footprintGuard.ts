import * as StellarSdk from "@stellar/stellar-sdk";

// The footprint guard (options.footprintGuard, off by default): an interim mitigation for the RPC's reserve mismatch.
//
// Pi's RPC server simulates with a higher minimum account balance (base reserve 0.5 Pi) than the network enforces
// (0.49 Pi). A subscriber whose balance after a charge falls between the two fails the charge in simulation: the
// contract catches the failed transfer, counts it in `failed` and emits chg_fail, so the simulated footprint only
// reads the entries that transfer would write. On chain the transfer goes through, writes outside the footprint, and
// the whole call traps with nobody in the batch charged.
//
// For each affected transfer (a chg_fail event from the subscription contract, for a subscriber whose native-asset
// allowance to the contract the simulation read), the guard makes writable only what that transfer writes: the
// subscriber's account, its allowance entry, the subscription contract's entries keyed by that subscription's id,
// and the merchant's account. Entries already writable stay as they are; entries the footprint lacks are added. It
// budgets the extra resources and fee before signing. A nonzero `failed` count alone is not evidence: without an
// affected transfer nothing is widened.
//
// When it can't widen (no evidence, missing or implausible network settings, a per-transaction limit), the
// transaction is sent as simulated and the reason is reported as guardFallback ("fallback: ..."). It never sends
// anything by itself: it only prepares the transaction about to be signed.
//
// Remove it once every supported RPC endpoint simulates with the ledger's base reserve.

// CPU instructions reserved for each affected transfer, on top of the simulated amount. On Pi Testnet a batch of one
// successful charge simulated at 1,758,070 instructions and one whose transfer failed at 1,470,460 (288,000 less);
// 600,000 is about twice the difference.
export const INSTRUCTIONS_PER_AFFECTED_TRANSFER = 600_000;
// CPU instructions reserved for each entry added to the footprint (decoding it and keeping it in the storage map).
export const INSTRUCTIONS_PER_ADDED_ENTRY = 50_000;
// The most the guard may add to the signed fee, headroom included, in stroops (1 Pi). Nothing bounds the rates an
// RPC server reports, so this bounds what they can cost. A judgement call, not a network rule.
export const MAX_GUARD_FEE_INCREASE = BigInt(10_000_000);

// The network values the guard needs, from the ledger's ConfigSetting entries.
export type NetworkCosts = {
  txMaxInstructions: bigint;
  txMaxWriteEntries: bigint;
  txMaxWriteBytes: bigint;
  txMaxDiskReadEntries: bigint;
  txMaxDiskReadBytes: bigint;
  txMaxFootprintEntries: bigint;
  txMaxSizeBytes: bigint;
  feeRatePerInstructionsIncrement: bigint; // per 10,000 instructions
  feeWriteEntry: bigint;
  feeWrite1Kb: bigint;
  feeDiskReadEntry: bigint;
  feeDiskRead1Kb: bigint;
  feeTxSize1Kb: bigint;
  feeHistorical1Kb: bigint;
};

const settingKey = (id: StellarSdk.xdr.ConfigSettingId) =>
  StellarSdk.xdr.LedgerKey.configSetting(new StellarSdk.xdr.LedgerKeyConfigSetting({ configSettingId: id }));

// The ConfigSetting entries readNetworkCosts reads.
export const NETWORK_COST_KEYS: StellarSdk.xdr.LedgerKey[] = [
  settingKey(StellarSdk.xdr.ConfigSettingId.configSettingContractComputeV0()),
  settingKey(StellarSdk.xdr.ConfigSettingId.configSettingContractLedgerCostV0()),
  settingKey(StellarSdk.xdr.ConfigSettingId.configSettingContractLedgerCostExtV0()),
  settingKey(StellarSdk.xdr.ConfigSettingId.configSettingContractBandwidthV0()),
  settingKey(StellarSdk.xdr.ConfigSettingId.configSettingContractHistoricalDataV0()),
];

export const keyId = (key: StellarSdk.xdr.LedgerKey) => key.toXDR("base64");

// An entry the RPC server returned, with its size as the network counts it (the whole LedgerEntry).
export type FetchedEntry = { data: StellarSdk.xdr.LedgerEntryData; size: number };

const big = (value: { toString(): string } | number) => BigInt(value.toString());

// The network costs, or null when a ConfigSetting entry is missing. Throws when an entry isn't the setting its key
// asked for.
export const readNetworkCosts = (entries: Map<string, FetchedEntry>): NetworkCosts | null => {
  const [compute, ledger, ledgerExt, bandwidth, historical] = NETWORK_COST_KEYS.map((key) => entries.get(keyId(key)));
  if (!compute || !ledger || !ledgerExt || !bandwidth || !historical) return null;
  const setting = (entry: FetchedEntry, name: string) => {
    if (entry.data.switch().name !== "configSetting") throw new Error(`${name} is not a ConfigSetting entry`);
    const value = entry.data.configSetting();
    if (value.switch().name !== name) throw new Error(`Expected ${name}, got ${value.switch().name}`);
    return value;
  };
  const c = setting(compute, "configSettingContractComputeV0").contractCompute();
  const l = setting(ledger, "configSettingContractLedgerCostV0").contractLedgerCost();
  const e = setting(ledgerExt, "configSettingContractLedgerCostExtV0").contractLedgerCostExt();
  const b = setting(bandwidth, "configSettingContractBandwidthV0").contractBandwidth();
  const h = setting(historical, "configSettingContractHistoricalDataV0").contractHistoricalData();
  return {
    txMaxInstructions: big(c.txMaxInstructions()),
    txMaxWriteEntries: big(l.txMaxWriteLedgerEntries()),
    txMaxWriteBytes: big(l.txMaxWriteBytes()),
    txMaxDiskReadEntries: big(l.txMaxDiskReadEntries()),
    txMaxDiskReadBytes: big(l.txMaxDiskReadBytes()),
    txMaxFootprintEntries: big(e.txMaxFootprintEntries()),
    txMaxSizeBytes: big(b.txMaxSizeBytes()),
    feeRatePerInstructionsIncrement: big(c.feeRatePerInstructionsIncrement()),
    feeWriteEntry: big(l.feeWriteLedgerEntry()),
    feeWrite1Kb: big(e.feeWrite1Kb()),
    feeDiskReadEntry: big(l.feeDiskReadLedgerEntry()),
    feeDiskRead1Kb: big(l.feeDiskRead1Kb()),
    feeTxSize1Kb: big(b.feeTxSize1Kb()),
    feeHistorical1Kb: big(h.feeHistorical1Kb()),
  };
};

const symbolOf = (value: StellarSdk.xdr.ScVal | undefined): string | undefined =>
  value?.switch().name === "scvSymbol" ? value.sym().toString() : undefined;

const addressOf = (value: StellarSdk.xdr.ScVal | undefined): string | undefined =>
  value?.switch().name === "scvAddress" ? StellarSdk.Address.fromScAddress(value.address()).toString() : undefined;

export const accountKeyOf = (publicKey: string) =>
  StellarSdk.xdr.LedgerKey.account(
    new StellarSdk.xdr.LedgerKeyAccount({ accountId: StellarSdk.Keypair.fromPublicKey(publicKey).xdrPublicKey() })
  );

// The subscription contract's charge-failure event: topics [Symbol("chg_fail")], data (subscriber, service_id, sub_id).
const CHARGE_FAILED_EVENT = "chg_fail";

type FailedCharge = { subscriber: string; subId: StellarSdk.xdr.ScVal };

const failedChargeOf = (event: StellarSdk.xdr.DiagnosticEvent, contractAddress: string): FailedCharge | undefined => {
  const contractEvent = event.event();
  if (contractEvent.type().name !== "contract") return undefined;
  const id = contractEvent.contractId();
  if (!id || StellarSdk.StrKey.encodeContract(id as unknown as Buffer) !== contractAddress) return undefined;
  const body = contractEvent.body().v0();
  if (symbolOf(body.topics()[0]) !== CHARGE_FAILED_EVENT || body.data().switch().name !== "scvVec") return undefined;
  const [subscriber, , subId] = body.data().vec() ?? [];
  const address = addressOf(subscriber);
  return address === undefined || subId === undefined ? undefined : { subscriber: address, subId };
};

// The owner of a native-asset SAC allowance entry whose spender is the subscription contract: key
// Vec[Symbol("Allowance"), Map{from, spender}], temporary, under the native SAC.
const allowanceOwnerOf = (
  key: StellarSdk.xdr.LedgerKey,
  contractAddress: string,
  nativeAssetContract: string
): string | undefined => {
  if (key.switch().name !== "contractData") return undefined;
  const data = key.contractData();
  if (StellarSdk.Address.fromScAddress(data.contract()).toString() !== nativeAssetContract) return undefined;
  if (data.durability().name !== "temporary" || data.key().switch().name !== "scvVec") return undefined;
  const parts = data.key().vec() ?? [];
  if (parts.length !== 2 || symbolOf(parts[0]) !== "Allowance" || parts[1].switch().name !== "scvMap") return undefined;
  const fields = new Map<string, StellarSdk.xdr.ScVal>();
  for (const entry of parts[1].map() ?? []) {
    const name = symbolOf(entry.key());
    if (name !== undefined) fields.set(name, entry.val());
  }
  if (addressOf(fields.get("spender")) !== contractAddress) return undefined;
  return addressOf(fields.get("from"));
};

// The subscription contract's entries a charge writes for one subscription: Sub(sid) and SubReservedAmount(sid).
// Other keys that hold the same number (Service(id), ServiceSubsPage(id, page)) are left as simulated.
const SUBSCRIPTION_KEYS = new Set(["Sub", "SubReservedAmount"]);

// Whether a contract data key of the subscription contract is one of this subscription's entries.
const keyedBySubId = (key: StellarSdk.xdr.LedgerKey, contractAddress: string, subId: StellarSdk.xdr.ScVal) => {
  if (key.switch().name !== "contractData") return false;
  const data = key.contractData();
  if (StellarSdk.Address.fromScAddress(data.contract()).toString() !== contractAddress) return false;
  if (data.key().switch().name !== "scvVec") return false;
  const parts = data.key().vec() ?? [];
  return (
    parts.length === 2 &&
    SUBSCRIPTION_KEYS.has(symbolOf(parts[0]) ?? "") &&
    parts[1].toXDR("base64") === subId.toXDR("base64")
  );
};

// What the affected transfers need: read-only keys to promote and keys the footprint lacks, or why nothing is needed
// (no evidence of an affected transfer).
export type GuardTargets = {
  affected: number;
  promote: StellarSdk.xdr.LedgerKey[];
  add: StellarSdk.xdr.LedgerKey[];
};

export const guardTargets = (
  data: StellarSdk.SorobanDataBuilder,
  {
    merchant,
    contractAddress,
    networkPassphrase,
    events,
  }: { merchant: string; contractAddress: string; networkPassphrase: string; events: StellarSdk.xdr.DiagnosticEvent[] }
): GuardTargets | { fallback: string } => {
  const nativeAssetContract = StellarSdk.Asset.native().contractId(networkPassphrase);
  const readOnly = data.getReadOnly();
  const readWrite = data.getReadWrite();
  const footprint = [...readOnly, ...readWrite];

  // Evidence on this simulation: a chg_fail for a subscriber whose allowance to the contract it read.
  const allowances = new Map<string, StellarSdk.xdr.LedgerKey>();
  for (const key of footprint) {
    try {
      const owner = allowanceOwnerOf(key, contractAddress, nativeAssetContract);
      if (owner !== undefined) allowances.set(owner, key);
    } catch {
      // A key of another shape names no subscriber.
    }
  }
  const affected: FailedCharge[] = [];
  for (const event of events) {
    try {
      const charge = failedChargeOf(event, contractAddress);
      // Only an account's balance has a minimum reserve: a contract subscriber's failed charge isn't the mismatch.
      // This assumes the reserve mismatch is the only cause the guard covers; revisit it with the write-bytes
      // failure tracked separately (see the README's known issues).
      const isAccount = charge !== undefined && StellarSdk.StrKey.isValidEd25519PublicKey(charge.subscriber);
      if (charge && isAccount && allowances.has(charge.subscriber)) affected.push(charge);
    } catch {
      // An event of another shape names no charge.
    }
  }
  if (affected.length === 0) return { fallback: "fallback: the simulation shows no affected transfer" };

  const needed = new Map<string, StellarSdk.xdr.LedgerKey>();
  const need = (key: StellarSdk.xdr.LedgerKey) => needed.set(keyId(key), key);
  for (const { subscriber, subId } of affected) {
    need(accountKeyOf(subscriber));
    need(allowances.get(subscriber) as StellarSdk.xdr.LedgerKey);
    for (const key of readOnly) if (keyedBySubId(key, contractAddress, subId)) need(key);
  }
  need(accountKeyOf(merchant));

  const readOnlyIds = new Set(readOnly.map(keyId));
  const readWriteIds = new Set(readWrite.map(keyId));
  const promote: StellarSdk.xdr.LedgerKey[] = [];
  const add: StellarSdk.xdr.LedgerKey[] = [];
  for (const [id, key] of needed) {
    if (readWriteIds.has(id)) continue;
    if (readOnlyIds.has(id)) promote.push(key);
    else add.push(key);
  }
  return { affected: affected.length, promote, add };
};

// Classic entries (accounts, trustlines, ...) are read from disk; contract data and code are read from disk only
// when archived and restored by the transaction.
const isClassic = (key: StellarSdk.xdr.LedgerKey) => {
  const kind = key.switch().name;
  return kind !== "contractData" && kind !== "contractCode";
};

// The archived entries the transaction restores (indexes into its read-write footprint), read from disk.
const archivedIndexes = (data: StellarSdk.SorobanDataBuilder): number[] => {
  const ext = data.build().ext();
  return ext.switch() === 1 ? ext.resourceExt().archivedSorobanEntries() : [];
};

const ceilDiv = (a: bigint, b: bigint) => (a + b - BigInt(1)) / b;

export type Widening = {
  promoted: number;
  added: number;
  // The non-refundable resource fee the added resources cost, in stroops (before headroom).
  addedFee: bigint;
  // Applies the widening to the transaction data it was planned for.
  apply: () => void;
};

// partial is set when some target entries couldn't be read: the widening goes ahead without them, and says so.
export type WideningPlan =
  | { widening: Widening; fallback?: undefined; partial?: string }
  | { widening: null; fallback: string };

const U32_MAX = BigInt(4294967295);

// Plans the widening for the targets, or says why it can't (a fallback reason). Entries the RPC server doesn't have
// can't be sized: a promotion without its entry stays read-only, an addition without its entry is left out (an
// account that doesn't exist can't be debited or credited).
export const planWidening = (
  data: StellarSdk.SorobanDataBuilder,
  targets: GuardTargets,
  entries: Map<string, FetchedEntry>,
  costs: NetworkCosts
): WideningPlan => {
  const rates = [
    costs.feeWriteEntry,
    costs.feeWrite1Kb,
    costs.feeRatePerInstructionsIncrement,
    costs.feeDiskReadEntry,
    costs.feeDiskRead1Kb,
    costs.feeTxSize1Kb,
    costs.feeHistorical1Kb,
  ];
  if (rates.some((rate) => rate < BigInt(0))) {
    return { widening: null, fallback: "fallback: the network settings report a negative fee rate" };
  }
  const readOnly = data.getReadOnly();
  const readWrite = data.getReadWrite();
  const promote = targets.promote.filter((key) => entries.has(keyId(key)));
  const add = targets.add.filter((key) => entries.has(keyId(key)));
  if (promote.length === 0 && add.length === 0) {
    return { widening: null, fallback: "fallback: the entries the affected transfers write couldn't be read" };
  }
  const missing = targets.promote.length + targets.add.length - promote.length - add.length;
  const partial =
    missing > 0
      ? `partial: ${missing} of the ${targets.promote.length + targets.add.length} entries the affected ` +
        "transfers write couldn't be read, so the transaction was widened without them"
      : undefined;
  const promotedIds = new Set(promote.map(keyId));
  const sizeOf = (key: StellarSdk.xdr.LedgerKey) => entries.get(keyId(key))?.size ?? 0;
  // A transfer that goes through rewrites every writable entry, including ones the failure path left unchanged.
  const addedWriteBytes = [...readWrite, ...promote, ...add].reduce((sum, key) => sum + sizeOf(key), 0);
  // Added keys are accounts, read from disk.
  const addedDiskReadBytes = add.reduce((sum, key) => sum + sizeOf(key), 0);
  const addedTxBytes = add.reduce((sum, key) => sum + key.toXDR().length, 0);
  const addedInstructions =
    INSTRUCTIONS_PER_AFFECTED_TRANSFER * targets.affected + INSTRUCTIONS_PER_ADDED_ENTRY * add.length;

  const resources = data.build().resources();
  const instructions = BigInt(resources.instructions()) + BigInt(addedInstructions);
  const writeBytes = BigInt(resources.writeBytes()) + BigInt(addedWriteBytes);
  const diskReadBytes = BigInt(resources.diskReadBytes()) + BigInt(addedDiskReadBytes);
  const writeEntries = BigInt(readWrite.length + promote.length + add.length);
  const footprintEntries = BigInt(readOnly.length + readWrite.length + add.length);
  // Disk reads: classic entries, archived entries restored from disk, and the added accounts.
  const diskReadEntries = BigInt(
    [...readOnly, ...readWrite].filter(isClassic).length + archivedIndexes(data).length + add.length
  );
  const limits: [string, boolean][] = [
    ["u32 resource values", instructions > U32_MAX || writeBytes > U32_MAX || diskReadBytes > U32_MAX],
    ["txMaxInstructions", instructions > costs.txMaxInstructions],
    ["txMaxWriteBytes", writeBytes > costs.txMaxWriteBytes],
    ["txMaxWriteLedgerEntries", writeEntries > costs.txMaxWriteEntries],
    ["txMaxDiskReadBytes", diskReadBytes > costs.txMaxDiskReadBytes],
    ["txMaxDiskReadEntries", diskReadEntries > costs.txMaxDiskReadEntries],
    ["txMaxFootprintEntries", footprintEntries > costs.txMaxFootprintEntries],
  ];
  const exceeded = limits.find(([, over]) => over);
  if (exceeded) return { widening: null, fallback: `fallback: the widened transaction exceeds ${exceeded[0]}` };

  // The non-refundable fee is linear in these resources (each part rounded up), so the difference is at most the
  // sum of the rounded-up parts.
  const addedFee =
    costs.feeWriteEntry * BigInt(promote.length + add.length) +
    ceilDiv(BigInt(addedWriteBytes) * costs.feeWrite1Kb, BigInt(1024)) +
    ceilDiv(BigInt(addedInstructions) * costs.feeRatePerInstructionsIncrement, BigInt(10000)) +
    costs.feeDiskReadEntry * BigInt(add.length) +
    ceilDiv(BigInt(addedDiskReadBytes) * costs.feeDiskRead1Kb, BigInt(1024)) +
    ceilDiv(BigInt(addedTxBytes) * costs.feeTxSize1Kb, BigInt(1024)) +
    ceilDiv(BigInt(addedTxBytes) * costs.feeHistorical1Kb, BigInt(1024));

  return {
    ...(partial === undefined ? {} : { partial }),
    widening: {
      promoted: promote.length,
      added: add.length,
      addedFee,
      apply: () => {
        // Promoted and added keys go after the existing read-write keys, so the archived-entry indexes stay valid.
        data.setFootprint(
          data.getReadOnly().filter((key) => !promotedIds.has(keyId(key))),
          [...data.getReadWrite(), ...promote, ...add]
        );
        data.setResources(Number(instructions), Number(diskReadBytes), Number(writeBytes));
      },
    },
  };
};
