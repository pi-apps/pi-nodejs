import * as StellarSdk from "@stellar/stellar-sdk";

// The footprint guard: prepares a process() transaction for charges that the simulation counted as failed but
// the network may allow.
//
// Why: Pi's RPC server simulates with a higher minimum account balance than the network enforces. A subscriber
// whose balance after the charge falls between the two fails the charge in simulation (the contract's try_call
// catches it and counts it in `failed`), so the simulation only reads that subscriber's account and the contract
// entries the charge would update. On chain the charge goes through, writes outside the footprint, and that error
// can't be caught: the whole call traps and nobody in the batch is charged. The same happens when a subscriber
// tops up or re-approves between simulation and inclusion.
//
// The guard promotes the read-only keys a charge can write to read-write (every account and trustline, and every
// contract data entry except contract instances; contract code stays read-only), and reserves what the charge
// needs: CPU instructions for each failed charge and, in write bytes, the current size of every entry the
// transaction can write. (The simulated write bytes only cover what the failure path wrote: a charge that goes
// through also rewrites entries that were already writable but left unchanged, such as the subscriber's
// allowance.) It never depends on the contract's own key names.
//
// Promotion only covers keys the simulation read. The contract pays in native Pi through the native asset contract
// (SAC), whose transfer_from spends the allowance, then debits the subscriber's account entry, then credits the
// merchant's account entry. A charge that failed in simulation at the balance step never reached the merchant's
// account, and one that failed at the allowance step never reached the subscriber's either. When no charge in the
// batch succeeded in simulation, those account entries aren't in the footprint at all, so the guard also adds them
// as read-write (keysToAdd): the merchant's account, and the account of each subscriber whose charge failed, named
// by the contract's chg_fail events and by the SAC allowance entries the simulation read (every attempted transfer
// reads its allowance first). It reserves their size in disk read and write bytes, the entries, and the bigger
// transaction.
//
// When the widened transaction would exceed a per-transaction network limit, it isn't widened: the first
// transaction is sent as simulated (and a trap then fails the call as before), and process() reports why in
// footprintGuardError ("fallback: ..."). A retry after a footprint trap isn't sent in that case: it would fall back
// the same way and fail for a second fee.

// CPU instructions reserved for each charge the simulation counted as failed, on top of the simulated amount.
// Measured on Pi Testnet with the deployed Subscription contract: a batch of one successful charge simulated at
// 1,758,070 instructions, one whose transfer failed at 1,470,460 (288,000 less). A widened two-subscriber batch whose
// failed charge went through used 59,000 instructions more than its simulation. 600,000 is about twice the
// difference.
export const INSTRUCTIONS_PER_FAILED_CHARGE = 600_000;

// CPU instructions reserved for each entry the guard adds to the footprint: the host decodes it and keeps it in its
// storage map. A few thousand instructions per account entry; 50,000 leaves a wide margin.
export const INSTRUCTIONS_PER_ADDED_ENTRY = 50_000;

// The most the widening may add to the fee, in stroops (1 Pi). Nothing bounds the ConfigSetting rates an RPC server
// reports, so this bounds what they can cost: process() stops before signing (fee_too_high) when the widening would
// add more. On Pi Testnet the widening of a two-subscriber batch with one failed charge added about 0.0015 Pi; the
// added fee grows with the batch (instructions per failed charge, plus the size of every entry it can write), and
// 1 Pi, about 650 times that, leaves room for large batches. The value is a judgement call, not a network rule.
export const MAX_GUARD_ADDED_FEE = BigInt(10_000_000);

