// The shop desk: what a merchant does with Counterfoil, one action at a time.
// A throwaway testnet account deploys its own copy of the contract and is its
// owner and recorder; a second throwaway account plays the customer.
//
// Works in Node (>= 22) and in the browser: pass in the Stellar SDK module.
// Used by shop.html (web/shop.js). The pure parts are tested in shop.test.mjs.
import { readDeposits, readBookings, audit, depositAddress, hex, unhex, patiently } from "./core.mjs";
import { actor, vals, recordArgs, wasmHashOf, FRIENDBOT } from "./flow.mjs";

/** Refund delay of a desk's contract, in ledgers (about 5 seconds each): about one minute. */
export const SHOP_REFUND_DELAY = 12;
export const LEDGERS_PER_HOUR = 720;
export const STATUS = ["Open", "Partial", "Paid", "Overpaid", "Cancelled"];
const I128_MAX = 2n ** 127n - 1n;

/** "12.5" -> 125000000n (the token's smallest unit). Throws a sentence the form can show. */
export function toStroops(text, decimals = 7) {
  const m = /^(\d*)(?:\.(\d*))?$/.exec(String(text ?? "").trim());
  if (!m || (m[1] === "" && (m[2] ?? "") === "")) throw new Error("Enter an amount like 12.5");
  const frac = m[2] ?? "";
  if (frac.length > decimals) throw new Error(`Use at most ${decimals} decimal places`);
  const v = BigInt(m[1] || "0") * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, "0") || "0");
  if (v <= 0n) throw new Error("The amount must be more than zero");
  if (v > I128_MAX) throw new Error("The amount is too large");
  return v;
}

/**
 * The 32-byte reference stored with an invoice: SHA-256 of the note, as hex.
 * The note itself stays with the merchant; anyone holding it can prove it is
 * the one the invoice was issued for. No note = 32 zero bytes.
 */
export async function referenceOf(note) {
  const text = String(note ?? "").trim();
  if (text === "") return "00".repeat(32);
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))));
}

/** Same rule as `status` in contracts/counterfoil/src/lib.rs. Returns the index into STATUS. */
export function statusOf(inv) {
  if (inv.cancelled) return 4;
  if (inv.paid === 0n) return 0;
  if (inv.paid < inv.amount) return 1;
  return inv.paid === inv.amount ? 2 : 3;
}

/**
 * What booking this transfer will do, by the same rule as `record` in lib.rs:
 * it is credited when its number names an invoice that is not cancelled and
 * asks for this token. Otherwise it is held and can only be sent back.
 */
export function plan(d, invoices) {
  if (d.invoiceId === 0n) return { matched: false, why: "it carries no invoice number" };
  const inv = invoices.get(d.invoiceId);
  if (!inv) return { matched: false, why: `there is no invoice No. ${d.invoiceId}` };
  if (inv.cancelled) return { matched: false, why: `invoice No. ${d.invoiceId} is cancelled` };
  if (inv.token !== d.token) return { matched: false, why: `invoice No. ${d.invoiceId} asks for another token` };
  const after = inv.paid + d.amount;
  return { matched: true, invoiceId: d.invoiceId, left: inv.amount - after, status: statusOf({ ...inv, paid: after }) };
}

const keyOf = (x) => `${x.txHash}:${x.eventIndex}`;

/**
 * Everything the desk shows, computed from what `read()` returned. Pure.
 *
 * `raw` = { invoices[], result (from audit), states (Map "tx:index" -> { refunded, bookedAt }),
 *           totals, held, latestLedger, delay, notes ({ [invoice number]: text }) }
 */
export function deskView(raw) {
  const { result, latestLedger, delay } = raw;
  const byId = new Map(raw.invoices.map((i) => [i.id, i]));
  const inbox = result.pending
    .slice()
    .sort((a, b) => a.ledger - b.ledger || a.eventIndex - b.eventIndex)
    .map((d) => ({ ...d, plan: plan(d, byId) }));
  const invoices = raw.invoices
    .slice()
    .sort((a, b) => (a.id < b.id ? 1 : -1))
    .map((inv) => ({
      ...inv,
      status: statusOf(inv),
      left: inv.amount - inv.paid,
      note: raw.notes?.[String(inv.id)] ?? "",
      payments: result.live.filter((b) => b.matched && b.invoiceId === inv.id),
      waiting: inbox.filter((d) => d.plan.matched && d.invoiceId === inv.id),
    }));
  const loose = result.live
    .filter((b) => !b.matched)
    .map((b) => {
      const s = raw.states.get(keyOf(b)) ?? { refunded: false, bookedAt: b.bookedAtLedger };
      const dueLedger = Number(s.bookedAt) + delay;
      return { ...b, refunded: s.refunded, dueLedger, wait: Math.max(0, dueLedger - latestLedger), ready: !s.refunded && latestLedger >= dueLedger };
    });
  const sum = (list) => list.reduce((n, x) => n + x.amount, 0n);
  return {
    ok: result.ok,
    problems: result.problems,
    invoices,
    inbox,
    loose,
    held: raw.held,
    available: raw.totals.matched - raw.totals.withdrawn,
    withdrawn: raw.totals.withdrawn,
    arrived: sum(inbox),
    toSendBack: sum(loose.filter((b) => !b.refunded)),
    sentBack: raw.totals.refunded,
    entries: result.checked,
    transfers: result.deposits.length,
    head: result.head,
    latestLedger,
    delay,
  };
}

