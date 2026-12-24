// Shared logic for the recorder, the verifier and the web page.
// Works in Node (>= 22) and in the browser: pass in the Stellar SDK module.

export const TESTNET = {
  rpc: "https://soroban-testnet.stellar.org",
  passphrase: "Test SDF Network ; September 2015",
};

const hex = (u8) => Array.from(u8, (b) => b.toString(16).padStart(2, "0")).join("");
const unhex = (h) => Uint8Array.from(h.match(/../g) ?? [], (x) => parseInt(x, 16));
export { hex, unhex };

function be(value, bytes) {
  // Big-endian two's complement, like Rust's to_be_bytes().
  let v = BigInt.asUintN(bytes * 8, BigInt(value));
  const out = new Uint8Array(bytes);
  for (let i = bytes - 1; i >= 0; i--) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}

/**
 * One step of the booking hash chain. Must stay identical to `chain()` in
 * contracts/counterfoil/src/lib.rs:
 *   SHA-256( prev | tx_hash | event_index u32 | ledger u32 | invoice_id u64
 *            | amount i128 | XDR(token) | XDR(from) )
 */
export async function chainNext(sdk, prevHex, e) {
  const parts = [
    unhex(prevHex),
    unhex(e.txHash),
    be(e.eventIndex, 4),
    be(e.ledger, 4),
    be(e.invoiceId, 8),
    be(e.amount, 16),
    new Uint8Array(sdk.Address.fromString(e.token).toScVal().toXDR()),
    new Uint8Array(sdk.Address.fromString(e.from).toScVal().toXDR()),
  ];
  const buf = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    buf.set(p, o);
    o += p.length;
  }
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", buf)));
}

/** Deposit address of an invoice: the contract address muxed with the invoice number. */
export function depositAddress(sdk, contractId, invoiceId) {
  return sdk.encodeMuxedContractAddress(contractId, String(invoiceId));
}

const sym = (sdk, s) => sdk.xdr.ScVal.scvSymbol(s).toXDR("base64");

/** Position of an event inside its transaction, from the RPC event id "<toid>-<index>". */
const indexOf = (id) => Number(id.split("-")[1]);

/** Ledger a getEvents cursor ("<toid>-<index>") points at. */
const cursorLedger = (cursor) => Number(BigInt(cursor.split("-")[0]) >> 32n);

/**
 * All events matching `filters` from `startLedger` to the tip.
 *
 * One getEvents call scans a bounded span of ledgers (about 10,000 on the
 * public testnet RPC) and can come back empty with a cursor that only says
 * where to go on. A short or empty page therefore does not mean "no more":
 * keep following the cursor until it reaches the latest ledger or stops moving.
 */
export async function pageEvents(server, startLedger, filters, { span = 10000, parallel = 6 } = {}) {
  // Follow the cursor from `from` until it has covered every ledger below `until`.
  const scan = async (from, until) => {
    const events = [];
    let req = { startLedger: from, filters, limit: 200 };
    for (;;) {
      const res = await server.getEvents(req);
      events.push(...res.events);
      const covered = res.cursor ? cursorLedger(res.cursor) >= Math.min(until - 1, res.latestLedger) : true;
      if (!res.cursor || res.cursor === req.cursor || (res.events.length < 200 && covered)) {
        return { events: events.filter((e) => e.ledger < until), latestLedger: res.latestLedger };
      }
      req = { cursor: res.cursor, filters, limit: 200 };
    }
  };

  // The first stretch also tells us where the tip is; the rest are read a few at a time.
  const first = await scan(startLedger, startLedger + span);
  const starts = [];
  for (let s = startLedger + span; s <= first.latestLedger; s += span) starts.push(s);
  const parts = [first];
  let next = 0;
  const worker = async () => {
    while (next < starts.length) {
      const i = next++;
      const last = i === starts.length - 1;
      parts[i + 1] = await scan(starts[i], last ? Infinity : starts[i] + span);
    }
  };
  await Promise.all(Array.from({ length: Math.min(parallel, starts.length) }, worker));

  const seen = new Set();
  const events = parts
    .flatMap((p) => p.events)
    .filter((e) => (seen.has(e.id) ? false : (seen.add(e.id), true)));
  return { events, latestLedger: Math.max(...parts.map((p) => p.latestLedger)) };
}

/**
 * Every token `transfer` event whose destination is the contract, from
 * `startLedger` on. These are emitted by the token contracts, not by
 * Counterfoil, so they are the independent source of truth.
 */
export async function readDeposits(sdk, server, contractId, startLedger) {
  const to = sdk.Address.fromString(contractId).toScVal().toXDR("base64");
  const t = sym(sdk, "transfer");
  // SEP-41 tokens publish 3 topics, the Stellar Asset Contract adds a 4th (the asset).
  const filters = [
    { type: "contract", topics: [[t, "*", to]] },
    { type: "contract", topics: [[t, "*", to, "*"]] },
  ];
  const { events, latestLedger } = await pageEvents(server, startLedger, filters);
  const deposits = events.map((ev) => {
    const data = sdk.scValToNative(ev.value);
    // Plain transfer: data is the amount. Muxed destination: {amount, to_muxed_id}.
    const muxed = typeof data === "object" && data !== null && "amount" in data;
    return {
      txHash: ev.txHash,
      eventIndex: indexOf(ev.id),
      ledger: ev.ledger,
      closedAt: ev.ledgerClosedAt,
      token: String(ev.contractId),
      from: sdk.scValToNative(ev.topic[1]),
      amount: BigInt(muxed ? data.amount : data),
      invoiceId: muxed && data.to_muxed_id != null ? BigInt(data.to_muxed_id) : 0n,
    };
  });
  return { deposits, latestLedger };
}