// The network values the guard needs, from the ledger's ConfigSetting entries.
export type NetworkCosts = {
  txMaxInstructions: bigint;
  txMaxWriteEntries: bigint;
  txMaxWriteBytes: bigint;
  txMaxDiskReadEntries: bigint;
  txMaxDiskReadBytes: bigint;
  txMaxFootprintEntries: bigint;
  feeRatePerInstructionsIncrement: bigint; // per 10,000 instructions
  feeWriteEntry: bigint; // per written entry
  feeWrite1Kb: bigint; // per 1 KB written
  feeDiskReadEntry: bigint; // per entry read from disk (classic entries such as accounts)
  feeDiskRead1Kb: bigint; // per 1 KB read from disk
  feeTxSize1Kb: bigint; // per 1 KB of transaction size (bandwidth)
  feeHistorical1Kb: bigint; // per 1 KB of transaction size (history)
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

const keyId = (key: StellarSdk.xdr.LedgerKey) => key.toXDR("base64");

// An entry the RPC server returned, decoded, with its size as the network counts it for write bytes.
export type FetchedEntry = { data: StellarSdk.xdr.LedgerEntryData; size: number };

const toBigInt = (value: { toString(): string } | number) => BigInt(value.toString());

// The network costs from the ConfigSetting entries, or null when one is missing (a network that predates the
// fixed write fee, for example): the guard then can't price the widening and leaves the transaction as simulated.
// Throws when an entry isn't the setting its key asked for.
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
    txMaxInstructions: toBigInt(c.txMaxInstructions()),
    txMaxWriteEntries: toBigInt(l.txMaxWriteLedgerEntries()),
    txMaxWriteBytes: toBigInt(l.txMaxWriteBytes()),
    txMaxDiskReadEntries: toBigInt(l.txMaxDiskReadEntries()),
    txMaxDiskReadBytes: toBigInt(l.txMaxDiskReadBytes()),
    txMaxFootprintEntries: toBigInt(e.txMaxFootprintEntries()),
    feeRatePerInstructionsIncrement: toBigInt(c.feeRatePerInstructionsIncrement()),
    feeWriteEntry: toBigInt(l.feeWriteLedgerEntry()),
    feeWrite1Kb: toBigInt(e.feeWrite1Kb()),
    feeDiskReadEntry: toBigInt(l.feeDiskReadLedgerEntry()),
    feeDiskRead1Kb: toBigInt(l.feeDiskRead1Kb()),
    feeTxSize1Kb: toBigInt(b.feeTxSize1Kb()),
    feeHistorical1Kb: toBigInt(h.feeHistorical1Kb()),
  };
};

// The read-only keys a successful charge can write: accounts, trustlines and contract data other than a contract
// instance. Contract code, instances and anything else stay read-only.
export const keysToPromote = (data: StellarSdk.SorobanDataBuilder): StellarSdk.xdr.LedgerKey[] =>
  data.getReadOnly().filter((key) => {
    const kind = key.switch().name;
    if (kind === "account" || kind === "trustline") return true;
    return kind === "contractData" && key.contractData().key().switch().name !== "scvLedgerKeyContractInstance";
  });

const accountKeyOf = (publicKey: string) =>
  StellarSdk.xdr.LedgerKey.account(
    new StellarSdk.xdr.LedgerKeyAccount({ accountId: StellarSdk.Keypair.fromPublicKey(publicKey).xdrPublicKey() })
  );

const symbolOf = (value: StellarSdk.xdr.ScVal): string | undefined =>
  value.switch().name === "scvSymbol" ? value.sym().toString() : undefined;

const addressOf = (value: StellarSdk.xdr.ScVal | undefined): string | undefined =>
  value?.switch().name === "scvAddress" ? StellarSdk.Address.fromScAddress(value.address()).toString() : undefined;

// The charge-failure event the subscription contract emits when a subscriber's transfer fails: topics
// [Symbol("chg_fail")], data (subscriber, service_id, sub_id).
const CHARGE_FAILED_EVENT = "chg_fail";

// The subscriber of a chg_fail event the subscription contract emitted, if this is one.
const failedSubscriberOf = (event: StellarSdk.xdr.DiagnosticEvent, contractAddress: string): string | undefined => {
  const contractEvent = event.event();
  if (contractEvent.type().name !== "contract") return undefined;
  const id = contractEvent.contractId();
  // A contract id is a 32-byte Hash (a Buffer at run time, typed as opaque bytes).
  if (!id || StellarSdk.StrKey.encodeContract(id as unknown as Buffer) !== contractAddress) return undefined;
  const body = contractEvent.body().v0();
  const [topic] = body.topics();
  if (!topic || symbolOf(topic) !== CHARGE_FAILED_EVENT) return undefined;
  if (body.data().switch().name !== "scvVec") return undefined;
  return addressOf((body.data().vec() ?? [])[0]);
};

