#!/usr/bin/env node
// The recorder: reads token transfer events sent to the contract and books
// each one with `record`. Run once, or keep it running with --watch.
//
//   node --env-file=.env tools/record.mjs [--watch]
//
// RECORDER_SECRET (in .env, never committed) signs the bookings.
import { loadConfig, rpcServer, client, scanStart, sdk, fmt } from "./config.mjs";
import { readDeposits, unhex } from "./core.mjs";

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
  const start = await scanStart(server, cfg);
  const { deposits } = await readDeposits(sdk, server, cfg.contractId, start);
  deposits.sort((a, b) => a.ledger - b.ledger || a.eventIndex - b.eventIndex);
  let booked = 0;
  for (const d of deposits) {
    const tx_hash = Buffer.from(unhex(d.txHash));
    const seen = await cf.booking({ tx_hash, event_index: d.eventIndex });
    if (seen.result !== undefined && seen.result !== null) continue;
    const tx = await cf.record({
      tx_hash,
      event_index: d.eventIndex,
      ledger: d.ledger,
      token: d.token,
      from: d.from,
      amount: d.amount,
      invoice_id: d.invoiceId,
    });
    const sent = await tx.signAndSend();
    booked++;
    const where = sent.result ? `invoice #${d.invoiceId}` : "unmatched (refundable)";
    console.log(`booked ${fmt(d.amount)} from ${d.from.slice(0, 6)}… -> ${where}  [${d.txHash.slice(0, 12)}…:${d.eventIndex}]`);
  }
  return { seen: deposits.length, booked };
}

do {
  try {
    const r = await pass();
    console.log(`${new Date().toISOString()}  deposits seen: ${r.seen}, newly booked: ${r.booked}`);
  } catch (e) {
    console.error("pass failed:", e.message ?? e);
    if (!watch) process.exit(1);
  }
  if (watch) await new Promise((r) => setTimeout(r, 6000));
} while (watch);