/** Counterfoil's own `booked` events from `startLedger` on, oldest first. */
export async function readBookings(sdk, server, contractId, startLedger) {
  const filters = [
    { type: "contract", contractIds: [contractId], topics: [[sym(sdk, "booked"), "*"]] },
  ];
  const { events } = await pageEvents(server, startLedger, filters);
  return events
    .map((ev) => {
      const d = sdk.scValToNative(ev.value);
      return {
        seq: BigInt(d.seq),
        txHash: hex(d.tx_hash),
        eventIndex: Number(d.event_index),
        ledger: Number(d.ledger),
        token: d.token,
        from: d.from,
        amount: BigInt(d.amount),
        invoiceId: BigInt(sdk.scValToNative(ev.topic[1])),
        matched: d.matched,
        head: hex(d.head),
        bookedInTx: ev.txHash,
        bookedAtLedger: ev.ledger,
      };
    })
    .sort((a, b) => (a.seq < b.seq ? -1 : 1));
}

const keyOf = (x) => `${x.txHash}:${x.eventIndex}`;

/**
 * The public RPC only keeps about seven days of events. `archive.json` is a
 * saved copy of older ones, so the replay can still start at the first booking.
 * JSON has no big integers, so those fields are stored as strings.
 */
export function toArchive(contractId, deposits, bookings) {
  const plain = (row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, typeof v === "bigint" ? v.toString() : v]));
  return { contractId, deposits: deposits.map(plain), bookings: bookings.map(plain) };
}

/**
 * Add archived events the RPC no longer returns. An event the RPC still has
 * always wins over its archived copy. Returns the merged lists and how many
 * rows came from the archive only.
 */
export function withArchive(contractId, live, archive) {
  const none = { deposits: live.deposits, bookings: live.bookings, archived: { deposits: 0, bookings: 0 } };
  if (!archive || archive.contractId !== contractId) return none;
  const haveDeposit = new Set(live.deposits.map(keyOf));
  const haveBooking = new Set(live.bookings.map((b) => String(b.seq)));
  const oldDeposits = (archive.deposits ?? [])
    .filter((d) => !haveDeposit.has(keyOf(d)))
    .map((d) => ({ ...d, amount: BigInt(d.amount), invoiceId: BigInt(d.invoiceId), archived: true }));
  const oldBookings = (archive.bookings ?? [])
    .filter((b) => !haveBooking.has(String(b.seq)))
    .map((b) => ({ ...b, seq: BigInt(b.seq), amount: BigInt(b.amount), invoiceId: BigInt(b.invoiceId), archived: true }));
  return {
    deposits: [...oldDeposits, ...live.deposits].sort((a, b) => a.ledger - b.ledger || a.eventIndex - b.eventIndex),
    bookings: [...oldBookings, ...live.bookings].sort((a, b) => (a.seq < b.seq ? -1 : 1)),
    archived: { deposits: oldDeposits.length, bookings: oldBookings.length },
  };
}

/**
 * Replay the public record and compare it with the contract's books.
 * Returns { ok, problems[], pending[], checked, head }.
 */
export async function audit(sdk, { deposits, bookings, onchainHead, onchainCount }) {
  const problems = [];
  const real = new Map(deposits.map((d) => [keyOf(d), d]));
  const booked = new Set();
  let prev = null;
  for (const b of bookings) {
    booked.add(keyOf(b));
    const d = real.get(keyOf(b));
    if (!d) {
      problems.push(`booking #${b.seq}: no transfer event ${keyOf(b)} to this contract`);
    } else {
      for (const f of ["ledger", "token", "from", "amount", "invoiceId"]) {
        if (String(d[f]) !== String(b[f])) {
          problems.push(`booking #${b.seq}: ${f} is ${b[f]} in the books but ${d[f]} in the transfer event`);
        }
      }
    }
    if (prev === null && b.seq === 1n) prev = "00".repeat(32);
    if (prev !== null) {
      const want = await chainNext(sdk, prev, b);
      if (want !== b.head) problems.push(`booking #${b.seq}: hash chain does not link`);
    }
    prev = b.head;
  }
  const last = bookings.at(-1);
  if (last) {
    if (last.head !== onchainHead) problems.push("contract head differs from the last booking event");
    if (last.seq !== BigInt(onchainCount)) problems.push("contract count differs from the last booking event");
  } else if (BigInt(onchainCount) !== 0n) {
    problems.push("bookings exist on-chain but their events are outside the RPC retention window");
  }
  const fromGenesis = bookings.length > 0 && bookings[0].seq === 1n;
  const pending = deposits.filter((d) => !booked.has(keyOf(d)));
  return {
    ok: problems.length === 0,
    problems,
    pending,
    checked: bookings.length,
    fromGenesis,
    head: onchainHead,
  };
}