// The owner of a native-asset SAC allowance entry whose spender is the subscription contract: key
// Vec[Symbol("Allowance"), Map{from: Address, spender: Address}], temporary, under the native SAC.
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

// The keys a charge that goes through writes but the simulated footprint lacks altogether (the guard can't promote
// them): the merchant's account entry, which the SAC credits, and the account entry of each subscriber whose charge
// the simulation saw fail, which the SAC debits. Those subscribers are named by the contract's chg_fail events and,
// whether or not the RPC server returned events, by the SAC allowance entries the simulation read (each attempted
// transfer reads its allowance before anything else; a charge that succeeded in simulation names a subscriber whose
// account is already read-write). When neither names anyone, no charge reached the SAC and nothing is added. A
// subscriber that is a contract address keeps its balance in contract data under the SAC, not in an account entry,
// and isn't added. Keys already in the footprint (read-only ones are promoted) aren't added again.
export const keysToAdd = (
  data: StellarSdk.SorobanDataBuilder,
  {
    merchant,
    contractAddress,
    networkPassphrase,
    events,
  }: {
    merchant: string;
    contractAddress: string;
    networkPassphrase: string;
    events: StellarSdk.xdr.DiagnosticEvent[];
  }
): StellarSdk.xdr.LedgerKey[] => {
  const nativeAssetContract = StellarSdk.Asset.native().contractId(networkPassphrase);
  const footprint = [...data.getReadOnly(), ...data.getReadWrite()];
  const accounts = new Set<string>();
  for (const event of events) {
    try {
      const subscriber = failedSubscriberOf(event, contractAddress);
      if (subscriber !== undefined) accounts.add(subscriber);
    } catch {
      // An event of another shape names no subscriber.
    }
  }
  for (const key of footprint) {
    try {
      const owner = allowanceOwnerOf(key, contractAddress, nativeAssetContract);
      if (owner !== undefined) accounts.add(owner);
    } catch {
      // A key of another shape names no subscriber.
    }
  }
  // No transfer was attempted (no charge reached the SAC): no charge can credit the merchant either.
  if (accounts.size === 0) return [];
  accounts.add(merchant);
  const present = new Set(footprint.map(keyId));
  return [...accounts]
    .filter((address) => StellarSdk.StrKey.isValidEd25519PublicKey(address))
    .map(accountKeyOf)
    .filter((key) => !present.has(keyId(key)));
};

// Classic entries (accounts, trustlines, ...) are read from disk; contract data and code are not.
const isDiskRead = (key: StellarSdk.xdr.LedgerKey) => {
  const kind = key.switch().name;
  return kind !== "contractData" && kind !== "contractCode";
};

const ceilDiv = (a: bigint, b: bigint) => (a + b - BigInt(1)) / b;

export type Widening = {
  promoted: number; // keys moved from read-only to read-write
  added: number; // keys added to the footprint as read-write
  addedInstructions: number;
  addedDiskReadBytes: number;
  addedWriteBytes: number;
  // The non-refundable resource fee the added resources cost, in stroops (before any margin).
  addedFee: bigint;
  // Applies the widening to the transaction data the plan was made for.
  apply: () => void;
};

// A widening plan: the widening, or null. A null widening has a reason (a "fallback: ..." text that process()
// reports as footprintGuardError) when there was something to widen but the guard can't widen it.
export type WideningPlan = { widening: Widening; fallback?: undefined } | { widening: null; fallback?: string };

// Plans the widening of a simulated transaction's data for `failedCharges` charges, or returns null when there is
// nothing to widen or the widened transaction wouldn't fit the network's per-transaction limits. `entries` holds the
// candidates', the additions' and the read-write keys' entries that exist. Candidates whose entry the RPC server
// doesn't have stay read-only: their size can't be known. Additions without an entry are left out: an account that
// doesn't exist can't be debited or credited. Read-write keys without an entry are created by the call, and the
// simulated write bytes already count them.
export const planWidening = (
  data: StellarSdk.SorobanDataBuilder,
  candidates: StellarSdk.xdr.LedgerKey[],
  entries: Map<string, FetchedEntry>,
  costs: NetworkCosts,
  failedCharges: number,
  additions: StellarSdk.xdr.LedgerKey[] = []
): Widening | null => planWideningWithReason(data, candidates, entries, costs, failedCharges, additions).widening;

