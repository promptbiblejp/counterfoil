// The shop desk in the browser. Uses the same code as `npm run desk`
// (tools/shop.mjs). Two throwaway testnet keys live in this tab's session
// storage, so a reload keeps the shop; closing the tab forgets them.
import { TESTNET } from "../tools/core.mjs";
import { EXPLORER, ERRORS, contractErrorCode } from "../tools/flow.mjs";
import { desk, customer, deskView, fund, toStroops, STATUS } from "../tools/shop.mjs";

const sdk = window.StellarSdk;
const $ = (id) => document.getElementById(id);
const STORE = "counterfoil-shop";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
const link = (href, ...kids) => h("a", { href, target: "_blank", rel: "noopener" }, ...kids);
const tx = (hash, text = "transaction") => link(`${EXPLORER}/tx/${hash}`, text);
const who = (address) => link(`${EXPLORER}/account/${address}`, h("code", {}, short(address, 4)));

function xlm(v) {
  const neg = BigInt(v) < 0n;
  const s = (neg ? -BigInt(v) : BigInt(v)).toString().padStart(8, "0");
  const whole = s.slice(0, -7).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const frac = s.slice(-7).replace(/0+$/, "");
  return `${neg ? "-" : ""}${whole}${frac ? "." + frac : ""} XLM`;
}
function span(secs) {
  if (secs < 90) return `${Math.max(5, Math.round(secs / 5) * 5)} s`;
  if (secs < 5400) return `${Math.round(secs / 60)} min`;
  if (secs < 172800) return `${Math.round(secs / 3600)} h`;
  return `${Math.round(secs / 86400)} days`;
}
function qr(text) {
  const q = window.qrcode(0, "M");
  q.addData(text);
  q.make();
  const box = h("div", { class: "qr", role: "img", "aria-label": "QR code of the deposit address" });
  box.innerHTML = q.createSvgTag({ cellSize: 3, margin: 2, scalable: true });
  return box;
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

// ---- state ----
let cfg, shop, buyer, view;
let busy = false;
let saved = { notes: {}, log: [] };
const save = () => sessionStorage.setItem(STORE, JSON.stringify(saved));

function log(text, hash) {
  saved.log.push({ text, hash, at: new Date().toLocaleTimeString() });
  save();
  renderLog();
}
function renderLog() {
  $("log").replaceChildren(
    ...saved.log
      .slice()
      .reverse()
      .map((e) => h("li", {}, h("span", { class: "muted" }, `${e.at} `), e.text, e.hash ? [" · ", tx(e.hash)] : null)),
  );
}

/** A sentence for whatever went wrong; contract refusals are named. */
function explain(e) {
  const text = String(e?.message ?? e);
  const code = contractErrorCode(text);
  if (code) return `The contract refused: #${code} ${ERRORS[code] ?? "unknown"}.`;
  return `${text.split("\n")[0].slice(0, 200)}. Testnet may be busy — try again.`;
}

function setBusy(on, text = "") {
  busy = on;
  $("status").textContent = text;
  for (const b of document.querySelectorAll("#desk button, #desk input, #desk select")) b.disabled = on || b.dataset.off === "1";
}

/** Run one desk action: one at a time, errors shown as a sentence, the desk re-read after. */
async function act(text, fn) {
  if (busy) return;
  $("error").hidden = true;
  setBusy(true, text);
  try {
    await fn();
  } catch (e) {
    $("error").hidden = false;
    $("error").textContent = explain(e);
  }
  try {
    await refresh();
  } catch (e) {
    // The action itself is done; only the re-read failed. The timer reads again in a moment.
    if ($("error").hidden) {
      $("error").hidden = false;
      $("error").textContent = explain(e);
    }
  } finally {
    setBusy(false);
  }
}

/** Read the desk again until `done(view)` holds: events trail the ledger by a moment. */
async function until(done) {
  for (let i = 0; i < 30; i++) {
    await refresh();
    if (done(view)) return;
    await sleep(1500);
  }
}

async function refresh() {
  view = deskView(await shop.read(saved.notes));
  render();
}

// ---- rendering ----
let drawn = "";
function render() {
  // Draw only when something changed, so a selection or an open QR is not disturbed by the timer.
  const sig = JSON.stringify(view, (k, v) => (typeof v === "bigint" ? String(v) : k === "latestLedger" ? undefined : v));
  if (sig === drawn) return;
  drawn = sig;

  $("stamp").className = `stamp ${view.ok ? "ok" : "bad"}`;
  $("stamp").textContent = view.ok ? "Books match" : "Mismatch";
  $("shop-facts").replaceChildren(
    h("li", {}, "Contract ", link(`${EXPLORER}/contract/${shop.contractId}`, h("code", {}, short(shop.contractId, 8))), " — you are owner and recorder ", who(shop.account)),
    h("li", {}, "Test customer ", who(buyer.account), " — pays with plain token transfers"),
    h("li", {}, h("b", {}, view.transfers), ` transfer ${view.transfers === 1 ? "event" : "events"} read from the token contract, `, h("b", {}, view.entries), ` chain ${view.entries === 1 ? "entry" : "entries"} replayed in this page`),
    h("li", {}, h("a", { href: `./?contract=${shop.contractId}&from=${shop.startLedger}`, target: "_blank", rel: "noopener" }, "Public books of this shop"), " — the read-only page anyone can open to re-check you"),
    ...view.problems.map((p) => h("li", { class: "problem" }, p)),
  );

  const stat = (label, value, note) => h("div", { class: "stat" }, h("div", { class: "label" }, label), h("div", { class: "value" }, value), note ? h("div", { class: "note" }, note) : null);
  $("money").replaceChildren(
    stat("Held by the contract", xlm(view.held)),
    stat("You can withdraw", xlm(view.available), "booked against invoices"),
    stat("Arrived, not booked", xlm(view.arrived), `${view.inbox.length} waiting below`),
    stat("Held for its sender", xlm(view.toSendBack), "matched no invoice"),
    stat("Withdrawn so far", xlm(view.withdrawn)),
    stat("Sent back so far", xlm(view.sentBack)),
  );
  $("withdraw").textContent = view.available > 0n ? `Withdraw ${xlm(view.available)}` : "Nothing to withdraw yet";
  $("withdraw").dataset.off = view.available > 0n ? "0" : "1";

  $("arrivals-count").textContent = view.inbox.length ? `· ${view.inbox.length}` : "";
  $("inbox").replaceChildren(
    ...(view.inbox.length
      ? view.inbox.map((d) =>
          h(
            "li",
            { class: "arrival" },
            h("div", { class: "what" }, h("b", {}, xlm(d.amount)), " from ", who(d.from), " · ", tx(d.txHash, "transfer")),
            h(
              "div",
              { class: d.plan.matched ? "will ok" : "will held" },
              d.plan.matched
                ? `Booking it credits invoice No. ${d.plan.invoiceId}: ${STATUS[d.plan.status].toLowerCase()}${d.plan.left > 0n ? `, ${xlm(d.plan.left)} still due` : d.plan.left < 0n ? `, over by ${xlm(-d.plan.left)}` : ""}.`
                : `Booking it holds the money for its sender: ${d.plan.why}.`,
            ),
            h("button", { type: "button", onclick: () => book([d]) }, "Book it"),
          ),
        )
      : [h("li", { class: "muted" }, "Nothing waiting. Have the test customer pay an invoice below.")]),
  );
  $("book-all").hidden = view.inbox.length < 2;

  $("invoices").replaceChildren(...(view.invoices.length ? view.invoices.map(card) : [h("p", { class: "muted" }, "No invoices yet. Issue the first one above.")]));

  $("delay").textContent = `On this shop the wait is ${view.delay} ledgers, about ${span(view.delay * 5)}.`;
  $("loose").replaceChildren(
    ...(view.loose.length
      ? view.loose.map((b) =>
          h(
            "li",
            {},
            h("b", {}, xlm(b.amount)),
            " from ",
            who(b.from),
            b.invoiceId ? ` · sent to number ${b.invoiceId}` : " · no number",
            " · ",
            tx(b.txHash, "transfer"),
            b.refunded
              ? h("span", { class: "tag done" }, "sent back")
              : [h("span", { class: "tag late" }, b.ready ? "can go back now" : `can go back in about ${span(b.wait * 5)}`), " ", h("button", { type: "button", class: "ghost", onclick: () => sendBack(b) }, b.ready ? "Send it back" : "Try to send it back now")],
          ),
        )
      : [h("li", { class: "muted" }, "None.")]),
  );
  if (busy) setBusy(true, $("status").textContent);
}

function card(inv) {
  const status = STATUS[inv.status];
  const addr = shop.addressOf(inv.id);
  const pct = Math.min(100, Number((inv.paid * 100n) / inv.amount));
  const secs = (inv.due_ledger - view.latestLedger) * 5;
  const open = !inv.cancelled && inv.left > 0n;
  // What the customer still has to send: arrivals that only wait to be booked already count.
  const coming = inv.waiting.reduce((n, d) => n + d.amount, 0n);
  const owed = inv.left - coming;
  const half = owed / 2n;
  return h(
    "article",
    { class: `ticket s-${status.toLowerCase()}` },
    h(
      "div",
      { class: "stub" },
      h("div", { class: "no" }, "No. ", h("b", {}, String(inv.id).padStart(4, "0"))),
      h("div", { class: `pill ${status.toLowerCase()}` }, status),
      h("div", { class: "amount" }, xlm(inv.amount).replace(" XLM", ""), h("span", {}, " XLM")),
      h("div", { class: "bar", "aria-hidden": "true" }, h("i", { style: `width:${pct}%` })),
      h(
        "dl",
        {},
        h("dt", {}, "Paid"),
        h("dd", {}, xlm(inv.paid)),
        open ? [h("dt", {}, "Still due"), h("dd", {}, xlm(inv.left))] : null,
        inv.left < 0n ? [h("dt", {}, "Over by"), h("dd", {}, xlm(-inv.left))] : null,
        inv.paid_late > 0n ? [h("dt", {}, "Paid late"), h("dd", {}, xlm(inv.paid_late))] : null,
      ),
      inv.note ? h("div", { class: "for" }, inv.note) : null,
      h("div", { class: "due" }, secs >= 0 ? `due in about ${span(secs)}` : `was due about ${span(-secs)} ago`),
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
          inv.payments.length === 0 && inv.waiting.length === 0 ? h("p", { class: "muted" }, "None yet.") : null,
          h(
            "ul",
            {},
            inv.payments.map((b) => h("li", {}, h("b", {}, xlm(b.amount)), " from ", who(b.from), b.ledger > inv.due_ledger ? h("span", { class: "tag late" }, "late") : null, " · ", tx(b.bookedInTx, `booking #${b.seq}`))),
            inv.waiting.map((d) => h("li", { class: "waiting" }, h("b", {}, xlm(d.amount)), " arrived, not booked yet · ", tx(d.txHash, "transfer"))),
          ),
          h(
            "p",
            { class: "acts" },
            open && owed > 0n ? h("button", { type: "button", onclick: () => pay(inv, owed) }, `Customer pays ${xlm(owed)}`) : null,
            open && owed > 0n && half > 0n ? h("button", { type: "button", class: "ghost", onclick: () => pay(inv, half) }, "Customer pays half") : null,
            open && owed <= 0n ? h("span", { class: "muted" }, "The payment has arrived. Book it under Arrivals.") : null,
            inv.cancelled ? h("button", { type: "button", class: "ghost", onclick: () => pay(inv, inv.amount) }, "Customer pays it anyway") : null,
            !inv.cancelled && inv.payments.length === 0 ? h("button", { type: "button", class: "ghost", onclick: () => cancel(inv) }, "Cancel invoice") : null,
          ),
        ),
      ),
    ),
  );
}

