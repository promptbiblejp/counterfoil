// Reads counterfoil.json (public values only) and builds the RPC + contract clients.
import { readFileSync, existsSync } from "node:fs";
import * as sdk from "@stellar/stellar-sdk";
import { TESTNET } from "./core.mjs";

export { sdk };

export function loadConfig() {
  const file = process.env.COUNTERFOIL_CONFIG ?? new URL("../counterfoil.json", import.meta.url);
  const cfg = JSON.parse(readFileSync(file, "utf8"));
  return { ...TESTNET, ...cfg };
}

export const ARCHIVE_FILE = new URL("../archive.json", import.meta.url);

/** Saved copy of events the RPC no longer keeps, or null when there is none. */
export function loadArchive() {
  return existsSync(ARCHIVE_FILE) ? JSON.parse(readFileSync(ARCHIVE_FILE, "utf8")) : null;
}

export function rpcServer(cfg) {
  return new sdk.rpc.Server(cfg.rpc);
}

/** Contract client. Pass a Keypair to be able to send transactions. */
export async function client(cfg, keypair) {
  const opts = {
    contractId: cfg.contractId,
    rpcUrl: cfg.rpc,
    networkPassphrase: cfg.passphrase,
  };
  if (keypair) {
    Object.assign(opts, {
      publicKey: keypair.publicKey(),
      ...sdk.contract.basicNodeSigner(keypair, cfg.passphrase),
    });
  }
  return sdk.contract.Client.from(opts);
}

/** The tokens the contract's invoices ask for. Transfers of other "tokens" are not deposits. */
export async function invoiceTokens(cf, retry = (fn) => fn()) {
  const last = Number((await retry(() => cf.last_invoice())).result);
  const ids = Array.from({ length: last }, (_, i) => BigInt(i + 1));
  const invoices = await Promise.all(ids.map((invoice_id) => retry(() => cf.invoice({ invoice_id }))));
  return [...new Set(invoices.map((t) => t.result.token))];
}

/** First ledger worth scanning: the deploy ledger, or the oldest one the RPC still keeps. */
export async function scanStart(server, cfg) {
  const health = await server.getHealth();
  return Math.max(cfg.startLedger ?? 0, health.oldestLedger + 1);
}

export const fmt = (stroops, decimals = 7) => {
  const s = BigInt(stroops).toString().padStart(decimals + 1, "0");
  const frac = s.slice(-decimals).replace(/0+$/, "");
  return s.slice(0, -decimals) + (frac ? "." + frac : "");
};
