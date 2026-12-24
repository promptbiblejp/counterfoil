// node --test tools/
import test from "node:test";
import assert from "node:assert/strict";
import * as sdk from "@stellar/stellar-sdk";
import { audit, chainNext, depositAddress, pageEvents, readBookings, readDeposits, toArchive, withArchive } from "./core.mjs";

const TOKEN = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const CONTRACT = "CDZRVOJQYBXYLTL4UEOSO4SSZCIQWYC4F5QA5HHCZNTXCKM2EZGTRDVY";
const FROM = "GBRERP43SBTZJLUQ7VQNAEZEONZILGJ3PR3GQ7RCCDQ67GKYEBZSUIH7";
const ZERO = "00".repeat(32);

const deposit = (n, amount, invoiceId) => ({
  txHash: n.toString(16).padStart(2, "0").repeat(32),
  eventIndex: 0,
  ledger: 1000 + n,
  token: TOKEN,
  from: FROM,
  amount: BigInt(amount),
  invoiceId: BigInt(invoiceId),
});

/** Honest books for the given deposits. */
async function book(deposits, startSeq = 1n, startHead = ZERO) {
  const bookings = [];
  let head = startHead;
  let seq = startSeq;
  for (const d of deposits) {
    head = await chainNext(sdk, head, d);
    bookings.push({ ...d, seq, head, matched: true });
    seq += 1n;
  }
  return bookings;
}

const run = (deposits, bookings) =>
  audit(sdk, {
    deposits,
    bookings,
    onchainHead: bookings.at(-1)?.head ?? ZERO,
    onchainCount: bookings.at(-1)?.seq ?? 0n,
  });

test("chain step matches the value the contract produced on testnet", async () => {
  // First booking of the deployed contract: 25 XLM to invoice #1.
  const head = await chainNext(sdk, ZERO, {
    txHash: "771e6fef13a26af78f7f3156c86ebc3f2a4f1352304ded76a051369d13d5b50f",
    eventIndex: 0,
    ledger: 6248275,
    token: TOKEN,
    from: FROM,
    amount: 250000000n,
    invoiceId: 1n,
  });
  assert.equal(head, "71d1bbc31f48b362a24767ca5819616225ecf83b1fa1622cf9b2a7cab666bac6");
});

test("honest books match", async () => {
  const deposits = [deposit(1, 500, 1), deposit(2, 300, 2)];
  const r = await run(deposits, await book(deposits));
  assert.equal(r.ok, true);
  assert.equal(r.fromGenesis, true);
  assert.equal(r.pending.length, 0);
});

test("unbooked deposits are pending, not a problem", async () => {
  const deposits = [deposit(1, 500, 1), deposit(2, 300, 2)];
  const r = await run(deposits, await book(deposits.slice(0, 1)));
  assert.equal(r.ok, true);
  assert.deepEqual(r.pending, [deposits[1]]);
});

test("booking a payment to the wrong invoice is caught", async () => {
  const deposits = [deposit(1, 500, 1)];
  const lie = [{ ...deposits[0], invoiceId: 2n }];
  const r = await run(deposits, await book(lie));
  assert.equal(r.ok, false);
  assert.match(r.problems.join("\n"), /invoiceId is 2 in the books but 1 in the transfer event/);
});

test("booking a wrong amount or sender is caught", async () => {
  const deposits = [deposit(1, 500, 1)];
  const other = "GCY4BNPZZYESYMH4DPJAZCOIDEHHBL4OLFLBSBCLXEXM57II2V45FU3V";
  let r = await run(deposits, await book([{ ...deposits[0], amount: 400n }]));
  assert.match(r.problems.join("\n"), /amount is 400 in the books but 500/);
  r = await run(deposits, await book([{ ...deposits[0], from: other }]));
  assert.match(r.problems.join("\n"), /from is /);
});

test("booking an event that does not exist is caught", async () => {
  const r = await run([], await book([deposit(9, 500, 1)]));
  assert.equal(r.ok, false);
  assert.match(r.problems[0], /no transfer event/);
});

test("a broken hash chain is caught", async () => {
  const deposits = [deposit(1, 500, 1), deposit(2, 300, 2)];
  const bookings = await book(deposits);
  bookings[0].head = "ff".repeat(32);
  const r = await run(deposits, bookings);
  assert.equal(r.ok, false);
  assert.match(r.problems.join("\n"), /hash chain does not link/);
});

