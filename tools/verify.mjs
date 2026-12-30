#!/usr/bin/env node
// The verifier: needs no key and trusts nobody. It replays the public token
// transfer events and checks that the contract's books say the same thing.
//
//   node tools/verify.mjs
//
// Exit code: 0 the books match, 2 they do not, 3 nothing could be compared.
import { loadConfig, loadArchive, rpcServer, client, scanStart, invoiceTokens, sdk, fmt } from "./config.mjs";
import { readDeposits, readBookings, withArchive, audit, hex, patiently } from "./core.mjs";

async function main() {
  const cfg = loadConfig();
  const server = rpcServer(cfg);
  const cf = await patiently(() => client(cfg));
  const start = await patiently(() => scanStart(server, cfg));

  const [live, liveBookings, head, count, tokens] = await Promise.all([
    readDeposits(sdk, server, cfg.contractId, start),
    readBookings(sdk, server, cfg.contractId, start),
    patiently(() => cf.head()).then((t) => hex(t.result)),
    patiently(() => cf.count()).then((t) => t.result),
    invoiceTokens(cf, patiently),
  ]);
  const { latestLedger } = live;
  // Events older than the RPC keeps come from archive.json, if there is one.
  const merged = withArchive(cfg.contractId, { deposits: live.deposits, bookings: liveBookings }, loadArchive());
  const { bookings, archived } = merged;
  const r = await audit(sdk, { deposits: merged.deposits, bookings, onchainHead: head, onchainCount: count, tokens });

  console.log(`contract   ${cfg.contractId}`);
  console.log(`ledgers    ${start} .. ${latestLedger}`);
  console.log(`deposits   ${r.deposits.length} transfer events to the contract`);
  console.log(`bookings   ${r.checked} chain entries replayed${r.fromGenesis ? " (from the first one)" : ""}, ${count} on-chain`);
  if (r.struck.length > 0) {
    console.log(`struck out ${r.struck.length} booking${r.struck.length === 1 ? "" : "s"} struck out by the owner (${r.struck.map((b) => `#${b.seq}`).join(", ")}); ${r.live.length} count`);
  }
  console.log(`head       ${head}`);
  if (archived.deposits + archived.bookings > 0) {
    console.log(`archive    ${archived.deposits} deposits and ${archived.bookings} bookings are older than the RPC keeps; read from archive.json`);
  }
  const ignored = r.foreign.length + live.malformed;
  if (ignored > 0) {
    console.log(`ignored    ${ignored} "transfer" event${ignored === 1 ? "" : "s"} from contracts that are not the token of any invoice`);
  }
  for (const d of r.pending) {
    console.log(`pending    ${fmt(d.amount)} not booked yet  [${d.txHash.slice(0, 12)}…:${d.eventIndex}]`);
  }
  for (const p of r.problems) console.log(`PROBLEM    ${p}`);
  console.log(r.ok ? "RESULT     MATCH — the books agree with the public transfer events" : "RESULT     MISMATCH");
  return r.ok ? 0 : 2;
}

main().then(
  (code) => process.exit(code),
  (e) => {
    // The public RPC was still busy after several tries, or the network is down.
    console.error(`RESULT     COULD NOT CHECK — ${e?.message ?? e}\n           Nothing was compared. Run it again in a moment.`);
    process.exit(3);
  },
);
