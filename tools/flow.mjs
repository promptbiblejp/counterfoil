// The self-serve run: a throwaway testnet account deploys its own copy of the
// contract and plays owner, recorder and payer, so anyone can watch the whole
// flow (and the contract refusing to be cheated) without a wallet.
//
// Works in Node (>= 22) and in the browser: pass in the Stellar SDK module.
// Used by tools/demo.mjs (`npm run demo`) and by try.html.
import { readDeposits, readBookings, audit, depositAddress, hex, unhex } from "./core.mjs";

export const FRIENDBOT = "https://friendbot.stellar.org";
export const EXPLORER = "https://stellar.expert/explorer/testnet";

/** Contract error codes, same numbers as `Error` in contracts/counterfoil/src/lib.rs. */
export const ERRORS = {
  1: "BadAmount",
  2: "DueInPast",
  3: "NoInvoice",
  4: "AlreadyBooked",
  5: "NotBacked",
  6: "FutureLedger",
  7: "NotWithdrawable",
  8: "NoBooking",
  9: "NotRefundable",
  10: "AlreadyCancelled",
  11: "HasPayments",
};

/** Pull the contract error number out of a simulation or transaction error text. */
export function contractErrorCode(text) {
  const m = /Error\(Contract, #(\d+)\)/.exec(String(text ?? ""));
  return m ? Number(m[1]) : null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const XLM = 10_000_000n; // stroops

/** Small wrapper around one keypair: send, simulate and read contract calls. */
export function actor(sdk, server, passphrase, keypair) {
  const pk = keypair.publicKey();
  const build = async (op) =>
    new sdk.TransactionBuilder(await server.getAccount(pk), { fee: "10000", networkPassphrase: passphrase })
      .addOperation(op)
      .setTimeout(120)
      .build();

  /** Sign and send one operation; resolves once it is in a ledger. */
  async function send(op) {
    const tx = await server.prepareTransaction(await build(op));
    tx.sign(keypair);
    const sent = await server.sendTransaction(tx);
    if (sent.status === "ERROR") throw new Error(`transaction ${sent.hash} was rejected by the network`);
    for (let i = 0; i < 60; i++) {
      const got = await server.getTransaction(sent.hash);
      if (got.status === "SUCCESS") {
        return { hash: sent.hash, ledger: got.ledger, value: got.returnValue ? sdk.scValToNative(got.returnValue) : undefined };
      }
      if (got.status === "FAILED") throw new Error(`transaction ${sent.hash} failed`);
      await sleep(1000);
    }
    throw new Error(`transaction ${sent.hash} was not confirmed in time`);
  }

  /** Simulate only. Returns { ok, value } or { ok: false, code, name, error }. Nothing is sent. */
  async function attempt(op) {
    const sim = await server.simulateTransaction(await build(op));
    if (sdk.rpc.Api.isSimulationError(sim)) {
      const code = contractErrorCode(sim.error);
      return { ok: false, code, name: ERRORS[code] ?? "unknown", error: sim.error };
    }
    return { ok: true, value: sim.result ? sdk.scValToNative(sim.result.retval) : undefined };
  }

  const call = (contractId, method, ...args) => new sdk.Contract(contractId).call(method, ...args);
  return { pk, send, attempt, call };
}

/** ScVal helpers for the contract's argument types. */
export function vals(sdk) {
  return {
    addr: (a) => sdk.Address.fromString(a).toScVal(),
    i128: (n) => sdk.nativeToScVal(BigInt(n), { type: "i128" }),
    u64: (n) => sdk.nativeToScVal(BigInt(n), { type: "u64" }),
    u32: (n) => sdk.nativeToScVal(Number(n), { type: "u32" }),
    hash: (hexStr) => sdk.nativeToScVal(unhex(hexStr), { type: "bytes" }),
  };
}

/** Arguments of `record` for one deposit, in the contract's order. */
export function recordArgs(sdk, d) {
  const v = vals(sdk);
  return [v.hash(d.txHash), v.u32(d.eventIndex), v.u32(d.ledger), v.addr(d.token), v.addr(d.from), v.i128(d.amount), v.u64(d.invoiceId)];
}

/** Wasm hash of a deployed contract, so the copy runs exactly the same code. */
export async function wasmHashOf(sdk, server, contractId) {
  const entry = await server.getContractData(contractId, sdk.xdr.ScVal.scvLedgerKeyContractInstance());
  // SDK 17 exposes XDR fields as properties; older ones as methods. Accept both.
  const g = (o, k) => (typeof o[k] === "function" ? o[k]() : o[k]);
  let o = entry.val;
  for (const k of ["value", "val", "instance", "executable", "wasmHash"]) o = g(o, k);
  return hex(o instanceof Uint8Array ? o : g(o, "value"));
}

/** Replay the public events of `contractId` from `startLedger` and compare with its books. */
export async function check(sdk, server, me, contractId, startLedger) {
  const [{ deposits }, bookings, head, count] = await Promise.all([
    readDeposits(sdk, server, contractId, startLedger),
    readBookings(sdk, server, contractId, startLedger),
    me.attempt(me.call(contractId, "head")),
    me.attempt(me.call(contractId, "count")),
  ]);
  const result = await audit(sdk, { deposits, bookings, onchainHead: hex(head.value), onchainCount: count.value });
  return { ...result, deposits, bookings, count: Number(count.value) };
}

/** Wait until the RPC shows `n` transfer events to the contract (events trail the ledger by a moment). */
async function depositsWhen(sdk, server, contractId, startLedger, n) {
  for (let i = 0; i < 30; i++) {
    const { deposits } = await readDeposits(sdk, server, contractId, startLedger);
    if (deposits.length >= n) return deposits.sort((a, b) => a.ledger - b.ledger || a.eventIndex - b.eventIndex);
    await sleep(1500);
  }
  throw new Error("the transfer events did not show up on the RPC in time");
}

/**
 * Run the whole flow on testnet with a fresh account.
 *
 * `cfg` = { rpc, passphrase, contractId } where contractId is the live contract
 * whose Wasm is reused. `report(step)` is called as each step starts and ends:
 *   { n, title, state: "run" | "ok" | "refused" | "caught" | "fail" | "note", detail?, tx?, link? }
 * Returns a summary with the new contract id and both audit results.
 */
export async function runSandbox(sdk, cfg, report = () => {}, { keypair = sdk.Keypair.random(), lie = true, fetchFn = fetch } = {}) {
  const server = new sdk.rpc.Server(cfg.rpc);
  const me = actor(sdk, server, cfg.passphrase, keypair);
  const v = vals(sdk);
  const xlm = sdk.Asset.native().contractId(cfg.passphrase);
  let n = 0;
  const step = async (title, fn) => {
    const k = ++n;
    report({ n: k, title, state: "run" });
    try {
      const out = (await fn()) ?? {};
      report({ n: k, title, state: out.state ?? "ok", ...out });
      return out;
    } catch (e) {
      report({ n: k, title, state: "fail", detail: String(e.message ?? e) });
      throw e;
    }
  };

  await step("Create a throwaway testnet account (friendbot)", async () => {
    const res = await fetchFn(`${FRIENDBOT}/?addr=${me.pk}`);
    if (!res.ok) throw new Error(`friendbot answered ${res.status}`);
    return { detail: me.pk, link: `${EXPLORER}/account/${me.pk}` };
  });

  let contractId, startLedger;
  await step("Deploy your own copy of the contract (same Wasm as the live one)", async () => {
    const wasmHash = await wasmHashOf(sdk, server, cfg.contractId);
    const op = sdk.Operation.createCustomContract({
      address: sdk.Address.fromString(me.pk),
      wasmHash: unhex(wasmHash),
      constructorArgs: [v.addr(me.pk), v.addr(me.pk)], // you are both owner and recorder
    });
    const sent = await me.send(op);
    contractId = sent.value;
    startLedger = sent.ledger;
    return { detail: `${contractId} · wasm ${wasmHash.slice(0, 12)}…`, tx: sent.hash, link: `${EXPLORER}/contract/${contractId}` };
  });

  let invoiceAddr;
  await step("Issue invoice No. 1 for 5 XLM", async () => {
    const due = startLedger + 17_280; // about one day
    const sent = await me.send(me.call(contractId, "create_invoice", v.addr(xlm), v.i128(5n * XLM), v.u32(due), v.hash("00".repeat(32))));
    invoiceAddr = depositAddress(sdk, contractId, sent.value);
    return { detail: `deposit address ${invoiceAddr}`, tx: sent.hash };
  });

  await step("Pay it: a plain token transfer of 5 XLM to that address", async () => {
    const sent = await me.send(me.call(xlm, "transfer", v.addr(me.pk), v.addr(invoiceAddr), v.i128(5n * XLM)));
    return { tx: sent.hash };
  });

  await step("Send 1 XLM to the contract with no invoice number (a stray deposit)", async () => {
    const sent = await me.send(me.call(xlm, "transfer", v.addr(me.pk), v.addr(contractId), v.i128(1n * XLM)));
    return { tx: sent.hash };
  });

  let deposits;
  await step("Recorder: read the two transfer events from the token contract and book them", async () => {
    deposits = await depositsWhen(sdk, server, contractId, startLedger, 2);
    const out = [];
    for (const d of deposits) {
      const sent = await me.send(me.call(contractId, "record", ...recordArgs(sdk, d)));
      out.push(`${Number(d.amount) / 1e7} XLM → ${sent.value ? `invoice #${d.invoiceId}` : "unmatched (refundable)"}`);
      report({ n, title: "", state: "note", tx: sent.hash, detail: out.at(-1) });
    }
    return { detail: out.join(" · ") };
  });

  const paid = deposits.find((d) => d.invoiceId === 1n);
  const stray = deposits.find((d) => d.invoiceId === 0n);
  const refuse = async (title, op, want) =>
    step(title, async () => {
      const r = await me.attempt(op);
      if (r.ok) throw new Error("the contract accepted it — this should not happen");
      if (r.name !== want) throw new Error(`refused with ${r.name} (#${r.code}), expected ${want}`);
      return { state: "refused", detail: `contract error #${r.code} ${r.name}` };
    });

  await refuse("Cheat 1: book the same transfer a second time", me.call(contractId, "record", ...recordArgs(sdk, paid)), "AlreadyBooked");
  await refuse(
    "Cheat 2: book 1 XLM that never arrived",
    me.call(contractId, "record", ...recordArgs(sdk, { ...paid, txHash: "ab".repeat(32), amount: 1n * XLM })),
    "NotBacked",
  );
  await refuse(
    "Cheat 3: owner withdraws 6 XLM although only 5 belong to an invoice",
    me.call(contractId, "withdraw", v.addr(xlm), v.addr(me.pk), v.i128(6n * XLM)),
    "NotWithdrawable",
  );
  await refuse(
    "Cheat 4: “refund” a payment that settled an invoice",
    me.call(contractId, "refund", v.hash(paid.txHash), v.u32(paid.eventIndex)),
    "NotRefundable",
  );

  await step("Refund the stray deposit — it can only go back to its sender", async () => {
    const sent = await me.send(me.call(contractId, "refund", v.hash(stray.txHash), v.u32(stray.eventIndex)));
    return { tx: sent.hash };
  });

  await step("Owner withdraws the 5 XLM that were booked against the invoice", async () => {
    const sent = await me.send(me.call(contractId, "withdraw", v.addr(xlm), v.addr(me.pk), v.i128(5n * XLM)));
    return { tx: sent.hash };
  });

  let honest;
  await step("Independent check: replay the public events and compare with the contract", async () => {
    honest = await check(sdk, server, me, contractId, startLedger);
    if (!honest.ok) throw new Error(`expected a match, got: ${honest.problems.join("; ")}`);
    return { detail: `BOOKS MATCH · ${honest.deposits.length} transfers, ${honest.checked} bookings, head ${honest.head.slice(0, 16)}…` };
  });

  let lied = null;
  if (lie) {
    await step("Now the recorder lies: 1 more XLM arrives, and it books it under a made-up transfer", async () => {
      const pay = await me.send(me.call(xlm, "transfer", v.addr(me.pk), v.addr(invoiceAddr), v.i128(1n * XLM)));
      const real = (await depositsWhen(sdk, server, contractId, startLedger, 3)).find((d) => d.txHash === pay.hash);
      // The money is real, so the contract's balance rule lets it through. Only the public record can tell.
      const fake = await me.send(me.call(contractId, "record", ...recordArgs(sdk, { ...real, txHash: "cd".repeat(32) })));
      return { tx: fake.hash, detail: "the contract accepts it: the amount is backed by real money" };
    });
    await step("Independent check again — the lie must show up", async () => {
      lied = await check(sdk, server, me, contractId, startLedger);
      if (lied.ok) throw new Error("the check did not notice the made-up booking");
      return { state: "caught", detail: `MISMATCH, as it should be · ${lied.problems[0]} · ${lied.pending.length} real deposit left unbooked` };
    });
  }

  return { account: me.pk, contractId, startLedger, invoiceAddr, honest, lied, steps: n };
}