test("a contract head that differs from the events is caught", async () => {
  const deposits = [deposit(1, 500, 1)];
  const bookings = await book(deposits);
  const r = await audit(sdk, { deposits, bookings, onchainHead: "ee".repeat(32), onchainCount: 1n });
  assert.equal(r.ok, false);
});

test("a window that starts after the first booking still links", async () => {
  const deposits = [deposit(1, 500, 1), deposit(2, 300, 2), deposit(3, 100, 1)];
  const bookings = (await book(deposits)).slice(1);
  const r = await run(deposits.slice(1), bookings);
  assert.equal(r.ok, true);
  assert.equal(r.fromGenesis, false);
});

test("deposit address is the muxed contract address", () => {
  assert.equal(depositAddress(sdk, CONTRACT, 1n), "WDZRVOJQYBXYLTL4UEOSO4SSZCIQWYC4F5QA5HHCZNTXCKM2EZGTQAAAAAAAAAAAAF4LS");
  assert.equal(depositAddress(sdk, CONTRACT, 2), "WDZRVOJQYBXYLTL4UEOSO4SSZCIQWYC4F5QA5HHCZNTXCKM2EZGTQAAAAAAAAAAAAINYS");
});

test("events the RPC dropped are replayed from the archive", async () => {
  const deposits = [deposit(1, 500, 1), deposit(2, 300, 2), deposit(3, 100, 1)];
  const bookings = await book(deposits);
  const archive = JSON.parse(JSON.stringify(toArchive(CONTRACT, deposits.slice(0, 2), bookings.slice(0, 2))));
  // The RPC only has the newest deposit and booking left.
  const merged = withArchive(CONTRACT, { deposits: deposits.slice(2), bookings: bookings.slice(2) }, archive);
  assert.deepEqual(merged.archived, { deposits: 2, bookings: 2 });
  const r = await run(merged.deposits, merged.bookings);
  assert.equal(r.ok, true);
  assert.equal(r.fromGenesis, true);
  assert.equal(r.checked, 3);
});

test("an event the RPC still has wins over its archived copy", async () => {
  const deposits = [deposit(1, 500, 1)];
  const bookings = await book(deposits);
  const archive = JSON.parse(JSON.stringify(toArchive(CONTRACT, [{ ...deposits[0], amount: 999n }], bookings)));
  const merged = withArchive(CONTRACT, { deposits, bookings }, archive);
  assert.deepEqual(merged.archived, { deposits: 0, bookings: 0 });
  assert.equal(merged.deposits[0].amount, 500n);
});

test("a tampered archive does not pass", async () => {
  const deposits = [deposit(1, 500, 1), deposit(2, 300, 2)];
  const bookings = await book(deposits);
  const archive = JSON.parse(JSON.stringify(toArchive(CONTRACT, deposits, bookings)));
  archive.bookings[0].amount = "9999";
  archive.deposits[0].amount = "9999";
  const merged = withArchive(CONTRACT, { deposits: [], bookings: [] }, archive);
  const r = await audit(sdk, { ...merged, onchainHead: bookings[1].head, onchainCount: 2n });
  assert.equal(r.ok, false);
  assert.match(r.problems.join("\n"), /hash chain does not link/);
});

test("an archive for another contract is ignored", async () => {
  const deposits = [deposit(1, 500, 1)];
  const archive = JSON.parse(JSON.stringify(toArchive(TOKEN, deposits, await book(deposits))));
  const merged = withArchive(CONTRACT, { deposits: [], bookings: [] }, archive);
  assert.equal(merged.bookings.length, 0);
});

/** A getEvents stand-in that, like the public RPC, scans only `span` ledgers per call. */
function windowedRpc(events, { span, latestLedger }) {
  const toid = (ledger) => `${(BigInt(ledger) << 32n).toString().padStart(19, "0")}-4294967295`;
  const calls = [];
  return {
    calls,
    async getEvents(req) {
      calls.push(req);
      const from = req.cursor ? Number(BigInt(req.cursor.split("-")[0]) >> 32n) + 1 : req.startLedger;
      const to = Math.min(from + span - 1, latestLedger);
      const hit = events.filter((e) => e.ledger >= from && e.ledger <= to).slice(0, req.limit);
      return { events: hit, cursor: toid(Math.max(to, from - 1)), latestLedger };
    },
  };
}

