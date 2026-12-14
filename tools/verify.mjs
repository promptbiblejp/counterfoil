#!/usr/bin/env node
// The verifier: needs no key and trusts nobody. It replays the public token
// transfer events and checks that the contract's books say the same thing.
//
//   node tools/verify.mjs
import { loadConfig, rpcServer, client, scanStart, sdk, fmt } from "./config.mjs";
import { readDeposits, readBookings, audit, hex } from "./core.mjs";

const cfg = loadConfig();
const server = rpcServer(cfg);
const cf = await client(cfg);
const start = await scanStart(server, cfg);

const [{ deposits, latestLedger }, bookings, head, count] = await Promise.all([
  readDeposits(sdk, server, cfg.contractId, start),
  readBookings(sdk, server, cfg.contractId, start),
  cf.head().then((t) => hex(t.result)),
  cf.count().then((t) => t.result),
]);
const r = await audit(sdk, { deposits, bookings, onchainHead: head, onchainCount: count });

console.log(`contract   ${cfg.contractId}`);
console.log(`ledgers    ${start} .. ${latestLedger}`);
console.log(`deposits   ${deposits.length} transfer events to the contract`);
console.log(`bookings   ${r.checked} replayed${r.fromGenesis ? " (from the first booking)" : ""}, ${count} on-chain`);
console.log(`head       ${head}`);
for (const d of r.pending) {
  console.log(`pending    ${fmt(d.amount)} not booked yet  [${d.txHash.slice(0, 12)}…:${d.eventIndex}]`);
}
for (const p of r.problems) console.log(`PROBLEM    ${p}`);
console.log(r.ok ? "RESULT     MATCH — the books agree with the public transfer events" : "RESULT     MISMATCH");
process.exit(r.ok ? 0 : 2);
