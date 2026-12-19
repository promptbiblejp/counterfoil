// node --test tools/
import test from "node:test";
import assert from "node:assert/strict";
import * as sdk from "@stellar/stellar-sdk";
import { audit, chainNext, depositAddress, toArchive, withArchive } from "./core.mjs";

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
