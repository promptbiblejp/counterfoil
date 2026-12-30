#!/usr/bin/env node
// One command, no setup, no keys:   npm run demo
//
// Creates a throwaway testnet account, deploys a private copy of the contract
// (same Wasm as the live one) and runs the whole flow against it: invoice,
// payment to the muxed address, booking, four cheats the contract refuses,
// withdrawal, the independent check — and then a recorder that lies about who
// sent a deposit: the check catches it, the refund it wants is refused, the
// owner strikes the booking out, and the money goes back to the real sender.
// Every step prints its transaction. Takes under two minutes.
//
//   npm run demo -- --no-lie     stop after the honest run
import { loadConfig, sdk } from "./config.mjs";
import { runSandbox, EXPLORER } from "./flow.mjs";

const cfg = loadConfig();
const notes = [];
const mark = { ok: "ok     ", refused: "REFUSED", caught: "CAUGHT ", fail: "FAILED " };

function report(s) {
  if (s.state === "run") return;
  if (s.state === "note") {
    // One of several transactions inside a step that is still running: print it under the step.
    notes.push(`             · ${s.detail}\n               ${EXPLORER}/tx/${s.tx}`);
    return;
  }
  console.log(`${String(s.n).padStart(2)}. ${mark[s.state]}  ${s.title}`);
  if (notes.length) console.log(notes.splice(0).join("\n"));
  if (s.detail) console.log(`             ${s.detail}`);
  if (s.tx) console.log(`             ${EXPLORER}/tx/${s.tx}`);
}

console.log(`Counterfoil self-serve run on testnet (live contract ${cfg.contractId})\n`);
try {
  const r = await runSandbox(sdk, cfg, report, { lie: !process.argv.includes("--no-lie") });
  console.log(`\nYour contract:  ${EXPLORER}/contract/${r.contractId}`);
  console.log(`Honest run:     ${r.honest.ok ? "BOOKS MATCH" : "MISMATCH"}`);
  if (r.lied) console.log(`Lying recorder: ${r.lied.ok ? "NOT CAUGHT" : "caught (MISMATCH)"}`);
  if (r.fixed) console.log(`After the fix:  ${r.fixed.ok ? "BOOKS MATCH" : "MISMATCH"}`);
  const good = r.honest.ok && (!r.lied || (!r.lied.ok && r.fixed?.ok === true));
  console.log(`\nRESULT: ${good ? "PASS" : "FAIL"}`);
  process.exit(good ? 0 : 1);
} catch (e) {
  console.error(`\nRESULT: FAIL — ${e.message ?? e}`);
  process.exit(1);
}