// ---- actions ----
const issue = (amount, note, hours) =>
  act("Issuing the invoice…", async () => {
    const r = await shop.issue({ amount, note, hours });
    if (note.trim()) saved.notes[String(r.id)] = note.trim();
    log(`Invoice No. ${r.id} issued for ${xlm(amount)}${note.trim() ? ` — ${note.trim()}` : ""}`, r.hash);
    $("amount").value = "";
    $("note").value = "";
  });

const pay = (inv, amount) =>
  act(`The customer is paying ${xlm(amount)} to invoice No. ${inv.id}…`, async () => {
    const before = view.inbox.length;
    const r = await buyer.pay(shop.addressOf(inv.id), amount);
    log(`Customer sent ${xlm(amount)} to the address of invoice No. ${inv.id}`, r.hash);
    await until((v) => v.inbox.length > before);
  });

const stray = () =>
  act("The customer is sending 1 XLM with no invoice number…", async () => {
    const before = view.inbox.length;
    const r = await buyer.pay(shop.contractId, toStroops("1"));
    log("Customer sent 1 XLM to the bare contract address, with no invoice number", r.hash);
    await until((v) => v.inbox.length > before);
  });

const book = (list) =>
  act(list.length > 1 ? `Booking ${list.length} arrivals…` : "Booking the arrival…", async () => {
    const before = view.entries;
    for (const d of list) {
      const r = await shop.book(d);
      log(`Booked ${xlm(d.amount)}: ${r.value ? `credited to invoice No. ${d.invoiceId}` : "held for its sender"}`, r.hash);
    }
    await until((v) => v.entries >= before + list.length);
  });

