// Counterfoil dashboard. Read-only: it holds no key and sends no transaction.
// Everything shown here is read from the public Soroban RPC, and the audit is
// recomputed in this browser with the same code the CLI verifier uses.
import { TESTNET, readDeposits, readBookings, withArchive, audit, depositAddress, hex, unhex, patiently } from "../tools/core.mjs";

const sdk = window.StellarSdk;
const $ = (id) => document.getElementById(id);
const STATUS = ["Open", "Partial", "Paid", "Overpaid", "Cancelled"];
const EXPLORER = "https://stellar.expert/explorer/testnet";

function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") el.className = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (v !== false && v != null) el.setAttribute(k, v);
  }
  for (const kid of kids.flat()) {
    if (kid == null || kid === false) continue;
    el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

const short = (s, n = 6) => (s.length > n * 2 + 1 ? `${s.slice(0, n)}…${s.slice(-n)}` : s);
const u64 = (n) => sdk.nativeToScVal(BigInt(n), { type: "u64" });

function fmt(v, decimals) {
  const neg = BigInt(v) < 0n;
  const s = (neg ? -BigInt(v) : BigInt(v)).toString().padStart(decimals + 1, "0");
  const whole = s.slice(0, s.length - decimals).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const frac = decimals ? s.slice(-decimals).replace(/0+$/, "") : "";
  return (neg ? "-" : "") + whole + (frac ? "." + frac : "");
}

let cfg, server, archive;
const tokenInfo = new Map();

// Simulate a read-only contract call. Nothing is signed or sent.
const VIEWER = new sdk.Account("GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF", "0");
async function view(contractId, method, ...args) {
  const tx = new sdk.TransactionBuilder(VIEWER, { fee: "100", networkPassphrase: cfg.passphrase })
    .addOperation(new sdk.Contract(contractId).call(method, ...args))
    .setTimeout(30)
    .build();
  const sim = await patiently(() => server.simulateTransaction(tx));
  if (sim.error) throw new Error(sim.error);
  return sdk.scValToNative(sim.result.retval);
}

async function token(id) {
  if (!tokenInfo.has(id)) {
    const [symbol, decimals] = await Promise.all([view(id, "symbol"), view(id, "decimals")]);
    tokenInfo.set(id, { symbol: symbol === "native" ? "XLM" : symbol, decimals: Number(decimals) });
  }
  return tokenInfo.get(id);
}

function copyButton(text, label = "Copy") {
  const b = h("button", { class: "ghost", type: "button" }, label);
  b.addEventListener("click", async () => {
    await navigator.clipboard.writeText(text);
    b.textContent = "Copied";
    setTimeout(() => (b.textContent = label), 1200);
  });
  return b;
}

/** A payer's address, linked to the account on the explorer. */
function who(address) {
  return h("a", { href: `${EXPLORER}/account/${address}`, target: "_blank", rel: "noopener" }, h("code", {}, short(address, 4)));
}

function qr(text) {
  const q = window.qrcode(0, "M");
  q.addData(text);
  q.make();
  const box = h("div", { class: "qr", role: "img", "aria-label": "QR code of the deposit address" });
  box.innerHTML = q.createSvgTag({ cellSize: 3, margin: 2, scalable: true });
  return box;
}

/** A stretch of seconds in words. */
function span(secs) {
  if (secs < 90) return `${Math.round(secs)} s`;
  if (secs < 5400) return `${Math.round(secs / 60)} min`;
  return `${(secs / 3600).toFixed(1)} h`;
}

/** Tag of an unmatched deposit: can it be sent back yet? */
function refundWhen(dueLedger, latest) {
  return latest >= dueLedger ? "can be sent back" : `can be sent back in about ${span((dueLedger - latest) * 5)}`;
}

function dueText(dueLedger, latest) {
  const secs = (dueLedger - latest) * 5;
  const days = Math.abs(secs) / 86400;
  const hours = Math.abs(secs) / 3600;
  const span = days >= 1 ? `${days.toFixed(1)} days` : hours >= 1 ? `${Math.round(hours)} h` : `${Math.max(1, Math.round(hours * 60))} min`;
  return secs >= 0 ? `due in about ${span}` : `was due about ${span} ago`;
}

function invoiceCard(inv, ctx) {
  const t = ctx.tokens.get(inv.token);
  const addr = depositAddress(sdk, cfg.contractId, inv.id);
  const status = STATUS[inv.status];
  const left = inv.amount - inv.paid;
  const pct = Math.min(100, Number((inv.paid * 100n) / inv.amount));
  const payments = ctx.bookings.filter((b) => b.matched && b.invoiceId === inv.id);
  // A transfer in another token than the invoice asks for will be booked as unmatched, not here.
  const waiting = ctx.pending.filter((d) => d.invoiceId === inv.id && d.token === inv.token);
  const cli = `stellar contract invoke --id ${inv.token} --source <you> --network testnet --send=yes -- transfer --from <you> --to ${addr} --amount ${left > 0n ? left : inv.amount}`;

  return h(
    "article",
    { class: `ticket s-${status.toLowerCase()}` },
    h(
      "div",
      { class: "stub" },
      h("div", { class: "no" }, "No. ", h("b", {}, String(inv.id).padStart(4, "0"))),
      h("div", { class: `pill ${status.toLowerCase()}` }, status),
      h("div", { class: "amount" }, fmt(inv.amount, t.decimals), h("span", {}, ` ${t.symbol}`)),
      h("div", { class: "bar", "aria-hidden": "true" }, h("i", { style: `width:${pct}%` })),
      h(
        "dl",
        {},
        h("dt", {}, "Paid"),
        h("dd", {}, `${fmt(inv.paid, t.decimals)} ${t.symbol}`),
        left > 0n && !inv.cancelled ? [h("dt", {}, "Still due"), h("dd", {}, `${fmt(left, t.decimals)} ${t.symbol}`)] : null,
        left < 0n ? [h("dt", {}, "Over by"), h("dd", {}, `${fmt(-left, t.decimals)} ${t.symbol}`)] : null,
        inv.paid_late > 0n ? [h("dt", {}, "Paid late"), h("dd", {}, `${fmt(inv.paid_late, t.decimals)} ${t.symbol}`)] : null,
      ),
      h("div", { class: "due" }, `Ledger ${inv.due_ledger} · ${dueText(inv.due_ledger, ctx.latestLedger)}`),
    ),
    h(
      "div",
      { class: "body" },
      h("div", { class: "label" }, "Deposit address for this invoice"),
      h("div", { class: "addr" }, h("code", {}, addr), copyButton(addr)),
      h(
        "div",
        { class: "row" },
        qr(addr),
        h(
          "div",
          { class: "pays" },
          h("div", { class: "label" }, "Payments"),
          payments.length === 0 && waiting.length === 0 ? h("p", { class: "muted" }, "None yet.") : null,
          h(
            "ul",
            {},
            payments.map((b) =>
              h(
                "li",
                {},
                h("b", {}, `${fmt(b.amount, t.decimals)} ${t.symbol}`),
                " from ",
                who(b.from),
                b.ledger > inv.due_ledger ? h("span", { class: "tag late" }, "late") : null,
                " · ",
                h("a", { href: `${EXPLORER}/tx/${b.txHash}`, target: "_blank", rel: "noopener" }, `booking #${b.seq}`),
              ),
            ),
            waiting.map((d) =>
              h(
                "li",
                { class: "waiting" },
                h("b", {}, `${fmt(d.amount, t.decimals)} ${t.symbol}`),
                " arrived, not booked yet · ",
                h("a", { href: `${EXPLORER}/tx/${d.txHash}`, target: "_blank", rel: "noopener" }, "transfer"),
              ),
            ),
          ),
          left > 0n && !inv.cancelled
            ? h(
                "details",
                { open: inv.paid === 0n ? "" : null },
                h("summary", {}, "Pay it yourself"),
                h(
                  "p",
                  { class: "try" },
                  "This invoice is open on testnet. Send any amount to its address with the Stellar CLI (30 or newer) and a friendbot-funded account, then press “Check again”. The page finds your transfer on the network and lists it as “arrived, not booked yet”; it becomes a booking the next time the recorder runs.",
                ),
                h("pre", {}, cli),
                copyButton(cli, "Copy command"),
              )
            : null,
        ),
      ),
    ),
  );
}

function stat(label, value, note) {
  return h("div", { class: "stat" }, h("div", { class: "label" }, label), h("div", { class: "value" }, value), note ? h("div", { class: "note" }, note) : null);
}

async function load() {
  $("recheck").disabled = true;
  $("stamp").className = "stamp checking";
  $("stamp").textContent = "Checking…";
  try {
    const health = await patiently(() => server.getHealth());
    const start = Math.max(cfg.startLedger ?? 0, health.oldestLedger + 1);
    const [live, liveBookings, headRaw, count, last] = await Promise.all([
      readDeposits(sdk, server, cfg.contractId, start),
      readBookings(sdk, server, cfg.contractId, start),
      view(cfg.contractId, "head"),
      view(cfg.contractId, "count"),
      view(cfg.contractId, "last_invoice"),
    ]);
    // Ledgers a refund waits after the booking (0 on a deployment without that rule).
    const delay = Number(await view(cfg.contractId, "refund_delay").catch(() => 0));
    const { latestLedger } = live;
    // Events older than the RPC keeps come from archive.json, if there is one.
    const { deposits: merged, bookings: entries, archived } = withArchive(cfg.contractId, { deposits: live.deposits, bookings: liveBookings }, archive);
    const head = hex(headRaw);
    const invoices = await Promise.all(
      Array.from({ length: Number(last) }, async (_, i) => {
        const id = BigInt(i + 1);
        const [inv, status] = await Promise.all([view(cfg.contractId, "invoice", u64(id)), view(cfg.contractId, "status", u64(id))]);
        return { ...inv, id, status: Number(status) };
      }),
    );
    // Only transfers of a token an invoice asks for (or a booking names) are deposits:
    // anyone can publish a "transfer" event from a contract of their own.
    const result = await audit(sdk, { deposits: merged, bookings: entries, onchainHead: head, onchainCount: count, tokens: invoices.map((i) => i.token) });
    const deposits = result.deposits;
    const ignored = result.foreign.length + live.malformed;
    // Bookings that count. The ones the owner struck out are listed separately.
    const bookings = result.live;

    const tokenIds = [...new Set([...invoices.map((i) => i.token), ...deposits.map((d) => d.token), ...entries.filter((e) => e.kind !== "void").map((e) => e.token)])];
    // A token that does not answer is shown by its address, in raw units.
    const tokens = new Map(await Promise.all(tokenIds.map(async (id) => [id, await token(id).catch(() => ({ symbol: short(id, 4), decimals: 0 }))])));
    const ctx = { bookings, pending: result.pending, tokens, latestLedger };

    // Headline numbers
    const payers = new Set(bookings.map((b) => b.from)).size;
    const symbols = [...tokens.values()].map((k) => k.symbol);
    const n = (count, one, many) => `${count} ${count === 1 ? one : many}`;
    $("counts").textContent = `${n(invoices.length, "invoice", "invoices")} · ${n(bookings.length, "payment", "payments")} booked from ${n(payers, "address", "addresses")} · ${symbols.join(" and ")}`;

    // Audit stamp
    $("stamp").className = `stamp ${result.ok ? "ok" : "bad"}`;
    $("stamp").textContent = result.ok ? "Books match" : "Mismatch";
    const facts = [
      h("li", {}, h("b", {}, deposits.length), ` transfer ${deposits.length === 1 ? "event" : "events"} to the contract, read from the token contracts`),
      h("li", {}, h("b", {}, result.checked), ` chain ${result.checked === 1 ? "entry" : "entries"} replayed${result.fromGenesis ? " from the first one" : ""}; the contract says `, h("b", {}, String(count))),
      result.struck.length > 0 ? h("li", {}, h("b", {}, result.struck.length), ` ${result.struck.length === 1 ? "booking was" : "bookings were"} struck out by the owner and ${result.struck.length === 1 ? "does" : "do"} not count`) : null,
      h("li", {}, h("b", {}, result.pending.length), ` ${result.pending.length === 1 ? "deposit" : "deposits"} waiting to be booked`),
      ignored > 0 ? h("li", { class: "muted" }, `${ignored} "transfer" ${ignored === 1 ? "event" : "events"} from contracts that are not the token of any invoice ${ignored === 1 ? "was" : "were"} ignored`) : null,
      h("li", {}, "Chain head ", h("code", { title: head }, short(head, 10))),
      h("li", { class: "muted" }, `Ledgers ${start} – ${latestLedger}, checked in your browser at ${new Date().toLocaleTimeString()}`),
      archived.deposits + archived.bookings > 0
        ? h(
            "li",
            { class: "muted" },
            `The public RPC keeps about seven days of events. ${archived.deposits} transfers and ${archived.bookings} bookings are older than that and were read from `,
            h("a", { href: "./archive.json" }, "archive.json"),
            ". Their hash chain still ends at the head stored in the contract, and each transfer links to its transaction on the explorer.",
          )
        : null,
      ...result.problems.map((p) => h("li", { class: "problem" }, p)),
    ];
    $("audit-facts").replaceChildren(...facts.filter(Boolean));

    // Totals per token
    const totalRows = await Promise.all(
      tokenIds.map(async (id) => {
        const [t, bal] = await Promise.all([
          view(cfg.contractId, "totals", sdk.Address.fromString(id).toScVal()),
          view(id, "balance", sdk.Address.fromString(cfg.contractId).toScVal()).catch(() => 0n),
        ]);
        const k = tokens.get(id);
        const f = (v) => `${fmt(v, k.decimals)} ${k.symbol}`;
        const backed = t.booked <= bal + t.withdrawn + t.refunded;
        return h(
          "div",
          { class: "stats" },
          stat("Held by the contract", f(bal)),
          stat("Booked", f(t.booked), backed ? "≤ held + withdrawn + refunded ✓" : "exceeds what was received ✗"),
          stat("Matched to invoices", f(t.matched)),
          stat("Withdrawn by owner", f(t.withdrawn), `${f(t.matched - t.withdrawn)} available`),
          stat("Refunded to payers", f(t.refunded)),
        );
      }),
    );
    $("totals").replaceChildren(...totalRows);

    // Invoices, newest first
    $("invoices").replaceChildren(
      ...(invoices.length ? invoices.slice().reverse().map((inv) => invoiceCard(inv, ctx)) : [h("p", { class: "muted" }, "No invoices yet.")]),
    );

    // Unmatched deposits
    const loose = bookings.filter((b) => !b.matched);
    const looseRows = await Promise.all(
      loose.map(async (b) => {
        const cur = await view(cfg.contractId, "booking", sdk.nativeToScVal(unhex(b.txHash), { type: "bytes" }), sdk.nativeToScVal(b.eventIndex, { type: "u32" }));
        const k = tokens.get(b.token);
        return h(
          "li",
          {},
          h("b", {}, `${fmt(b.amount, k.decimals)} ${k.symbol}`),
          " from ",
          who(b.from),
          b.invoiceId ? ` · sent to number ${b.invoiceId}` : " · no number",
          h("span", { class: `tag ${cur.refunded ? "done" : "late"}` }, cur.refunded ? "sent back" : refundWhen(Number(cur.booked_at ?? 0) + delay, latestLedger)),
          " · ",
          h("a", { href: `${EXPLORER}/tx/${b.txHash}`, target: "_blank", rel: "noopener" }, "transfer"),
        );
      }),
    );
    $("loose").replaceChildren(...(looseRows.length ? looseRows : [h("li", { class: "muted" }, "None.")]));
    $("delay").textContent = delay > 0 ? `On this contract the wait is ${delay} ledgers, about ${span(delay * 5)}.` : "";

    // Bookings the owner struck out
    $("struck-box").hidden = result.struck.length === 0;
    $("struck").replaceChildren(
      ...result.struck.map((b) => {
        const k = tokens.get(b.token);
        return h(
          "li",
          {},
          `booking #${b.seq}: `,
          h("b", {}, k ? `${fmt(b.amount, k.decimals)} ${k.symbol}` : String(b.amount)),
          " booked as sent by ",
          who(b.from),
          b.matched ? ` to invoice #${b.invoiceId}` : b.invoiceId ? ` to number ${b.invoiceId}` : " with no number",
          " · ",
          h("a", { href: `${EXPLORER}/tx/${b.txHash}`, target: "_blank", rel: "noopener" }, "the transfer"),
          " · ",
          b.struckInTx ? h("a", { href: `${EXPLORER}/tx/${b.struckInTx}`, target: "_blank", rel: "noopener" }, `struck out, entry #${b.struckBySeq}`) : `struck out, entry #${b.struckBySeq}`,
        );
      }),
    );
    $("error").hidden = true;
  } catch (e) {
    $("stamp").className = "stamp bad";
    $("stamp").textContent = "Could not check";
    $("error").hidden = false;
    $("error").textContent = String(e.message ?? e);
  } finally {
    $("recheck").disabled = false;
  }
}

async function main() {
  const file = await fetch("./counterfoil.json").then((r) => r.json());
  // ?contract=C…&from=<ledger> shows another deployment of the same contract,
  // e.g. the private copy made on try.html. `from` is its deploy ledger.
  const query = new URLSearchParams(location.search);
  const override = query.get("contract");
  cfg = { ...TESTNET, ...file, ...(override ? { contractId: override, startLedger: Number(query.get("from")) || 0 } : {}) };
  server = new sdk.rpc.Server(cfg.rpc);
  if (override) $("counts").before(h("p", { class: "try" }, "You are looking at another deployment, not the live books. ", h("a", { href: "./" }, "Back to the live books")));
  archive = await fetch("./archive.json").then((r) => (r.ok ? r.json() : null)).catch(() => null);
  const link = $("contract");
  link.textContent = cfg.contractId;
  link.href = `${EXPLORER}/contract/${cfg.contractId}`;
  $("recheck").addEventListener("click", load);
  await load();
}

main().catch((e) => {
  $("stamp").className = "stamp bad";
  $("stamp").textContent = "Could not check";
  $("error").hidden = false;
  $("error").textContent = String(e.message ?? e);
});
