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
// allowance.) It never depends on the contract's own key names. When the widened transaction would exceed a
// per-transaction network limit, it isn't widened: it is sent as simulated (and a trap then fails the call as
// before).

// CPU instructions reserved for each charge the simulation counted as failed, on top of the simulated amount.
// Measured on Pi Testnet with the deployed Subscription contract: a batch of one successful charge simulated at
// 1,758,070 instructions, one whose transfer failed at 1,470,460 (288,000 less). A widened two-subscriber batch whose
// failed charge went through used 59,000 instructions more than its simulation. 600,000 is about twice the
// difference.
export const INSTRUCTIONS_PER_FAILED_CHARGE = 600_000;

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
  feeRatePerInstructionsIncrement: bigint; // per 10,000 instructions
  feeWriteEntry: bigint; // per written entry
  feeWrite1Kb: bigint; // per 1 KB written
};

const settingKey = (id: StellarSdk.xdr.ConfigSettingId) =>
  StellarSdk.xdr.LedgerKey.configSetting(new StellarSdk.xdr.LedgerKeyConfigSetting({ configSettingId: id }));

// The ConfigSetting entries readNetworkCosts reads.
export const NETWORK_COST_KEYS: StellarSdk.xdr.LedgerKey[] = [
  settingKey(StellarSdk.xdr.ConfigSettingId.configSettingContractComputeV0()),
  settingKey(StellarSdk.xdr.ConfigSettingId.configSettingContractLedgerCostV0()),
  settingKey(StellarSdk.xdr.ConfigSettingId.configSettingContractLedgerCostExtV0()),
];

const keyId = (key: StellarSdk.xdr.LedgerKey) => key.toXDR("base64");

// An entry the RPC server returned, decoded, with its size as the network counts it for write bytes.
export type FetchedEntry = { data: StellarSdk.xdr.LedgerEntryData; size: number };

const toBigInt = (value: { toString(): string } | number) => BigInt(value.toString());

// The network costs from the ConfigSetting entries, or null when one is missing (a network that predates the
// fixed write fee, for example): the guard then can't price the widening and leaves the transaction as simulated.
// Throws when an entry isn't the setting its key asked for.
export const readNetworkCosts = (entries: Map<string, FetchedEntry>): NetworkCosts | null => {
  const [compute, ledger, ledgerExt] = NETWORK_COST_KEYS.map((key) => entries.get(keyId(key)));
  if (!compute || !ledger || !ledgerExt) return null;
  const setting = (entry: FetchedEntry, name: string) => {
    if (entry.data.switch().name !== "configSetting") throw new Error(`${name} is not a ConfigSetting entry`);
    const value = entry.data.configSetting();
    if (value.switch().name !== name) throw new Error(`Expected ${name}, got ${value.switch().name}`);
    return value;
  };
  const c = setting(compute, "configSettingContractComputeV0").contractCompute();
  const l = setting(ledger, "configSettingContractLedgerCostV0").contractLedgerCost();
  const e = setting(ledgerExt, "configSettingContractLedgerCostExtV0").contractLedgerCostExt();
  return {
    txMaxInstructions: toBigInt(c.txMaxInstructions()),
    txMaxWriteEntries: toBigInt(l.txMaxWriteLedgerEntries()),
    txMaxWriteBytes: toBigInt(l.txMaxWriteBytes()),
    feeRatePerInstructionsIncrement: toBigInt(c.feeRatePerInstructionsIncrement()),
    feeWriteEntry: toBigInt(l.feeWriteLedgerEntry()),
    feeWrite1Kb: toBigInt(e.feeWrite1Kb()),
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

const ceilDiv = (a: bigint, b: bigint) => (a + b - BigInt(1)) / b;

export type Widening = {
  promoted: number; // keys moved from read-only to read-write
  addedInstructions: number;
  addedWriteBytes: number;
  // The non-refundable resource fee the added resources cost, in stroops (before any margin).
  addedFee: bigint;
  // Applies the widening to the transaction data the plan was made for.
  apply: () => void;
};

// Plans the widening of a simulated transaction's data for `failedCharges` charges, or returns null when there is
// nothing to widen or the widened transaction wouldn't fit the network's per-transaction limits. `entries` holds the
// candidates' and the read-write keys' entries that exist. Candidates whose entry the RPC server doesn't have stay
// read-only: their size can't be known. Read-write keys without an entry are created by the call, and the simulated
// write bytes already count them.
export const planWidening = (
  data: StellarSdk.SorobanDataBuilder,
  candidates: StellarSdk.xdr.LedgerKey[],
  entries: Map<string, FetchedEntry>,
  costs: NetworkCosts,
  failedCharges: number
): Widening | null => {
  // Settings an RPC server reports must make sense before they are used to size and price a transaction.
  const U32_MAX_VALUE = BigInt(4294967295);
  if (
    costs.feeWriteEntry < BigInt(0) ||
    costs.feeWrite1Kb < BigInt(0) ||
    costs.feeRatePerInstructionsIncrement < BigInt(0)
  ) {
    return null;
  }
  const promote = candidates.filter((key) => entries.has(keyId(key)));
  if (promote.length === 0) return null;
  const promotedIds = new Set(promote.map(keyId));
  const sizeOf = (key: StellarSdk.xdr.LedgerKey) => entries.get(keyId(key))?.size ?? 0;
  const addedWriteBytes = [...data.getReadWrite(), ...promote].reduce((sum, key) => sum + sizeOf(key), 0);
  const addedInstructions = INSTRUCTIONS_PER_FAILED_CHARGE * Math.max(failedCharges, 1);

  const resources = data.build().resources();
  const instructions = BigInt(resources.instructions()) + BigInt(addedInstructions);
  const writeBytes = BigInt(resources.writeBytes()) + BigInt(addedWriteBytes);
  const writeEntries = BigInt(data.getReadWrite().length + promote.length);
  if (
    instructions > U32_MAX_VALUE ||
    writeBytes > U32_MAX_VALUE ||
    instructions > costs.txMaxInstructions ||
    writeBytes > costs.txMaxWriteBytes ||
    writeEntries > costs.txMaxWriteEntries
  ) {
    return null;
  }

  // The network's non-refundable fee is linear in these resources (each part rounded up), so the difference is
  // at most the sum of the rounded-up parts.
  const addedFee =
    costs.feeWriteEntry * BigInt(promote.length) +
    ceilDiv(BigInt(addedWriteBytes) * costs.feeWrite1Kb, BigInt(1024)) +
    ceilDiv(BigInt(addedInstructions) * costs.feeRatePerInstructionsIncrement, BigInt(10000));

  return {
    promoted: promote.length,
    addedInstructions,
    addedWriteBytes,
    addedFee,
    apply: () => {
      // Promoted keys go after the existing read-write keys, so indexes into the read-write list stay valid.
      data.setFootprint(
        data.getReadOnly().filter((key) => !promotedIds.has(keyId(key))),
        [...data.getReadWrite(), ...promote]
      );
      data.setResources(Number(instructions), resources.diskReadBytes(), Number(writeBytes));
    },
  };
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
