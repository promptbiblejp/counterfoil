// node --test tools/
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as sdk from "@stellar/stellar-sdk";
import { audit, chainNext } from "./core.mjs";
import { toStroops, referenceOf, statusOf, plan, deskView, fund, desk, customer, STATUS, SHOP_REFUND_DELAY } from "./shop.mjs";

const XLM = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const OTHER = "CCXF7YUUCV3V7DURO7HDNPXW5HZO6X7Y2M2CUDMXDIHDCZOGDV2CNEKT";
const PASS = "Test SDF Network ; September 2015";
const A = sdk.Keypair.random().publicKey();
const B = sdk.Keypair.random().publicKey();

test("amounts typed by a merchant become the token's smallest unit", () => {
  assert.equal(toStroops("12.5"), 125_000_000n);
  assert.equal(toStroops(" 40 "), 400_000_000n);
  assert.equal(toStroops(".5"), 5_000_000n);
  assert.equal(toStroops("3."), 30_000_000n);
  assert.equal(toStroops("0.0000001"), 1n);
  assert.equal(toStroops("123456789012.1234567"), 1_234_567_890_121_234_567n);
});

test("amounts that are not amounts are refused with a sentence", () => {
  for (const bad of ["", " ", ".", "abc", "-1", "1e3", "1,5", "1.2.3", "0x10", "１２"]) assert.throws(() => toStroops(bad), /Enter an amount/, bad);
  assert.throws(() => toStroops("0"), /more than zero/);
  assert.throws(() => toStroops("0.0000000"), /more than zero/);
  assert.throws(() => toStroops("1.00000001"), /at most 7 decimal/);
  assert.throws(() => toStroops("9".repeat(40)), /too large/);
  assert.throws(() => toStroops(null), /Enter an amount/);
});