/** Fund a fresh testnet account from friendbot. */
export async function fund(publicKey, fetchFn = fetch) {
  const res = await fetchFn(`${FRIENDBOT}/?addr=${publicKey}`);
  if (!res.ok) throw new Error(`friendbot answered ${res.status}`);
}

/**
 * The merchant's desk on one contract. `cfg` = { rpc, passphrase, contractId }
 * where contractId is the live contract whose Wasm a new shop reuses.
 * `keypair` is the shop's key: owner and recorder of its own copy.
 */
export function desk(sdk, cfg, keypair, { server = new sdk.rpc.Server(cfg.rpc) } = {}) {
  const me = actor(sdk, server, cfg.passphrase, keypair);
  const v = vals(sdk);
  const xlm = sdk.Asset.native().contractId(cfg.passphrase);
  const shop = { contractId: null, startLedger: 0 };
  const call = (method, ...args) => me.call(shop.contractId, method, ...args);
  const get = async (method, ...args) => {
    const r = await me.attempt(call(method, ...args));
    if (!r.ok) throw new Error(r.error);
    return r.value;
  };
  const eventKey = (d) => [v.hash(d.txHash), v.u32(d.eventIndex)];

  return {
    account: me.pk,
    token: xlm,
    get contractId() {
      return shop.contractId;
    },
    get startLedger() {
      return shop.startLedger;
    },

    /** Deploy this shop's own copy of the contract. Returns { contractId, startLedger, hash, wasmHash }. */
    async open(delay = SHOP_REFUND_DELAY) {
      const wasmHash = await wasmHashOf(sdk, server, cfg.contractId);
      const sent = await me.send(
        sdk.Operation.createCustomContract({
          address: sdk.Address.fromString(me.pk),
          wasmHash: unhex(wasmHash),
          constructorArgs: [v.addr(me.pk), v.addr(me.pk), v.u32(delay)],
        }),
      );
      Object.assign(shop, { contractId: sent.value, startLedger: sent.ledger });
      return { ...shop, hash: sent.hash, wasmHash };
    },

    /** Go on with a shop opened earlier in this tab. */
    resume(contractId, startLedger) {
      Object.assign(shop, { contractId, startLedger });
    },

    addressOf: (invoiceId) => depositAddress(sdk, shop.contractId, invoiceId),

    /** Issue an invoice for `amount` (smallest unit) due in `hours`. Returns { id, address, hash, reference }. */
    async issue({ amount, note = "", hours = 24 }) {
      const { sequence } = await patiently(() => server.getLatestLedger());
      const reference = await referenceOf(note);
      const due = sequence + Math.round(hours * LEDGERS_PER_HOUR);
      const sent = await me.send(call("create_invoice", v.addr(xlm), v.i128(amount), v.u32(due), v.hash(reference)));
      return { id: BigInt(sent.value), address: depositAddress(sdk, shop.contractId, sent.value), hash: sent.hash, reference };
    },

    cancel: (invoiceId) => me.send(call("cancel_invoice", v.u64(invoiceId))),
    /** Recorder: book one transfer event exactly as the token contract published it. */
    book: (d) => me.send(call("record", ...recordArgs(sdk, d))),
    withdraw: (amount) => me.send(call("withdraw", v.addr(xlm), v.addr(me.pk), v.i128(amount))),
    /** Send an unmatched deposit back to its sender. The contract refuses until the waiting time is over. */
    sendBack: (b) => me.send(call("refund", ...eventKey(b))),

    /** Read the shop's state from the network and re-check its books. */
    async read(notes = {}) {
      const id = shop.contractId;
      const [dep, bookings, head, count, last, totals, held, delay] = await Promise.all([
        readDeposits(sdk, server, id, shop.startLedger),
        readBookings(sdk, server, id, shop.startLedger),
        get("head"),
        get("count"),
        get("last_invoice"),
        get("totals", v.addr(xlm)),
        me.attempt(me.call(xlm, "balance", v.addr(id))),
        get("refund_delay"),
      ]);
      const invoices = await Promise.all(
        Array.from({ length: Number(last) }, async (_, i) => ({ ...(await get("invoice", v.u64(i + 1))), id: BigInt(i + 1) })),
      );
      const result = await audit(sdk, {
        deposits: dep.deposits,
        bookings,
        onchainHead: hex(head),
        onchainCount: count,
        tokens: [xlm, ...invoices.map((i) => i.token)],
      });
      const states = new Map(
        await Promise.all(
          result.live
            .filter((b) => !b.matched)
            .map(async (b) => {
              const cur = await get("booking", ...eventKey(b));
              return [keyOf(b), { refunded: cur.refunded, bookedAt: Number(cur.booked_at) }];
            }),
        ),
      );
      return { invoices, result, states, totals, held: BigInt(held.ok ? held.value : 0), latestLedger: dep.latestLedger, delay: Number(delay), notes };
    },
  };
}

/** The test customer: a second account that pays with plain token transfers. */
export function customer(sdk, cfg, keypair, { server = new sdk.rpc.Server(cfg.rpc) } = {}) {
  const me = actor(sdk, server, cfg.passphrase, keypair);
  const v = vals(sdk);
  const xlm = sdk.Asset.native().contractId(cfg.passphrase);
  return {
    account: me.pk,
    /** A plain SEP-41 transfer. `to` is an invoice's deposit address, or the bare contract address. */
    pay: (to, amount) => me.send(me.call(xlm, "transfer", v.addr(me.pk), v.addr(to), v.i128(amount))),
  };
}
