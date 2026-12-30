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

/**
 * Chain step for a strike-out (the owner's `void`). Must stay identical to
 * `chain_void()` in lib.rs:
 *   SHA-256( prev | "void" | tx_hash | event_index u32 | booking_seq u64 )
 */
export async function chainVoid(prevHex, e) {
  const parts = [unhex(prevHex), new TextEncoder().encode("void"), unhex(e.txHash), be(e.eventIndex, 4), be(e.bookingSeq, 8)];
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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * True for an answer that means "ask again in a moment": the public RPC's load
 * limit (-32001 "request exceeded processing limit threshold"), its full
 * simulation queue (-32004 "preflight queue full; retry later"), HTTP 429/5xx,
 * or a dropped connection. Anything else is a real error.
 */
export function isBusy(e) {
  const code = e?.code ?? e?.response?.status ?? e?.status;
  if (code === -32001 || code === -32004 || code === 429 || (code >= 502 && code <= 504)) return true;
  return /processing limit|queue full|retry later|rate limit|too many requests|fetch failed|network ?error|failed to fetch|socket hang up|ECONNRESET|ETIMEDOUT|timed? ?out/i.test(String(e?.message ?? e ?? ""));
}

/** Run `fn`; when the RPC is busy, wait (400 ms, doubling) and ask again, up to `tries` times. */
export async function patiently(fn, { tries = 6, wait = 400, sleepFn = sleep } = {}) {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i >= tries || !isBusy(e)) throw e;
      await sleepFn(wait * 2 ** (i - 1));
    }
  }
}

/**
 * All events matching `filters` from `startLedger` to the tip.
 *
 * One getEvents call scans a bounded span of ledgers (about 10,000 on the
 * public testnet RPC) and can come back empty with a cursor that only says
 * where to go on. A short or empty page therefore does not mean "no more":
 * keep following the cursor until it reaches the latest ledger or stops moving.
 *
 * The public RPC refuses requests when it is busy, so every call is retried
 * and only a few stretches are read at the same time.
 */
