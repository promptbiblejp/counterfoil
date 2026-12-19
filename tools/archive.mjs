#!/usr/bin/env node
// Saves the events the RPC still has into archive.json, keeping what is already
// there. Run it at least once a week: the public RPC drops events after about
// seven days. Needs no key.
//
//   node tools/archive.mjs
import { writeFileSync } from "node:fs";
import { loadConfig, loadArchive, ARCHIVE_FILE, rpcServer, scanStart, sdk } from "./config.mjs";
import { readDeposits, readBookings, withArchive, toArchive } from "./core.mjs";

const cfg = loadConfig();
const server = rpcServer(cfg);
const start = await scanStart(server, cfg);
const [{ deposits }, bookings] = await Promise.all([
  readDeposits(sdk, server, cfg.contractId, start),
  readBookings(sdk, server, cfg.contractId, start),
]);
const all = withArchive(cfg.contractId, { deposits, bookings }, loadArchive());
const strip = ({ archived, ...row }) => row;
const file = toArchive(cfg.contractId, all.deposits.map(strip), all.bookings.map(strip));
writeFileSync(ARCHIVE_FILE, `${JSON.stringify(file, null, 1)}\n`);
console.log(`archive.json: ${file.deposits.length} deposits, ${file.bookings.length} bookings`);