test("the reference is the SHA-256 of the note, and no note is 32 zero bytes", async () => {
  // SHA-256("abc"), FIPS 180-2 test vector.
  assert.equal(await referenceOf("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  assert.equal(await referenceOf("  abc  "), await referenceOf("abc"));
  assert.equal(await referenceOf(""), "00".repeat(32));
  assert.equal(await referenceOf("   "), "00".repeat(32));
  assert.equal(await referenceOf(undefined), "00".repeat(32));
  assert.notEqual(await referenceOf("Order 1001"), await referenceOf("Order 1002"));
  assert.equal((await referenceOf("注文 1001 — コーヒー")).length, 64);
});

const inv = (o = {}) => ({ id: 1n, token: XLM, amount: 100n, due_ledger: 1000, paid: 0n, paid_late: 0n, payments: 0, cancelled: false, ...o });

test("invoice status follows the contract's rule", () => {
  assert.equal(STATUS[statusOf(inv())], "Open");
  assert.equal(STATUS[statusOf(inv({ paid: 1n }))], "Partial");
  assert.equal(STATUS[statusOf(inv({ paid: 100n }))], "Paid");
  assert.equal(STATUS[statusOf(inv({ paid: 101n }))], "Overpaid");
  assert.equal(STATUS[statusOf(inv({ cancelled: true }))], "Cancelled");
  // The Rust side, so the two cannot drift apart unnoticed.
  const src = readFileSync(new URL("../contracts/counterfoil/src/lib.rs", import.meta.url), "utf8");
  const body = src.slice(src.indexOf("pub enum Status {"), src.indexOf("}", src.indexOf("pub enum Status {")));
  assert.deepEqual([...body.matchAll(/^\s*(\w+) = (\d+),/gm)].map((m) => m[1]), STATUS);
});

test("the desk predicts what booking a transfer will do", () => {
  const invoices = new Map([
    [1n, inv()],
    [2n, inv({ id: 2n, paid: 60n, payments: 1 })],
    [3n, inv({ id: 3n, cancelled: true })],
    [4n, inv({ id: 4n, token: OTHER })],
  ]);
  const d = (o) => ({ txHash: "aa".repeat(32), eventIndex: 0, ledger: 10, token: XLM, from: A, amount: 100n, invoiceId: 1n, ...o });
  assert.deepEqual(plan(d({}), invoices), { matched: true, invoiceId: 1n, left: 0n, status: 2 });
  assert.deepEqual(plan(d({ amount: 30n }), invoices), { matched: true, invoiceId: 1n, left: 70n, status: 1 });
  assert.deepEqual(plan(d({ invoiceId: 2n, amount: 50n }), invoices), { matched: true, invoiceId: 2n, left: -10n, status: 3 });
  assert.match(plan(d({ invoiceId: 0n }), invoices).why, /no invoice number/);
  assert.match(plan(d({ invoiceId: 9n }), invoices).why, /no invoice No\. 9/);
  assert.match(plan(d({ invoiceId: 3n }), invoices).why, /cancelled/);
  assert.match(plan(d({ invoiceId: 4n }), invoices).why, /another token/);
  for (const id of [0n, 9n, 3n, 4n]) assert.equal(plan(d({ invoiceId: id }), invoices).matched, false);
});

/** Build chain entries the way the contract does, so the audit inside the view is the real one. */
async function books(deposits, matchedOf) {
  const out = [];
  let prev = "00".repeat(32);
  for (const [i, d] of deposits.entries()) {
    const head = await chainNext(sdk, prev, d);
    out.push({ kind: "booking", seq: BigInt(i + 1), ...d, matched: matchedOf(d), head, bookedInTx: "b" + String(i).padStart(63, "0"), bookedAtLedger: d.ledger + 2 });
    prev = head;
  }
  return out;
}

test("the desk view: invoices, inbox, held deposits and money add up", async () => {
  const dep = (n, o) => ({ txHash: String(n).repeat(64), eventIndex: 0, ledger: 100 + n, token: XLM, from: B, amount: 100n, invoiceId: 0n, ...o });
  const d1 = dep(1, { invoiceId: 1n }); // booked, pays invoice 1 in full
  const d2 = dep(2, { amount: 30n }); // booked, no number: held
  const d3 = dep(3, { invoiceId: 2n, amount: 40n }); // arrived, not booked: part of invoice 2
  const d4 = dep(4, { invoiceId: 7n, amount: 5n }); // arrived, not booked: no such invoice
  const bookings = await books([d1, d2], (d) => d.invoiceId === 1n);
  const result = await audit(sdk, { deposits: [d4, d3, d2, d1], bookings, onchainHead: bookings.at(-1).head, onchainCount: 2n, tokens: [XLM] });
  const raw = {
    invoices: [inv({ paid: 100n, payments: 1 }), inv({ id: 2n, amount: 90n })],
    result,
    states: new Map([[`${d2.txHash}:0`, { refunded: false, bookedAt: 104 }]]),
    totals: { booked: 130n, matched: 100n, withdrawn: 25n, refunded: 0n },
    held: 150n,
    latestLedger: 110,
    delay: SHOP_REFUND_DELAY,
    notes: { 2: "Order 1002" },
  };
  const v = deskView(raw);
  assert.equal(v.ok, true);
  assert.deepEqual(v.invoices.map((i) => [i.id, STATUS[i.status], i.left, i.note]), [[2n, "Open", 90n, "Order 1002"], [1n, "Paid", 0n, ""]]);
  assert.deepEqual(v.invoices[1].payments.map((b) => b.seq), [1n]);
  assert.deepEqual(v.invoices[0].waiting.map((d) => d.txHash), [d3.txHash]);
  // Inbox is oldest first, each with its plan.
  assert.deepEqual(v.inbox.map((d) => [d.txHash, d.plan.matched]), [[d3.txHash, true], [d4.txHash, false]]);
  assert.equal(v.inbox[0].plan.left, 50n);
  assert.equal(v.arrived, 45n);
  // The held deposit: booked at 104, waits 12 ledgers, so 6 to go at ledger 110.
  assert.deepEqual(v.loose.map((b) => [b.amount, b.refunded, b.dueLedger, b.wait, b.ready]), [[30n, false, 116, 6, false]]);
  assert.equal(v.toSendBack, 30n);
  assert.equal(v.available, 75n);
  assert.deepEqual([v.transfers, v.entries, v.held, v.withdrawn], [4, 2, 150n, 25n]);

  // Time passes: it can go back. Once sent back it no longer counts as waiting.
  assert.equal(deskView({ ...raw, latestLedger: 116 }).loose[0].ready, true);
  const after = deskView({ ...raw, latestLedger: 200, states: new Map([[`${d2.txHash}:0`, { refunded: true, bookedAt: 104 }]]) });
  assert.deepEqual([after.loose[0].ready, after.loose[0].refunded, after.toSendBack], [false, true, 0n]);
});

test("a booking that names a false sender turns the desk's stamp red", async () => {
  const d = { txHash: "5".repeat(64), eventIndex: 0, ledger: 100, token: XLM, from: B, amount: 20n, invoiceId: 0n };
  const bookings = await books([{ ...d, from: A }], () => false);
  const result = await audit(sdk, { deposits: [d], bookings, onchainHead: bookings[0].head, onchainCount: 1n, tokens: [XLM] });
  const v = deskView({ invoices: [], result, states: new Map(), totals: { booked: 20n, matched: 0n, withdrawn: 0n, refunded: 0n }, held: 20n, latestLedger: 105, delay: 12 });
  assert.equal(v.ok, false);
  assert.match(v.problems[0], /from is .* in the books but .* in the transfer event/);
  // With no state read yet, the wait counts from the ledger of the booking event.
  assert.deepEqual([v.loose[0].dueLedger, v.loose[0].ready], [114, false]);
});

test("an empty shop shows nothing and matches", async () => {
  const result = await audit(sdk, { deposits: [], bookings: [], onchainHead: "00".repeat(32), onchainCount: 0n, tokens: [XLM] });
  const v = deskView({ invoices: [], result, states: new Map(), totals: { booked: 0n, matched: 0n, withdrawn: 0n, refunded: 0n }, held: 0n, latestLedger: 1, delay: 12 });
  assert.deepEqual([v.ok, v.invoices.length, v.inbox.length, v.loose.length, v.available, v.arrived, v.toSendBack], [true, 0, 0, 0, 0n, 0n, 0n]);
});

test("friendbot refusing is an error, not a silent start", async () => {
  await assert.rejects(fund(A, async () => ({ ok: false, status: 502 })), /friendbot answered 502/);
  const asked = [];
  await fund(A, async (url) => (asked.push(url), { ok: true }));
  assert.deepEqual(asked, [`https://friendbot.stellar.org/?addr=${A}`]);
});

/** A stand-in RPC server that records what was sent and confirms it. */
function fakeServer(kp, value) {
  const sent = [];
  return {
    sent,
    getAccount: async () => new sdk.Account(kp.publicKey(), "7"),
    getLatestLedger: async () => ({ sequence: 5000 }),
    prepareTransaction: async (tx) => tx,
    sendTransaction: async (tx) => (sent.push(tx), { status: "PENDING", hash: "f0".repeat(32) }),
    getTransaction: async () => ({ status: "SUCCESS", ledger: 5001, returnValue: value }),
  };
}
/** The one contract call inside a sent transaction: { contract, method, args }. */
// SDK 17 exposes XDR fields as properties; older ones as methods. Accept both.
const g = (o, k) => (typeof o[k] === "function" ? o[k]() : o[k]);
function rawCall(tx) {
  const inv = g(tx.operations[0].func, "value");
  return { contract: sdk.Address.fromScAddress(g(inv, "contractAddress")).toString(), method: g(inv, "functionName").toString(), raw: g(inv, "args") };
}
function callOf(tx) {
  const c = rawCall(tx);
  return { contract: c.contract, method: c.method, args: c.raw.map((a) => sdk.scValToNative(a)) };
}
const cfg = { rpc: "http://127.0.0.1:1", passphrase: PASS, contractId: OTHER };
const xlmId = sdk.Asset.native().contractId(PASS);

test("issuing an invoice sends amount, due ledger and the note's hash to the shop's contract", async () => {
  const kp = sdk.Keypair.random();
  const server = fakeServer(kp, sdk.nativeToScVal(3n, { type: "u64" }));
  const shop = desk(sdk, cfg, kp, { server });
  shop.resume(OTHER, 4000);
  const r = await shop.issue({ amount: toStroops("12.5"), note: "abc", hours: 24 });
  assert.equal(r.id, 3n);
  assert.equal(r.address, sdk.encodeMuxedContractAddress(OTHER, "3"));
  assert.equal(r.address, shop.addressOf(3n));
  const c = callOf(server.sent[0]);
  assert.deepEqual([c.contract, c.method], [OTHER, "create_invoice"]);
  assert.deepEqual(c.args.slice(0, 3), [xlmId, 125_000_000n, 5000 + 24 * 720]);
  assert.equal(Buffer.from(c.args[3]).toString("hex"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
});

test("booking copies the transfer event as it is; withdraw pays the owner; send-back names only the event", async () => {
  const kp = sdk.Keypair.random();
  const server = fakeServer(kp, sdk.nativeToScVal(true));
  const shop = desk(sdk, cfg, kp, { server });
  shop.resume(OTHER, 4000);
  const d = { txHash: "ab".repeat(32), eventIndex: 2, ledger: 4990, token: xlmId, from: B, amount: 70n, invoiceId: 3n };
  assert.equal((await shop.book(d)).value, true);
  await shop.withdraw(70n);
  await shop.sendBack(d);
  await shop.cancel(3n);
  const [book, out, back, cancel] = server.sent.map(callOf);
  assert.equal(book.method, "record");
  assert.equal(Buffer.from(book.args[0]).toString("hex"), d.txHash);
  assert.deepEqual(book.args.slice(1), [2, 4990, xlmId, B, 70n, 3n]);
  assert.deepEqual([out.method, ...out.args], ["withdraw", xlmId, kp.publicKey(), 70n]);
  assert.equal(back.method, "refund");
  assert.deepEqual([back.args.length, back.args[1]], [2, 2]);
  assert.deepEqual([cancel.method, ...cancel.args], ["cancel_invoice", 3n]);
});

test("the customer pays with a plain token transfer to the invoice's address", async () => {
  const kp = sdk.Keypair.random();
  const server = fakeServer(kp, sdk.xdr.ScVal.scvVoid());
  const to = sdk.encodeMuxedContractAddress(OTHER, "3");
  await customer(sdk, cfg, kp, { server }).pay(to, 125_000_000n);
  const c = rawCall(server.sent[0]);
  assert.deepEqual([c.contract, c.method], [xlmId, "transfer"]);
  // The destination is the muxed form: it carries the invoice number, the bare address does not.
  assert.equal(c.raw[1].toXDR("base64"), sdk.Address.fromString(to).toScVal().toXDR("base64"));
  assert.notEqual(c.raw[1].toXDR("base64"), sdk.Address.fromString(OTHER).toScVal().toXDR("base64"));
  assert.equal(sdk.scValToNative(c.raw[2]), 125_000_000n);
});