export async function pageEvents(server, startLedger, filters, { span = 10000, parallel = 3, retry } = {}) {
  // Follow the cursor from `from` until it has covered every ledger below `until`.
  const scan = async (from, until) => {
    const events = [];
    let req = { startLedger: from, filters, limit: 200 };
    for (;;) {
      const res = await patiently(() => server.getEvents(req), retry);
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
 * One `transfer` event as a deposit, or null when it does not have the shape a
 * token publishes. Any contract can publish an event with these topics, so a
 * malformed one must never stop the reader.
 */
export function parseDeposit(sdk, ev) {
  try {
    const data = sdk.scValToNative(ev.value);
    // Plain transfer: data is the amount. Muxed destination: {amount, to_muxed_id}.
    const muxed = typeof data === "object" && data !== null && "amount" in data;
    const amount = muxed ? data.amount : data;
    const id = muxed ? data.to_muxed_id : undefined;
    const from = sdk.scValToNative(ev.topic[1]);
    if (typeof amount !== "bigint" || amount <= 0n) return null;
    if (typeof from !== "string" || !/^[GC][A-Z2-7]{55}$/.test(from)) return null;
    if (id != null && typeof id !== "bigint" && !Number.isSafeInteger(id)) return null;
    const invoiceId = id == null ? 0n : BigInt(id);
    if (invoiceId < 0n || invoiceId > 0xffff_ffff_ffff_ffffn) return null;
    return {
      txHash: ev.txHash,
      eventIndex: indexOf(ev.id),
      ledger: ev.ledger,
      closedAt: ev.ledgerClosedAt,
      token: String(ev.contractId),
      from,
      amount,
      invoiceId,
    };
  } catch {
    return null;
  }
}

/**
 * Every token `transfer` event whose destination is the contract, from
 * `startLedger` on. These are emitted by the token contracts, not by
 * Counterfoil, so they are the independent source of truth.
 *
 * `malformed` counts events with these topics that no token would publish.
 * Which contracts count as tokens is decided later, in `audit`.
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
  const deposits = events.map((ev) => parseDeposit(sdk, ev)).filter(Boolean);
  return { deposits, latestLedger, malformed: events.length - deposits.length };
}

/**
 * Counterfoil's own chain entries from `startLedger` on, oldest first: the
 * `booked` events and the `voided` events (a booking the owner struck out).
 * A strike-out has `kind: "void"` and names the booking by `bookingSeq`.
 */
export async function readBookings(sdk, server, contractId, startLedger) {
  const booked = sym(sdk, "booked");
  const voided = sym(sdk, "voided");
  const filters = [
    { type: "contract", contractIds: [contractId], topics: [[booked, "*"]] },
    { type: "contract", contractIds: [contractId], topics: [[voided, "*"]] },
  ];
  const { events } = await pageEvents(server, startLedger, filters);
  return events
    .map((ev) => {
      const d = sdk.scValToNative(ev.value);
      if (ev.topic[0].toXDR("base64") === voided) {
        return {
          kind: "void",
          seq: BigInt(d.seq),
          bookingSeq: BigInt(d.booking_seq),
          txHash: hex(d.tx_hash),
          eventIndex: Number(d.event_index),
          invoiceId: BigInt(sdk.scValToNative(ev.topic[1])),
          head: hex(d.head),
          bookedInTx: ev.txHash,
          bookedAtLedger: ev.ledger,
        };
      }
      return {
        kind: "booking",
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
    .map((b) => ({
      ...b,
      seq: BigInt(b.seq),
      invoiceId: BigInt(b.invoiceId),
      ...(b.kind === "void" ? { bookingSeq: BigInt(b.bookingSeq) } : { amount: BigInt(b.amount) }),
      archived: true,
    }));
  return {
    deposits: [...oldDeposits, ...live.deposits].sort((a, b) => a.ledger - b.ledger || a.eventIndex - b.eventIndex),
    bookings: [...oldBookings, ...live.bookings].sort((a, b) => (a.seq < b.seq ? -1 : 1)),
    archived: { deposits: oldDeposits.length, bookings: oldBookings.length },
  };
}

/**
 * Replay the public record and compare it with the contract's books.
 *
 * `bookings` are the chain entries in order: bookings and strike-outs. A
 * booking the owner struck out no longer counts: it is not compared with the
 * transfer event, and its deposit is waiting to be booked again.
 *
 * Anyone can deploy a contract that publishes "transfer" events to this
 * address. With `tokens` (the tokens the invoices ask for) such events are set
 * aside as `foreign` instead of counting as deposits: a transfer counts when
 * its token is one of `tokens` or is named by a booking in the chain.
 *
 * Returns { ok, problems[], pending[], foreign[], checked, head, live[], struck[] }:
 * `live` are the bookings that count, `struck` the ones that were struck out.
 */
export async function audit(sdk, { deposits: transfers, bookings, onchainHead, onchainCount, tokens }) {
  const problems = [];
  const known = tokens ? new Set([...tokens, ...bookings.filter((e) => e.kind !== "void").map((b) => b.token)]) : null;
  const deposits = known ? transfers.filter((d) => known.has(d.token)) : transfers;
  const foreign = known ? transfers.filter((d) => !known.has(d.token)) : [];
  const real = new Map(deposits.map((d) => [keyOf(d), d]));
  const isVoid = (e) => e.kind === "void";
  const bySeq = new Map(bookings.filter((e) => !isVoid(e)).map((b) => [String(b.seq), b]));
  // Which bookings were struck out, and by which entry.
  const struckBy = new Map();
  for (const v of bookings.filter(isVoid)) {
    const b = bySeq.get(String(v.bookingSeq));
    if (b && keyOf(b) !== keyOf(v)) problems.push(`entry #${v.seq}: strikes out booking #${v.bookingSeq}, but that booking is for another transfer`);
    else struckBy.set(String(v.bookingSeq), v);
  }

  const booked = new Set();
  const live = [];
  const struck = [];
  let prev = null;
  for (const b of bookings) {
    if (prev === null && b.seq === 1n) prev = "00".repeat(32);
    if (prev !== null) {
      const want = isVoid(b) ? await chainVoid(prev, b) : await chainNext(sdk, prev, b);
      if (want !== b.head) problems.push(`${isVoid(b) ? "entry" : "booking"} #${b.seq}: hash chain does not link`);
    }
    prev = b.head;
    if (isVoid(b)) continue;
    const by = struckBy.get(String(b.seq));
    if (by) {
      struck.push({ ...b, struckBySeq: by.seq, struckInTx: by.bookedInTx });
      continue;
    }
    if (booked.has(keyOf(b))) problems.push(`booking #${b.seq}: transfer ${keyOf(b)} is booked twice`);
    booked.add(keyOf(b));
    live.push(b);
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
    foreign,
    deposits,
    checked: bookings.length,
    fromGenesis,
    head: onchainHead,
    live,
    struck,
  };
}
