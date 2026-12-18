import * as StellarSdk from "@stellar/stellar-sdk";

// When process() retries: once, opt-in (options.retry), and only after a confirmed footprint trap. The first
// transaction was included and failed because its contract call touched a ledger entry outside its footprint, which
// happens when a subscription becomes chargeable between simulation and inclusion, or when the set of subscribers in
// the batch changes. A retry is sent only when a fresh simulation, on a ledger at least as new as the failure, gains
// access the first footprint lacked: a new read, a new write, or a read upgraded to a write (and, when the failure
// names the entry, access to that entry). The number of charged renewals isn't compared: a renewal that falls due and
// then fails still writes its subscription. Everything else (another failure, no diagnostics, an unchanged or
// unrelated footprint, an unknown outcome) isn't retried: the retry would fail the same way for a second fee.

// How long the retry waits for the RPC server to reach the failed transaction's ledger, requests included, and how
// often it asks. Tests shorten them.
export const retryTiming = { catchUpMs: 15_000, pollMs: 1000 };

const FOOTPRINT_ERROR_TEXT = "outside of the footprint";

const mentionsFootprint = (value: StellarSdk.xdr.ScVal, depth = 0): boolean => {
  const kind = value.switch().name;
  if (kind === "scvString") return value.str().toString().includes(FOOTPRINT_ERROR_TEXT);
  if (kind === "scvSymbol") return value.sym().toString().includes(FOOTPRINT_ERROR_TEXT);
  if (kind === "scvVec" && depth < 2) return (value.vec() ?? []).some((item) => mentionsFootprint(item, depth + 1));
  return false;
};

// The diagnostic events of a getTransaction reply: its diagnosticEventsXdr (flat or grouped) and its result metadata.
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
  if (typeof grouped === "object" && grouped !== null) {
    fromList((grouped as Record<string, unknown>).diagnosticEventsXdr);
  }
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

// The contract call's result code of a failed transaction (e.g. "invokeHostFunctionTrapped"), if it has one.
export const invokeResultCode = (resultXdr: unknown): string | undefined => {
  if (typeof resultXdr !== "string") return undefined;
  try {
    const result = StellarSdk.xdr.TransactionResult.fromXDR(resultXdr, "base64").result();
    if (result.switch().name !== "txFailed") return undefined;
    const ops = result.results();
    const op = ops.length === 1 ? ops[0] : undefined;
    if (op?.switch().name !== "opInner" || op.tr().switch().name !== "invokeHostFunction") return undefined;
    return op.tr().invokeHostFunctionResult().switch().name;
  } catch {
    return undefined;
  }
};

export interface FootprintTrap {
  // The failed transaction's ledger: the retry simulates on a ledger at least this new.
  ledger: number;
  // Values the footprint error names besides its message (for example the storage key it couldn't access).
  named: StellarSdk.xdr.ScVal[];
}

// The footprint trap a FAILED getTransaction reply confirms, or the reason it doesn't confirm one.
export const footprintTrapOf = (raw: Record<string, unknown>): FootprintTrap | { notEligible: string } => {
  if (raw.status !== "FAILED") return { notEligible: "the transaction didn't fail" };
  // The reply must name the transaction: a failure reported without its hash proves nothing about the one sent.
  if (typeof raw.txHash !== "string") return { notEligible: "the RPC reply didn't name the failed transaction" };
  const code = invokeResultCode(raw.resultXdr);
  if (code !== "invokeHostFunctionTrapped")
    return { notEligible: `the contract call failed with ${code ?? "an unreadable result"}` };
  const ledger = raw.ledger;
  if (typeof ledger !== "number" || !Number.isSafeInteger(ledger) || ledger <= 0) {
    return { notEligible: "the failed transaction's ledger is unreadable" };
  }
  const events = diagnosticEventsOf(raw);
  if (events.length === 0) return { notEligible: "the RPC server returned no diagnostic events for the failure" };
  const named: StellarSdk.xdr.ScVal[] = [];
  let found = false;
  for (const event of events) {
    try {
      // Only the host's own diagnostic error events count: a contract event can carry any text.
      if (event.event().type().name !== "diagnostic") continue;
      const body = event.event().body().v0();
      const [topic] = body.topics();
      if (topic?.switch().name !== "scvSymbol" || topic.sym().toString() !== "error") continue;
      if (!mentionsFootprint(body.data())) continue;
      found = true;
      const data = body.data();
      const items = data.switch().name === "scvVec" ? (data.vec() ?? []) : [];
      for (const item of items) {
        const kind = item.switch().name;
        if (kind !== "scvString" && kind !== "scvSymbol") named.push(item);
      }
    } catch {
      // An event without a readable body says nothing.
    }
  }
  if (!found) return { notEligible: "the diagnostics don't show an access outside the footprint" };
  return { ledger, named };
};