const withdraw = () =>
  act(`Withdrawing ${xlm(view.available)}…`, async () => {
    const amount = view.available;
    const r = await shop.withdraw(amount);
    log(`Withdrew ${xlm(amount)} to the owner`, r.hash);
  });

const cancel = (inv) =>
  act(`Cancelling invoice No. ${inv.id}…`, async () => {
    const r = await shop.cancel(inv.id);
    log(`Invoice No. ${inv.id} cancelled`, r.hash);
  });

const sendBack = (b) =>
  act(`Sending ${xlm(b.amount)} back to ${short(b.from, 4)}…`, async () => {
    try {
      const r = await shop.sendBack(b);
      log(`Sent ${xlm(b.amount)} back to the address it came from`, r.hash);
    } catch (e) {
      const code = contractErrorCode(String(e?.message ?? e));
      if (code) log(`Tried to send ${xlm(b.amount)} back: the contract refused (#${code} ${ERRORS[code]})`);
      throw e;
    }
  });

// ---- opening and closing ----
function start(state) {
  shop = desk(sdk, cfg, sdk.Keypair.fromSecret(state.shop));
  buyer = customer(sdk, cfg, sdk.Keypair.fromSecret(state.buyer));
}

async function show() {
  $("closed").hidden = true;
  $("desk").hidden = false;
  renderLog();
  setBusy(true, "Reading your shop from the network…");
  try {
    await refresh();
  } catch (e) {
    $("error").hidden = false;
    $("error").textContent = explain(e);
  } finally {
    setBusy(false);
  }
  setInterval(() => {
    if (!busy && !document.hidden && shop?.contractId) refresh().catch(() => {});
  }, 10000);
}