// planWidening, which also says why it didn't widen when there was something to widen: the settings are unusable
// or the widened transaction would exceed a per-transaction limit (named in the reason). With nothing to widen
// there is no reason.
export const planWideningWithReason = (
  data: StellarSdk.SorobanDataBuilder,
  candidates: StellarSdk.xdr.LedgerKey[],
  entries: Map<string, FetchedEntry>,
  costs: NetworkCosts,
  failedCharges: number,
  additions: StellarSdk.xdr.LedgerKey[] = []
): WideningPlan => {
  // Settings an RPC server reports must make sense before they are used to size and price a transaction.
  const U32_MAX_VALUE = BigInt(4294967295);
  if (
    costs.feeWriteEntry < BigInt(0) ||
    costs.feeWrite1Kb < BigInt(0) ||
    costs.feeRatePerInstructionsIncrement < BigInt(0) ||
    costs.feeDiskReadEntry < BigInt(0) ||
    costs.feeDiskRead1Kb < BigInt(0) ||
    costs.feeTxSize1Kb < BigInt(0) ||
    costs.feeHistorical1Kb < BigInt(0)
  ) {
    return { widening: null, fallback: "fallback: the network settings report a negative fee rate" };
  }
  const readOnly = data.getReadOnly();
  const readWrite = data.getReadWrite();
  const promote = candidates.filter((key) => entries.has(keyId(key)));
  const promotedIds = new Set(promote.map(keyId));
  const inFootprint = new Set([...readOnly, ...readWrite].map(keyId));
  const addedIds = new Set<string>();
  const add = additions.filter((key) => {
    const id = keyId(key);
    if (inFootprint.has(id) || addedIds.has(id) || !entries.has(id)) return false;
    addedIds.add(id);
    return true;
  });
  if (promote.length === 0 && add.length === 0) return { widening: null };
  const sizeOf = (key: StellarSdk.xdr.LedgerKey) => entries.get(keyId(key))?.size ?? 0;
  const addedWriteBytes = [...readWrite, ...promote, ...add].reduce((sum, key) => sum + sizeOf(key), 0);
  // Every added key is an account entry, read from disk (a key of another kind would only be over-reserved).
  const addedDiskReadBytes = add.reduce((sum, key) => sum + sizeOf(key), 0);
  // The transaction grows by the added keys in its footprint.
  const addedTxBytes = add.reduce((sum, key) => sum + key.toXDR().length, 0);
  const addedInstructions =
    INSTRUCTIONS_PER_FAILED_CHARGE * Math.max(failedCharges, 1) + INSTRUCTIONS_PER_ADDED_ENTRY * add.length;

  const resources = data.build().resources();
  const instructions = BigInt(resources.instructions()) + BigInt(addedInstructions);
  const writeBytes = BigInt(resources.writeBytes()) + BigInt(addedWriteBytes);
  const diskReadBytes = BigInt(resources.diskReadBytes()) + BigInt(addedDiskReadBytes);
  const writeEntries = BigInt(readWrite.length + promote.length + add.length);
  const footprintEntries = BigInt(readOnly.length + readWrite.length + add.length);
  const diskReadEntries = BigInt([...readOnly, ...readWrite].filter(isDiskRead).length + add.length);
  // The first limit the widened transaction would exceed, if any.
  const limits: [string, boolean][] = [
    [
      "u32 resource values",
      instructions > U32_MAX_VALUE || writeBytes > U32_MAX_VALUE || diskReadBytes > U32_MAX_VALUE,
    ],
    ["txMaxInstructions", instructions > costs.txMaxInstructions],
    ["txMaxWriteBytes", writeBytes > costs.txMaxWriteBytes],
    ["txMaxWriteLedgerEntries", writeEntries > costs.txMaxWriteEntries],
    ["txMaxDiskReadBytes", add.length > 0 && diskReadBytes > costs.txMaxDiskReadBytes],
    ["txMaxDiskReadEntries", add.length > 0 && diskReadEntries > costs.txMaxDiskReadEntries],
    ["txMaxFootprintEntries", add.length > 0 && footprintEntries > costs.txMaxFootprintEntries],
  ];
  const exceeded = limits.find(([, over]) => over);
  if (exceeded) return { widening: null, fallback: `fallback: widened transaction exceeds ${exceeded[0]}` };

  // The network's non-refundable fee is linear in these resources (each part rounded up), so the difference is
  // at most the sum of the rounded-up parts.
  const addedFee =
    costs.feeWriteEntry * BigInt(promote.length + add.length) +
    ceilDiv(BigInt(addedWriteBytes) * costs.feeWrite1Kb, BigInt(1024)) +
    ceilDiv(BigInt(addedInstructions) * costs.feeRatePerInstructionsIncrement, BigInt(10000)) +
    costs.feeDiskReadEntry * BigInt(add.length) +
    ceilDiv(BigInt(addedDiskReadBytes) * costs.feeDiskRead1Kb, BigInt(1024)) +
    ceilDiv(BigInt(addedTxBytes) * costs.feeTxSize1Kb, BigInt(1024)) +
    ceilDiv(BigInt(addedTxBytes) * costs.feeHistorical1Kb, BigInt(1024));

  const widening: Widening = {
    promoted: promote.length,
    added: add.length,
    addedInstructions,
    addedDiskReadBytes,
    addedWriteBytes,
    addedFee,
    apply: () => {
      // Promoted and added keys go after the existing read-write keys, so indexes into the read-write list stay
      // valid.
      data.setFootprint(
        data.getReadOnly().filter((key) => !promotedIds.has(keyId(key))),
        [...data.getReadWrite(), ...promote, ...add]
      );
      data.setResources(Number(instructions), Number(diskReadBytes), Number(writeBytes));
    },
  };
  return { widening };
};