test("events far from the start are found although the RPC scans a bounded span per call", async () => {
  // The first call covers ledgers 1000..10999 and is empty; the payment is at 45000.
  const rpc = windowedRpc([{ ledger: 45000, id: "a" }, { ledger: 45001, id: "b" }], { span: 10000, latestLedger: 52000 });
  const { events, latestLedger } = await pageEvents(rpc, 1000, []);
  assert.deepEqual(events.map((e) => e.id), ["a", "b"]);
  assert.equal(latestLedger, 52000);
  assert.ok(rpc.calls.length >= 5, "followed the cursor across empty pages");
});

test("paging stops at the tip instead of asking forever", async () => {
  const rpc = windowedRpc([], { span: 10000, latestLedger: 25000 });
  const { events } = await pageEvents(rpc, 1000, []);
  assert.equal(events.length, 0);
  assert.ok(rpc.calls.length <= 4);
});

test("empty books on an untouched contract match", async () => {
  const r = await audit(sdk, { deposits: [], bookings: [], onchainHead: ZERO, onchainCount: 0n });
  assert.equal(r.ok, true);
  assert.equal(r.checked, 0);
  assert.equal(r.fromGenesis, false);
});

test("bookings on-chain with no events to replay is a problem, not a pass", async () => {
  const r = await audit(sdk, { deposits: [], bookings: [], onchainHead: "aa".repeat(32), onchainCount: 3n });
  assert.equal(r.ok, false);
  assert.match(r.problems[0], /outside the RPC retention window/);
});

test("a wrong ledger or token in the books is caught", async () => {
  const deposits = [deposit(1, 500, 1)];
  let r = await run(deposits, await book([{ ...deposits[0], ledger: 999 }]));
  assert.match(r.problems.join("\n"), /ledger is 999 in the books but 1001/);
  r = await run(deposits, await book([{ ...deposits[0], token: CONTRACT }]));
  assert.match(r.problems.join("\n"), /token is /);
});

test("a contract count that differs from the events is caught", async () => {
  const deposits = [deposit(1, 500, 1)];
  const bookings = await book(deposits);
  const r = await audit(sdk, { deposits, bookings, onchainHead: bookings[0].head, onchainCount: 2n });
  assert.equal(r.ok, false);
  assert.match(r.problems.join("\n"), /count differs/);
});

test("a backed booking under a made-up transfer is caught and the real deposit stays pending", async () => {
  // The lie the contract cannot see: the money arrived, the booking points elsewhere.
  const real = deposit(1, 500, 1);
  const r = await run([real], await book([{ ...real, txHash: "cd".repeat(32) }]));
  assert.equal(r.ok, false);
  assert.match(r.problems[0], /no transfer event cdcd/);
  assert.deepEqual(r.pending, [real]);
});

test("every field of a booking changes the chain step", async () => {
  const base = deposit(1, 500, 1);
  const head = await chainNext(sdk, ZERO, base);
  const other = "GCY4BNPZZYESYMH4DPJAZCOIDEHHBL4OLFLBSBCLXEXM57II2V45FU3V";
  const changes = [{ txHash: "02".repeat(32) }, { eventIndex: 1 }, { ledger: 1002 }, { amount: 501n }, { invoiceId: 2n }, { token: CONTRACT }, { from: other }];
  const heads = await Promise.all(changes.map((c) => chainNext(sdk, ZERO, { ...base, ...c })));
  assert.equal(new Set([head, ...heads]).size, changes.length + 1);
  assert.notEqual(await chainNext(sdk, "11".repeat(32), base), head, "the previous head");
});

test("each invoice number gives its own W address", () => {
  const all = Array.from({ length: 200 }, (_, i) => depositAddress(sdk, CONTRACT, i + 1));
  assert.equal(new Set(all).size, 200);
  assert.ok(all.every((a) => a.startsWith("W") && a.length === 69));
  assert.equal(depositAddress(sdk, CONTRACT, 2n ** 64n - 1n).length, 69);
});