export type Access = "read" | "write";

// The entries of a footprint and their access mode, keyed by base64 LedgerKey (an XDR value has one encoding, so equal
// keys compare equal).
export const footprintAccess = (
  data: StellarSdk.SorobanDataBuilder | StellarSdk.xdr.SorobanTransactionData
): Map<string, Access> => {
  const built = data instanceof StellarSdk.SorobanDataBuilder ? data.build() : data;
  const footprint = built.resources().footprint();
  const access = new Map<string, Access>();
  for (const key of footprint.readOnly()) access.set(key.toXDR("base64"), "read");
  for (const key of footprint.readWrite()) access.set(key.toXDR("base64"), "write");
  return access;
};

// Whether an entry is the one a named value designates: a contract data entry with that key (in a contract
// the error also names, when it names one), or the account of that address. The host names a contract data entry as
// [message, contract, key]; an error that names only a contract (its instance) designates no entry here, so it isn't
// retried.
const designates = (
  key: StellarSdk.xdr.LedgerKey,
  value: StellarSdk.xdr.ScVal,
  named: StellarSdk.xdr.ScVal[]
): boolean => {
  try {
    if (key.switch().name === "contractData") {
      const data = key.contractData();
      if (data.key().toXDR("base64") !== value.toXDR("base64")) return false;
      const contracts = named.filter(
        (v) => v.switch().name === "scvAddress" && v.address().switch().name === "scAddressTypeContract"
      );
      const contract = StellarSdk.Address.fromScAddress(data.contract()).toString();
      return contracts.length === 0 || contracts.some((v) => StellarSdk.Address.fromScVal(v).toString() === contract);
    }
    if (key.switch().name === "account" && value.switch().name === "scvAddress") {
      const address = StellarSdk.Address.fromScVal(value);
      return address.toString() === StellarSdk.StrKey.encodeEd25519PublicKey(key.account().accountId().ed25519());
    }
  } catch {
    // Not comparable.
  }
  return false;
};

// The access a fresh footprint gains over the first one: entries it newly reads or writes, and entries it upgrades
// from read to write.
const gainedAccess = (first: Map<string, Access>, next: Map<string, Access>): string[] =>
  [...next].filter(([key, mode]) => first.get(key) !== mode && first.get(key) !== "write").map(([key]) => key);

// Whether a fresh simulation would fix the trap: its footprint gains access the first one lacked and, when the error
// named the entry, that gain includes the named entry. The reason otherwise.
export const retryWouldHelp = (
  trap: FootprintTrap,
  first: Map<string, Access>,
  next: Map<string, Access>
): true | { notEligible: string } => {
  const gained = gainedAccess(first, next);
  if (gained.length === 0) return { notEligible: "a fresh simulation's footprint gains no access" };
  if (trap.named.length > 0) {
    const keys = gained.map((key) => StellarSdk.xdr.LedgerKey.fromXDR(key, "base64"));
    if (!trap.named.some((value) => keys.some((key) => designates(key, value, trap.named)))) {
      return { notEligible: "a fresh simulation's footprint gains no access to the entry the failure named" };
    }
  }
  return true;
};