const FOOTPRINT_ERROR_TEXT = "outside of the footprint";

// Whether a diagnostic event's data says that the call touched an entry outside its footprint.
const mentionsFootprint = (value: StellarSdk.xdr.ScVal, depth = 0): boolean => {
  const kind = value.switch().name;
  if (kind === "scvString" || kind === "scvSymbol") {
    return (kind === "scvString" ? value.str() : value.sym()).toString().includes(FOOTPRINT_ERROR_TEXT);
  }
  if (kind === "scvVec" && depth < 2) return (value.vec() ?? []).some((item) => mentionsFootprint(item, depth + 1));
  return false;
};

const diagnosticEventsOf = (raw: Record<string, unknown>): StellarSdk.xdr.DiagnosticEvent[] => {
  const events: StellarSdk.xdr.DiagnosticEvent[] = [];
  const fromList = (list: unknown) => {
    if (!Array.isArray(list)) return;
    for (const item of list) {
      if (typeof item !== "string") continue;
      try {
        events.push(StellarSdk.xdr.DiagnosticEvent.fromXDR(item, "base64"));
      } catch {
        // An unreadable event says nothing.
      }
    }
  };
  fromList(raw.diagnosticEventsXdr);
  const grouped = raw.events;
  if (typeof grouped === "object" && grouped !== null)
    fromList((grouped as Record<string, unknown>).diagnosticEventsXdr);
  if (typeof raw.resultMetaXdr === "string") {
    try {
      const meta = StellarSdk.xdr.TransactionMeta.fromXDR(raw.resultMetaXdr, "base64");
      if (meta.switch() === 4) events.push(...meta.v4().diagnosticEvents());
      else if (meta.switch() === 3) events.push(...(meta.v3().sorobanMeta()?.diagnosticEvents() ?? []));
    } catch {
      // No readable metadata.
    }
  }
  return events;
};

// Whether a failed transaction's reply carries any readable diagnostic event (getTransaction's diagnosticEventsXdr or
// its result metadata). Without them a footprint error can't be told from another trap. Never throws.
export const hasDiagnosticEvents = (raw: Record<string, unknown>): boolean => diagnosticEventsOf(raw).length > 0;

// Whether a failed transaction's diagnostics (getTransaction's diagnosticEventsXdr or its result metadata) show
// that its contract call touched an entry outside the footprint. Never throws.
export const hasFootprintError = (raw: Record<string, unknown>): boolean =>
  diagnosticEventsOf(raw).some((event) => {
    try {
      const body = event.event().body().v0();
      return mentionsFootprint(body.data()) || body.topics().some((topic) => mentionsFootprint(topic));
    } catch {
      return false;
    }
  });
