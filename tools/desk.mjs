#!/usr/bin/env node
// The merchant's day, from a terminal:   npm run desk
//
// A throwaway testnet account opens a shop (its own copy of the contract), a
// second throwaway account is the customer. The shop issues three invoices,
// the customer pays one in full, one in part, sends money with no number and
// pays an invoice that was cancelled. The shop books what arrived, withdraws
// what belongs to invoices and sends the rest back. The same code runs behind
// shop.html. No keys, no configuration; about two minutes.
import { loadConfig, sdk } from "./config.mjs";
import { EXPLORER, contractErrorCode, ERRORS } from "./flow.mjs";
import { desk, customer, deskView, fund, toStroops, STATUS } from "./shop.mjs";

const cfg = loadConfig();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const xlm = (v) => `${Number(v) / 1e7} XLM`;
let n = 0;
const say = (text, tx) => console.log(`${String(++n).padStart(2)}. ${text}${tx ? `\n      ${EXPLORER}/tx/${tx}` : ""}`);
const must = (cond, what) => {
  if (!cond) throw new Error(`expected: ${what}`);
};

/** Read the desk again until `done(view)` holds: events trail the ledger by a moment. */
async function until(shop, done, what) {
  for (let i = 0; i < 40; i++) {
    const view = deskView(await shop.read());
    if (done(view)) return view;
    await sleep(1500);
  }
  throw new Error(`timed out waiting for: ${what}`);
}

console.log(`Counterfoil shop desk on testnet (Wasm of ${cfg.contractId})\n`);
try {
  const shop = desk(sdk, cfg, sdk.Keypair.random());
  const buyer = customer(sdk, cfg, sdk.Keypair.random());
  await Promise.all([fund(shop.account), fund(buyer.account)]);
  say(`Two throwaway accounts: shop ${shop.account.slice(0, 6)}…, customer ${buyer.account.slice(0, 6)}…`);

  const opened = await shop.open();
  say(`Shop opened: ${opened.contractId} (refunds wait ${(await shop.read()).delay} ledgers)`, opened.hash);

  const a = await shop.issue({ amount: toStroops("12.5"), note: "Order 1001 — two bags of coffee", hours: 24 });
  const b = await shop.issue({ amount: toStroops("40"), note: "Order 1002 — grinder", hours: 24 });
  const c = await shop.issue({ amount: toStroops("3"), note: "Order 1003 — filters", hours: 24 });
  say(`Three invoices issued. No. ${a.id} pays to ${a.address}`, a.hash);

  const cancelled = await shop.cancel(c.id);
  say(`Invoice No. ${c.id} cancelled before anyone paid it`, cancelled.hash);

  const pays = [];
  for (const [to, amount] of [[a.address, "12.5"], [b.address, "15"], [shop.contractId, "1"], [c.address, "3"]]) pays.push(await buyer.pay(to, toStroops(amount)));
  say("Customer sent four plain transfers: 12.5 to No. 1, 15 to No. 2, 1 with no number, 3 to the cancelled No. 3", pays[0].hash);

  let view = await until(shop, (v) => v.inbox.length === 4, "four arrivals in the inbox");
  must(view.ok, "books match before booking");
  const plans = view.inbox.map((d) => (d.plan.matched ? `No. ${d.plan.invoiceId} → ${STATUS[d.plan.status]}` : `held: ${d.plan.why}`));
  say(`Inbox shows 4 arrivals (${xlm(view.arrived)}): ${plans.join(" · ")}`);
  must(view.inbox.filter((d) => d.plan.matched).length === 2, "two arrivals belong to invoices");

  for (const d of view.inbox) {
    const sent = await shop.book(d);
    must(sent.value === d.plan.matched, `the contract agrees with the desk about ${d.txHash.slice(0, 8)}`);
  }
  view = await until(shop, (v) => v.inbox.length === 0 && v.entries === 4, "four bookings");
  const st = (id) => STATUS[view.invoices.find((i) => i.id === id).status];
  say(`All four booked. No. 1 ${st(a.id)}, No. 2 ${st(b.id)}, No. 3 ${st(c.id)}; ${xlm(view.available)} can be withdrawn, ${xlm(view.toSendBack)} can only go back`);
  must(st(a.id) === "Paid" && st(b.id) === "Partial" && st(c.id) === "Cancelled", "statuses Paid / Partial / Cancelled");
  must(view.available === toStroops("27.5") && view.toSendBack === toStroops("4"), "27.5 withdrawable, 4 to send back");
  must(view.ok, "books match after booking");

  try {
    await shop.withdraw(view.available + 1n);
    must(false, "the contract refuses to pay out more than the invoices received");
  } catch (e) {
    const code = contractErrorCode(e.message);
    must(ERRORS[code] === "NotWithdrawable", `NotWithdrawable, got ${e.message.slice(0, 80)}`);
    say(`Owner asks for ${xlm(view.available + 1n)}: REFUSED (#${code} ${ERRORS[code]})`);
  }
  const out = await shop.withdraw(view.available);
  say(`Owner withdraws ${xlm(view.available)}`, out.hash);

  try {
    await shop.sendBack(view.loose[0]);
    must(false, "a refund is refused before the waiting time is over");
  } catch (e) {
    const code = contractErrorCode(e.message);
    must(ERRORS[code] === "TooEarly", `TooEarly, got ${e.message.slice(0, 80)}`);
    say(`Sending a held deposit back at once: REFUSED (#${code} ${ERRORS[code]})`);
  }
  view = await until(shop, (v) => v.loose.every((x) => x.ready), "the waiting time to pass");
  for (const x of view.loose) await shop.sendBack(x);
  view = await until(shop, (v) => v.loose.every((x) => x.refunded) && v.held === 0n, "both held deposits sent back");
  say(`After the wait, ${xlm(view.sentBack)} went back to the customer. The contract holds ${xlm(view.held)}`);
  must(view.sentBack === toStroops("4") && view.withdrawn === toStroops("27.5"), "4 sent back, 27.5 withdrawn");
  must(view.ok, "books match at the end");

  console.log(`\nShop:   ${EXPLORER}/contract/${shop.contractId}`);
  console.log(`Books:  ${view.transfers} transfers, ${view.entries} chain entries, head ${view.head.slice(0, 16)}… — BOOKS MATCH`);
  console.log("\nRESULT: PASS");
} catch (e) {
  console.error(`\nRESULT: FAIL — ${e.message ?? e}`);
  process.exit(1);
}
