// node --test tools/
import test from "node:test";
import assert from "node:assert/strict";
import * as sdk from "@stellar/stellar-sdk";
import { audit, chainNext, chainVoid, depositAddress, isBusy, pageEvents, parseDeposit, patiently, readBookings, readDeposits, toArchive, withArchive } from "./core.mjs";

const TOKEN = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const CONTRACT = "CCXF7YUUCV3V7DURO7HDNPXW5HZO6X7Y2M2CUDMXDIHDCZOGDV2CNEKT";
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
  // First booking of the live contract CCXF7YUU…NEKT: 25 XLM to invoice #1.
  const head = await chainNext(sdk, ZERO, {
    txHash: "21fb7e56aab5839716477ff1495d549e36942ea057a4e379c5a9160bded2130d",
    eventIndex: 0,
    ledger: 6512819,
    token: TOKEN,
    from: FROM,
    amount: 250000000n,
    invoiceId: 1n,
  });
  assert.equal(head, "9847e35af1d72bf1ea5e6dcc15caa31f34e0cd7f7e869aaf77683dbdcb6f8a6a");
});

test("strike-out step matches the value the contract produced on testnet", async () => {
  // Entry #12 of the live contract: the owner strikes out booking #11, which
  // named the recorder as sender of a 3 XLM deposit. The head before it is #11's.
  const struck = { txHash: "fc595cd464ae91afa8d2f387d952085cfbd0346dd1eb44a972dc5f3a232efd13", eventIndex: 0, bookingSeq: 11n };
  const head = await chainVoid("13a369db46845f162c5a3ec86f08a7e7503010ec3863b45360e2e3fb4e8bd139", struck);
  assert.equal(head, "409b0260aefda80c3e2b4ec3a6e572b6cbce89d6ba2804829a042371a61ff2d2");
  // And the booking that put it right, entry #13, links on from there.
  const again = await chainNext(sdk, head, { ...struck, ledger: 6512862, token: TOKEN, from: FROM, amount: 30000000n, invoiceId: 999n });
  assert.equal(again, "e68944a11dc5c93772f39f1b9fd29e316fa61cb65d0bebf0952bc21072f4ceb6");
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
  assert.equal(depositAddress(sdk, CONTRACT, 1n), "WCXF7YUUCV3V7DURO7HDNPXW5HZO6X7Y2M2CUDMXDIHDCZOGDV2CMAAAAAAAAAAAAF6KE");
  assert.equal(depositAddress(sdk, CONTRACT, 2), "WCXF7YUUCV3V7DURO7HDNPXW5HZO6X7Y2M2CUDMXDIHDCZOGDV2CMAAAAAAAAAAAAIPZE");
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

// ---- a busy RPC ----

const busy = () => Object.assign(new Error("[-32001] request exceeded processing limit threshold"), { code: -32001 });
const noWait = { sleepFn: async () => {} };

test("the RPC's load limit and dropped connections mean: ask again", () => {
  assert.equal(isBusy(busy()), true);
  assert.equal(isBusy({ code: -32001, message: "request exceeded processing limit threshold" }), true);
  // Seen on the public testnet RPC when many simulations are waiting.
  assert.equal(isBusy({ code: -32004, message: "preflight queue full; retry later" }), true);
  assert.equal(isBusy(new Error("preflight queue full; retry later")), true);
  assert.equal(isBusy({ response: { status: 429 } }), true);
  assert.equal(isBusy({ response: { status: 503 } }), true);
  assert.equal(isBusy(new TypeError("fetch failed")), true);
  assert.equal(isBusy(new TypeError("Failed to fetch")), true);
  // Real errors are not retried.
  assert.equal(isBusy({ code: -32602, message: "startLedger must be within the ledger range" }), false);
  assert.equal(isBusy(new Error("HostError: Error(Contract, #4)")), false);
  assert.equal(isBusy(undefined), false);
});

test("a busy answer is retried with growing waits until it works", async () => {
  let calls = 0;
  const waits = [];
  const got = await patiently(
    async () => {
      if (++calls < 4) throw busy();
      return "ok";
    },
    { sleepFn: async (ms) => waits.push(ms) },
  );
  assert.equal(got, "ok");
  assert.equal(calls, 4);
  assert.deepEqual(waits, [400, 800, 1600]);
});

test("retrying gives up after the set number of tries and passes the error on", async () => {
  let calls = 0;
  await assert.rejects(
    patiently(async () => {
      calls++;
      throw busy();
    }, { tries: 3, ...noWait }),
    /processing limit/,
  );
  assert.equal(calls, 3);
});

test("an error that is not about load is passed on at once", async () => {
  let calls = 0;
  await assert.rejects(
    patiently(async () => {
      calls++;
      throw new Error("startLedger must be within the ledger range");
    }, noWait),
    /ledger range/,
  );
  assert.equal(calls, 1);
});

test("events are all found although the RPC refuses every other request", async () => {
  const ev = (n) => ({ id: `${String(BigInt(n) << 32n).padStart(19, "0")}-0`, ledger: n });
  const inner = windowedRpc([ev(1500), ev(26000), ev(61000)], { span: 10000, latestLedger: 70000 });
  let calls = 0;
  let refused = 0;
  const rpc = {
    async getEvents(req) {
      if (++calls % 2 === 1) {
        refused++;
        throw busy();
      }
      return inner.getEvents(req);
    },
  };
  const { events } = await pageEvents(rpc, 1000, [], { retry: noWait });
  assert.deepEqual(events.map((e) => e.ledger).sort((a, b) => a - b), [1500, 26000, 61000]);
  assert.ok(refused >= 7, "many requests were refused on the way");
});

test("no more than three stretches are read at the same time", async () => {
  const inner = windowedRpc([], { span: 10000, latestLedger: 200000 });
  let open = 0;
  let most = 0;
  const rpc = {
    async getEvents(req) {
      most = Math.max(most, ++open);
      await new Promise((r) => setTimeout(r, 2));
      open--;
      return inner.getEvents(req);
    },
  };
  await pageEvents(rpc, 1000, []);
  assert.ok(most <= 3, `${most} at once`);
});

// ---- strike-outs: a booking the owner declared void ----

const OTHER = "GDQNY3PBOJOKYZSRMK2S7LHHGWZIUISD4QORETLMXEWXBI7KFZZMKTL3";

/** Append a booking of `d` (as the recorder states it) to the chain. */
async function addBooking(entries, d, matched = false) {
  const prev = entries.at(-1);
  const b = { kind: "booking", ...d, seq: (prev?.seq ?? 0n) + 1n, matched };
  b.head = await chainNext(sdk, prev?.head ?? ZERO, b);
  return [...entries, b];
}

/** Append the owner's strike-out of `target` to the chain. */
async function addVoid(entries, target) {
  const prev = entries.at(-1);
  const v = { kind: "void", seq: prev.seq + 1n, bookingSeq: target.seq, txHash: target.txHash, eventIndex: target.eventIndex, invoiceId: target.invoiceId };
  v.head = await chainVoid(prev.head, v);
  return [...entries, v];
}

test("a strike-out step differs from every booking step and commits to its fields", async () => {
  const v = { txHash: "11".repeat(32), eventIndex: 0, bookingSeq: 1n };
  const base = await chainVoid(ZERO, v);
  assert.match(base, /^[0-9a-f]{64}$/);
  assert.notEqual(base, await chainVoid("22".repeat(32), v));
  assert.notEqual(base, await chainVoid(ZERO, { ...v, txHash: "33".repeat(32) }));
  assert.notEqual(base, await chainVoid(ZERO, { ...v, eventIndex: 1 }));
  assert.notEqual(base, await chainVoid(ZERO, { ...v, bookingSeq: 2n }));
});

test("a booking under a false sender is a mismatch; struck out and booked again, the books match", async () => {
  const real = deposit(1, 500, 0);
  let chain = await addBooking([], { ...real, from: OTHER });
  const lie = await run([real], chain);
  assert.equal(lie.ok, false);
  assert.match(lie.problems[0], /booking #1: from is GDQN.* in the books but GBRE.* in the transfer event/);

  chain = await addVoid(chain, chain[0]);
  const struck = await run([real], chain);
  assert.equal(struck.ok, true, "the false booking no longer counts");
  assert.deepEqual(struck.pending, [real], "and the deposit waits to be booked again");
  assert.equal(struck.live.length, 0);
  assert.deepEqual(struck.struck.map((b) => [b.seq, b.struckBySeq]), [[1n, 2n]]);

  chain = await addBooking(chain, real);
  const fixed = await run([real], chain);
  assert.equal(fixed.ok, true);
  assert.deepEqual(fixed.pending, []);
  assert.deepEqual(fixed.live.map((b) => b.seq), [3n]);
  assert.equal(fixed.checked, 3);
});

test("a strike-out cannot be left out of the replay", async () => {
  const real = deposit(1, 500, 0);
  let chain = await addBooking([], { ...real, from: OTHER });
  chain = await addVoid(chain, chain[0]);
  chain = await addBooking(chain, real);
  const hidden = [chain[0], chain[2]];
  const r = await audit(sdk, { deposits: [real], bookings: hidden, onchainHead: chain[2].head, onchainCount: 3n });
  assert.equal(r.ok, false);
  assert.match(r.problems.join("\n"), /hash chain does not link/);
  assert.match(r.problems.join("\n"), /booked twice/);
});

test("a booking that was not struck out cannot be passed off as struck out", async () => {
  const real = deposit(1, 500, 0);
  const chain = await addBooking([], { ...real, from: OTHER });
  // A strike-out event that the contract never made: its head is invented.
  const forged = { kind: "void", seq: 2n, bookingSeq: 1n, txHash: real.txHash, eventIndex: 0, invoiceId: 0n, head: "ee".repeat(32) };
  const r = await audit(sdk, { deposits: [real], bookings: [...chain, forged], onchainHead: chain[0].head, onchainCount: 1n });
  assert.equal(r.ok, false);
  assert.match(r.problems.join("\n"), /entry #2: hash chain does not link/);
});

test("a strike-out that names another transfer is a problem", async () => {
  const a = deposit(1, 500, 0);
  const b = deposit(2, 300, 4);
  let chain = await addBooking([], a);
  chain = await addBooking(chain, b, true);
  const wrongKey = await addVoid(chain, { ...chain[0], txHash: "77".repeat(32) });
  assert.match((await run([a, b], wrongKey)).problems.join("\n"), /strikes out booking #1, but that booking is for another transfer/);
});

test("a stray deposit booked to an invoice is a mismatch; struck out and booked again, the books match", async () => {
  // 300 arrive with no number; the recorder books them to invoice #4, and the contract matches them.
  const real = deposit(2, 300, 0);
  let chain = await addBooking([], { ...real, invoiceId: 4n }, true);
  const lie = await run([real], chain);
  assert.equal(lie.ok, false);
  assert.match(lie.problems[0], /booking #1: invoiceId is 4 in the books but 0 in the transfer event/);

  chain = await addVoid(chain, chain[0]);
  const struck = await run([real], chain);
  assert.equal(struck.ok, true);
  assert.deepEqual(struck.pending, [real]);
  assert.deepEqual(struck.struck.map((b) => [b.seq, b.matched]), [[1n, true]]);

  chain = await addBooking(chain, real);
  const fixed = await run([real], chain);
  assert.equal(fixed.ok, true);
  assert.deepEqual(fixed.live.map((b) => [b.seq, b.matched]), [[3n, false]]);
});

test("the same transfer booked twice without a strike-out between is a problem", async () => {
  const real = deposit(1, 500, 0);
  let chain = await addBooking([], real);
  chain = await addBooking(chain, real);
  const r = await run([real], chain);
  assert.equal(r.ok, false);
  assert.match(r.problems.join("\n"), /booking #2: transfer .* is booked twice/);
});

test("strike-outs survive the archive and still replay", async () => {
  const real = deposit(1, 500, 0);
  let chain = await addBooking([], { ...real, from: OTHER });
  chain = await addVoid(chain, chain[0]);
  chain = await addBooking(chain, real);
  const file = JSON.parse(JSON.stringify(toArchive(CONTRACT, [real], chain)));
  const back = withArchive(CONTRACT, { deposits: [], bookings: [] }, file);
  assert.equal(back.bookings[1].kind, "void");
  assert.equal(back.bookings[1].bookingSeq, 1n);
  const r = await audit(sdk, { deposits: back.deposits, bookings: back.bookings, onchainHead: chain[2].head, onchainCount: 3n });
  assert.equal(r.ok, true);
  assert.equal(r.struck.length, 1);
});

test("voided events are decoded next to booked events, in chain order", async () => {
  const booked = (seq) =>
    sdk.nativeToScVal(
      { seq: BigInt(seq), tx_hash: Buffer.from("ab".repeat(32), "hex"), event_index: 0, ledger: 7000, token: TOKEN, from: FROM, amount: 5n, matched: false, head: Buffer.from("cd".repeat(32), "hex") },
      { type: { seq: ["symbol", "u64"], tx_hash: ["symbol", "bytes"], event_index: ["symbol", "u32"], ledger: ["symbol", "u32"], token: ["symbol", "address"], from: ["symbol", "address"], amount: ["symbol", "i128"], matched: ["symbol"], head: ["symbol", "bytes"] } },
    );
  const voided = sdk.nativeToScVal(
    { seq: 2n, booking_seq: 1n, tx_hash: Buffer.from("ab".repeat(32), "hex"), event_index: 0, head: Buffer.from("ef".repeat(32), "hex") },
    { type: { seq: ["symbol", "u64"], booking_seq: ["symbol", "u64"], tx_hash: ["symbol", "bytes"], event_index: ["symbol", "u32"], head: ["symbol", "bytes"] } },
  );
  const topic = (name) => [symbol(name), sdk.nativeToScVal(0n, { type: "u64" })];
  const server = onePage([rpcEvent(3, CONTRACT, topic("booked"), booked(3)), rpcEvent(2, CONTRACT, topic("voided"), voided), rpcEvent(1, CONTRACT, topic("booked"), booked(1))]);
  const rows = await readBookings(sdk, server, CONTRACT, 7000);
  assert.deepEqual(rows.map((r) => [r.kind, r.seq]), [["booking", 1n], ["void", 2n], ["booking", 3n]]);
  assert.equal(rows[1].bookingSeq, 1n);
  assert.equal(rows[1].txHash, "ab".repeat(32));
  assert.equal(rows[1].head, "ef".repeat(32));
});

// ---- "transfer" events that are not deposits ----

// Any contract can publish an event with a token's topics. This one is not a token.
const FAKE = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";

test("a transfer-shaped event with a made-up value is skipped and does not stop the reader", async () => {
  const topic = [symbol("transfer"), address(FROM), address(CONTRACT)];
  const good = sdk.nativeToScVal(70n, { type: "i128" });
  const junk = [
    sdk.nativeToScVal("seventy"),
    sdk.xdr.ScVal.scvVoid(),
    sdk.nativeToScVal(-5n, { type: "i128" }),
    sdk.nativeToScVal(0n, { type: "i128" }),
    sdk.nativeToScVal({ amount: "70", to_muxed_id: 1n }, { type: { amount: ["symbol", "string"], to_muxed_id: ["symbol", "u64"] } }),
    sdk.nativeToScVal({ amount: 70n, to_muxed_id: "one" }, { type: { amount: ["symbol", "i128"], to_muxed_id: ["symbol", "string"] } }),
  ];
  const events = [
    rpcEvent(1, FAKE, topic, junk[0]),
    rpcEvent(2, TOKEN, topic, good),
    ...junk.slice(1).map((v, i) => rpcEvent(3 + i, FAKE, topic, v)),
    // A sender that is not an address.
    rpcEvent(9, FAKE, [symbol("transfer"), sdk.nativeToScVal(7n, { type: "u64" }), address(CONTRACT)], good),
  ];
  const { deposits, malformed } = await readDeposits(sdk, onePage(events), CONTRACT, 7000);
  assert.deepEqual(deposits.map((d) => [d.amount, d.token]), [[70n, TOKEN]]);
  assert.equal(malformed, 7);
  for (const ev of events.filter((e) => e.contractId === FAKE)) assert.equal(parseDeposit(sdk, ev), null);
});

test("a well-formed transfer of something that is no invoice's token is set aside, not counted", async () => {
  const real = deposit(1, 500, 3);
  const fake = { ...deposit(2, 999, 3), token: FAKE };
  const chain = await book([real]);
  const withTokens = (deposits, bookings) =>
    audit(sdk, { deposits, bookings, onchainHead: bookings.at(-1)?.head ?? ZERO, onchainCount: bookings.at(-1)?.seq ?? 0n, tokens: [TOKEN] });

  const r = await withTokens([real, fake], chain);
  assert.equal(r.ok, true);
  assert.deepEqual(r.deposits, [real]);
  assert.deepEqual(r.pending, [], "it is not a deposit waiting to be booked");
  assert.deepEqual(r.foreign, [fake]);

  // Without the list of invoice tokens every well-formed transfer counts, as before.
  assert.deepEqual((await run([real, fake], chain)).pending, [fake]);
});

test("a token named by a booking is checked even when no invoice asks for it", async () => {
  // The recorder booked a transfer of the other token, with a wrong amount.
  const real = deposit(1, 500, 3);
  const odd = { ...deposit(2, 40, 0), token: FAKE };
  let chain = await addBooking([], real, true);
  chain = await addBooking(chain, { ...odd, amount: 41n });
  const r = await audit(sdk, { deposits: [real, odd], bookings: chain, onchainHead: chain.at(-1).head, onchainCount: 2n, tokens: [TOKEN] });
  assert.equal(r.ok, false);
  assert.match(r.problems.join("\n"), /booking #2: amount is 41 in the books but 40 in the transfer event/);
  assert.deepEqual(r.foreign, []);
  // And a booking for a transfer that token never published is caught too.
  const none = await audit(sdk, { deposits: [real], bookings: chain, onchainHead: chain.at(-1).head, onchainCount: 2n, tokens: [TOKEN] });
  assert.match(none.problems.join("\n"), /booking #2: no transfer event/);
});
