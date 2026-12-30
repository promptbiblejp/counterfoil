// Self-serve run in the browser. Uses the same flow as `npm run demo`
// (tools/flow.mjs). The throwaway key lives in this tab's memory only.
import { TESTNET } from "../tools/core.mjs";
import { runSandbox, EXPLORER } from "../tools/flow.mjs";

const sdk = window.StellarSdk;
const $ = (id) => document.getElementById(id);
const LABEL = { run: "…", ok: "ok", refused: "refused", caught: "caught", fail: "failed" };

function el(tag, attrs = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) if (v != null && v !== false) e.setAttribute(k, v);
  for (const kid of kids.flat()) if (kid != null && kid !== false) e.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  return e;
}
const txLink = (hash, text = "transaction") => el("a", { href: `${EXPLORER}/tx/${hash}`, target: "_blank", rel: "noopener" }, text);

const rows = new Map();
function report(s) {
  if (s.state === "note") {
    // An extra transaction inside the current step.
    rows.get(s.n)?.querySelector(".more").append(el("div", {}, s.detail, " · ", txLink(s.tx)));
    return;
  }
  let li = rows.get(s.n);
  if (!li) {
    li = el("li", {}, el("span", { class: "state" }), el("span", { class: "title" }, s.title), el("div", { class: "more muted" }));
    rows.set(s.n, li);
    $("steps").append(li);
    li.scrollIntoView({ block: "nearest" });
  }
  li.className = s.state;
  li.querySelector(".state").textContent = LABEL[s.state];
  if (s.state === "run") return;
  const more = li.querySelector(".more");
  if (s.detail) more.append(el("div", {}, s.link ? el("a", { href: s.link, target: "_blank", rel: "noopener" }, s.detail) : s.detail));
  if (s.tx) more.append(el("div", {}, txLink(s.tx)));
}

function stamp(id, ok, okText, badText) {
  $(id).className = `stamp ${ok ? "ok" : "bad"}`;
  $(id).textContent = ok ? okText : badText;
}

async function run() {
  $("run").disabled = true;
  $("error").hidden = true;
  $("result").hidden = true;
  $("steps").replaceChildren();
  rows.clear();
  const t0 = Date.now();
  const tick = setInterval(() => ($("clock").textContent = ` ${Math.round((Date.now() - t0) / 1000)} s`), 500);
  try {
    const file = await fetch("./counterfoil.json").then((r) => r.json());
    const r = await runSandbox(sdk, { ...TESTNET, ...file }, report);
    $("result").hidden = false;
    stamp("stamp-honest", r.honest.ok, "Books match", "Mismatch");
    // After the lie, a red stamp is the correct outcome.
    $("stamp-lie").className = "stamp bad";
    $("stamp-lie").textContent = r.lied && !r.lied.ok ? "Lie caught" : "Lie missed";
    stamp("stamp-fixed", r.fixed?.ok === true, "Put right", "Not put right");
    $("facts").replaceChildren(
      el("li", {}, "Your contract: ", el("a", { href: `${EXPLORER}/contract/${r.contractId}`, target: "_blank", rel: "noopener" }, el("code", {}, r.contractId))),
      el("li", {}, `Honest run: ${r.honest.deposits.length} transfers and ${r.honest.checked} bookings replayed, chain head `, el("code", {}, `${r.honest.head.slice(0, 20)}…`)),
      el("li", {}, "After the lie: ", el("b", {}, r.lied.problems[0]), ". The refund to that address was refused."),
      el("li", {}, `After the owner's strike-out: ${r.fixed.live.length} bookings count, ${r.fixed.struck.length} struck out, and the books match again. Both stray deposits went back to the address their transfer came from.`),
      el("li", {}, el("a", { href: `./?contract=${r.contractId}&from=${r.startLedger}` }, "Open the full dashboard on your contract"), " — it shows the same result and the struck-out booking, computed again from scratch."),
      el("li", { class: "muted" }, `${r.steps} steps in ${Math.round((Date.now() - t0) / 1000)} s. Run it again for a fresh account and a fresh contract.`),
    );
    $("result").scrollIntoView({ block: "nearest" });
  } catch (e) {
    $("error").hidden = false;
    $("error").textContent = `Stopped: ${e.message ?? e}. Testnet or friendbot may be busy — press the button to try again with a fresh account.`;
  } finally {
    clearInterval(tick);
    $("run").disabled = false;
    $("run").textContent = "Run it again";
  }
}

$("run").addEventListener("click", run);