async function openShop() {
  $("open").disabled = true;
  const note = (t) => ($("opening").textContent = t);
  try {
    saved = { shop: sdk.Keypair.random().secret(), buyer: sdk.Keypair.random().secret(), notes: {}, log: [] };
    start(saved);
    note(" Funding two throwaway accounts from friendbot…");
    await Promise.all([fund(shop.account), fund(buyer.account)]);
    note(" Deploying your copy of the contract…");
    const r = await shop.open();
    Object.assign(saved, { contractId: r.contractId, startLedger: r.startLedger });
    log(`Shop opened: your own contract, Wasm ${r.wasmHash.slice(0, 12)}…`, r.hash);
    note("");
    await show();
  } catch (e) {
    sessionStorage.removeItem(STORE);
    note(` Stopped: ${explain(e)}`);
    $("open").disabled = false;
  }
}

async function main() {
  const file = await fetch("./counterfoil.json").then((r) => r.json());
  cfg = { ...TESTNET, ...file };
  $("open").addEventListener("click", openShop);
  $("issue").addEventListener("submit", (ev) => {
    ev.preventDefault();
    let amount;
    try {
      amount = toStroops($("amount").value);
    } catch (e) {
      $("error").hidden = false;
      $("error").textContent = e.message;
      $("amount").focus();
      return;
    }
    issue(amount, $("note").value, Number($("hours").value));
  });
  $("withdraw").addEventListener("click", withdraw);
  $("book-all").addEventListener("click", () => book(view.inbox));
  $("stray").addEventListener("click", stray);
  $("close").addEventListener("click", () => {
    sessionStorage.removeItem(STORE);
    location.reload();
  });

  const kept = JSON.parse(sessionStorage.getItem(STORE) ?? "null");
  if (kept?.contractId) {
    saved = kept;
    start(saved);
    shop.resume(saved.contractId, saved.startLedger);
    await show();
  }
}

main().catch((e) => {
  $("opening").textContent = ` Could not start: ${String(e.message ?? e)}`;
});
