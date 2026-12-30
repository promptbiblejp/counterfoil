#!/usr/bin/env node
// The recorder: reads token transfer events sent to the contract and books
// each one with `record`. Run once, or keep it running with --watch.
//
//   node --env-file=.env tools/record.mjs [--watch]
//
// RECORDER_SECRET (in .env, never committed) signs the bookings.
import { loadConfig, rpcServer, client, scanStart, invoiceTokens, sdk, fmt } from "./config.mjs";
import { readDeposits, unhex, patiently } from "./core.mjs";

const cfg = loadConfig();
const secret = process.env.RECORDER_SECRET;
if (!secret) {
  console.error("Set RECORDER_SECRET in .env (see .env.example).");
  process.exit(1);
}
const keypair = sdk.Keypair.fromSecret(secret);
const server = rpcServer(cfg);
const cf = await client(cfg, keypair);
const watch = process.argv.includes("--watch");

async function pass() {
  const start = await patiently(() => scanStart(server, cfg));
  const [{ deposits: transfers }, tokens] = await Promise.all([readDeposits(sdk, server, cfg.contractId, start), invoiceTokens(cf, patiently)]);
  // Anyone can publish a "transfer" event from a contract of their own. Only
  // transfers of a token that an invoice asks for are booked.
  const deposits = transfers.filter((d) => tokens.includes(d.token));
  deposits.sort((a, b) => a.ledger - b.ledger || a.eventIndex - b.eventIndex);
  let booked = 0;
  let failed = 0;
  for (const d of deposits) {
    // One transfer that cannot be booked must not hold up the ones after it.
    try {
      booked += await book(d);
    } catch (e) {
      failed++;
      console.error(`could not book [${d.txHash.slice(0, 12)}…:${d.eventIndex}]: ${e.message ?? e}`);
    }
  }
  return { seen: deposits.length, booked, failed, ignored: transfers.length - deposits.length };
}

/** Book one transfer unless it is booked already. Returns how many bookings were made (0 or 1). */
async function book(d) {
  {
    const tx_hash = Buffer.from(unhex(d.txHash));
    const seen = await patiently(() => cf.booking({ tx_hash, event_index: d.eventIndex }));
    // Already booked — unless the owner struck that booking out: then it is booked again.
    if (seen.result !== undefined && seen.result !== null && !seen.result.voided) return 0;
    const tx = await patiently(() => cf.record({
      tx_hash,
      event_index: d.eventIndex,
      ledger: d.ledger,
      token: d.token,
      from: d.from,
      amount: d.amount,
      invoice_id: d.invoiceId,
    }));
    const sent = await tx.signAndSend();
    const where = sent.result ? `invoice #${d.invoiceId}` : "unmatched (refundable)";
    console.log(`booked ${fmt(d.amount)} from ${d.from.slice(0, 6)}… -> ${where}  [${d.txHash.slice(0, 12)}…:${d.eventIndex}]  in ${sent.sendTransactionResponse?.hash ?? "?"}`);
    return 1;
  }
}

do {
  try {
    const r = await pass();
    console.log(`${new Date().toISOString()}  deposits seen: ${r.seen}, newly booked: ${r.booked}${r.failed ? `, failed: ${r.failed}` : ""}${r.ignored ? `, ignored (not an invoice token): ${r.ignored}` : ""}`);
    if (r.failed && !watch) process.exit(1);
  } catch (e) {
    console.error("pass failed:", e.message ?? e);
    if (!watch) process.exit(1);
  }
  if (watch) await new Promise((r) => setTimeout(r, 6000));
} while (watch);