test("an archive round-trips big numbers through JSON", async () => {
  const d = [{ ...deposit(1, 0, 1), amount: 2n ** 100n, invoiceId: 2n ** 63n }];
  const archive = JSON.parse(JSON.stringify(toArchive(CONTRACT, d, await book(d))));
  assert.equal(typeof archive.deposits[0].amount, "string");
  const merged = withArchive(CONTRACT, { deposits: [], bookings: [] }, archive);
  assert.equal(merged.deposits[0].amount, 2n ** 100n);
  assert.equal(merged.bookings[0].invoiceId, 2n ** 63n);
  assert.equal(merged.bookings[0].seq, 1n);
});

test("an event on a window border is returned once", async () => {
  // Windows are read in parallel; ledger 11000 is the first ledger of the second one.
  const events = [10999, 11000, 11001, 21000, 30999].map((ledger) => ({ ledger, id: `e${ledger}` }));
  const rpc = windowedRpc(events, { span: 10000, latestLedger: 41000 });
  const got = await pageEvents(rpc, 1000, []);
  assert.deepEqual(got.events.map((e) => e.id).sort(), events.map((e) => e.id).sort());
});

/** One RPC event as getEvents returns it. */
const rpcEvent = (n, contractId, topic, value) => ({
  id: `${String(n).padStart(19, "0")}-${n}`,
  txHash: n.toString(16).padStart(2, "0").repeat(32),
  ledger: 7000 + n,
  ledgerClosedAt: "2026-12-24T00:00:00Z",
  contractId,
  topic,
  value,
});
const onePage = (events) => ({ getEvents: async () => ({ events, latestLedger: 8000 }) });
const symbol = (s) => sdk.xdr.ScVal.scvSymbol(s);
const address = (a) => sdk.Address.fromString(a).toScVal();

test("a plain transfer and a muxed transfer are both read as deposits", async () => {
  const topic = [symbol("transfer"), address(FROM), address(CONTRACT)];
  const plain = sdk.nativeToScVal(70n, { type: "i128" });
  const muxed = sdk.nativeToScVal({ amount: 500n, to_muxed_id: 8n }, { type: { amount: ["symbol", "i128"], to_muxed_id: ["symbol", "u64"] } });
  const server = onePage([rpcEvent(1, TOKEN, topic, plain), rpcEvent(2, TOKEN, topic, muxed)]);
  const { deposits, latestLedger } = await readDeposits(sdk, server, CONTRACT, 7000);
  assert.equal(latestLedger, 8000);
  assert.deepEqual(
    deposits.map((d) => [d.amount, d.invoiceId, d.eventIndex, d.from, d.token, d.ledger]),
    [
      [70n, 0n, 1, FROM, TOKEN, 7001],
      [500n, 8n, 2, FROM, TOKEN, 7002],
    ],
  );
});

test("booked events are decoded and put in sequence order", async () => {
  const booked = (seq, invoice) =>
    sdk.nativeToScVal(
      { seq: BigInt(seq), tx_hash: Buffer.from("ab".repeat(32), "hex"), event_index: 0, ledger: 7000, token: TOKEN, from: FROM, amount: 5n, matched: true, head: Buffer.from("cd".repeat(32), "hex") },
      { type: { seq: ["symbol", "u64"], tx_hash: ["symbol", "bytes"], event_index: ["symbol", "u32"], ledger: ["symbol", "u32"], token: ["symbol", "address"], from: ["symbol", "address"], amount: ["symbol", "i128"], matched: ["symbol"], head: ["symbol", "bytes"] } },
    );
  const topic = (invoice) => [symbol("booked"), sdk.nativeToScVal(BigInt(invoice), { type: "u64" })];
  const server = onePage([rpcEvent(2, CONTRACT, topic(4), booked(2, 4)), rpcEvent(1, CONTRACT, topic(3), booked(1, 3))]);
  const rows = await readBookings(sdk, server, CONTRACT, 7000);
  assert.deepEqual(rows.map((b) => [b.seq, b.invoiceId]), [[1n, 3n], [2n, 4n]]);
  assert.equal(rows[0].txHash, "ab".repeat(32));
  assert.equal(rows[0].head, "cd".repeat(32));
  assert.equal(rows[0].amount, 5n);
});
