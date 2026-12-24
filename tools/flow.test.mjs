// node --test tools/
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as sdk from "@stellar/stellar-sdk";
import { ERRORS, actor, contractErrorCode, recordArgs, vals, wasmHashOf } from "./flow.mjs";

const TOKEN = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const CONTRACT = "CDZRVOJQYBXYLTL4UEOSO4SSZCIQWYC4F5QA5HHCZNTXCKM2EZGTRDVY";
const PASS = "Test SDF Network ; September 2015";

test("the error table is the same as the contract's Error enum", () => {
  const src = readFileSync(new URL("../contracts/counterfoil/src/lib.rs", import.meta.url), "utf8");
  const body = src.slice(src.indexOf("pub enum Error {"), src.indexOf("}", src.indexOf("pub enum Error {")));
  const fromRust = Object.fromEntries([...body.matchAll(/^\s*(\w+) = (\d+),/gm)].map((m) => [Number(m[2]), m[1]]));
  assert.deepEqual(ERRORS, fromRust);
  assert.equal(Object.keys(fromRust).length, 11);
});

test("a contract error number is read out of the host's error text", () => {
  const text = 'HostError: Error(Contract, #5)\n\nEvent log (newest first):\n   0: [Diagnostic Event] topics:[error, Error(Contract, #5)]';
  assert.equal(contractErrorCode(text), 5);
  assert.equal(ERRORS[contractErrorCode(text)], "NotBacked");
});

test("other failures are not mistaken for contract errors", () => {
  assert.equal(contractErrorCode("HostError: Error(Auth, InvalidAction)"), null);
  assert.equal(contractErrorCode(undefined), null);
  assert.equal(contractErrorCode(""), null);
});

test("record arguments are in the contract's order and types", () => {
  const from = sdk.Keypair.random().publicKey();
  const args = recordArgs(sdk, { txHash: "ab".repeat(32), eventIndex: 3, ledger: 6900000, token: TOKEN, from, amount: 50000000n, invoiceId: 8n });
  const native = args.map((a) => sdk.scValToNative(a));
  assert.equal(native.length, 7);
  assert.equal(Buffer.from(native[0]).toString("hex"), "ab".repeat(32));
  assert.deepEqual(native.slice(1), [3, 6900000, TOKEN, from, 50000000n, 8n]);
});

test("amounts beyond 64 bits survive as i128", () => {
  const big = 2n ** 100n + 7n;
  assert.equal(sdk.scValToNative(vals(sdk).i128(big)), big);
  assert.equal(sdk.scValToNative(vals(sdk).u64(2n ** 63n)), 2n ** 63n);
});

test("an address value accepts accounts, contracts and muxed contract addresses", () => {
  const v = vals(sdk);
  const w = sdk.encodeMuxedContractAddress(CONTRACT, "8");
  for (const a of [sdk.Keypair.random().publicKey(), CONTRACT, w]) assert.ok(v.addr(a).toXDR("base64").length > 0);
  // The muxed form is a different value than the bare contract address: it carries the invoice number.
  assert.notEqual(v.addr(w).toXDR("base64"), v.addr(CONTRACT).toXDR("base64"));
});

test("the Wasm hash is read from property-style and method-style entries", async () => {
  const hash = Uint8Array.from({ length: 32 }, (_, i) => i);
  const want = Buffer.from(hash).toString("hex");
  const props = { val: { value: { val: { instance: { executable: { wasmHash: { value: hash } } } } } } };
  const methods = { val: { value: () => ({ val: () => ({ instance: () => ({ executable: () => ({ wasmHash: () => hash }) }) }) }) } };
  for (const entry of [props, methods]) {
    const server = { getContractData: async () => entry };
    assert.equal(await wasmHashOf(sdk, server, CONTRACT), want);
  }
});

/** A stand-in RPC server that answers from a script. */
function fakeServer(kp, script) {
  const sent = [];
  return {
    sent,
    getAccount: async () => new sdk.Account(kp.publicKey(), "7"),
    prepareTransaction: async (tx) => tx,
    simulateTransaction: async () => script.simulate,
    sendTransaction: async (tx) => (sent.push(tx), { status: script.sendStatus ?? "PENDING", hash: "f0".repeat(32) }),
    getTransaction: async () => script.polls.shift(),
  };
}
const op = () => new sdk.Contract(CONTRACT).call("count");

test("a refused simulation is reported with its error name and nothing is sent", async () => {
  const kp = sdk.Keypair.random();
  const server = fakeServer(kp, { simulate: { error: "HostError: Error(Contract, #4)" } });
  const r = await actor(sdk, server, PASS, kp).attempt(op());
  assert.deepEqual({ ok: r.ok, code: r.code, name: r.name }, { ok: false, code: 4, name: "AlreadyBooked" });
  assert.equal(server.sent.length, 0);
});

test("an accepted simulation returns the decoded value", async () => {
  const kp = sdk.Keypair.random();
  const server = fakeServer(kp, { simulate: { result: { retval: sdk.nativeToScVal(12n, { type: "u64" }) } } });
  const r = await actor(sdk, server, PASS, kp).attempt(op());
  assert.deepEqual(r, { ok: true, value: 12n });
});

test("send signs with the given key and waits until the transaction is in a ledger", async () => {
  const kp = sdk.Keypair.random();
  const server = fakeServer(kp, {
    polls: [{ status: "NOT_FOUND" }, { status: "SUCCESS", ledger: 6900123, returnValue: sdk.nativeToScVal(true) }],
  });
  const r = await actor(sdk, server, PASS, kp).send(op());
  assert.deepEqual(r, { hash: "f0".repeat(32), ledger: 6900123, value: true });
  assert.equal(server.sent.length, 1);
  const [sig] = server.sent[0].signatures;
  assert.ok(kp.verify(server.sent[0].hash(), sig.signature ? (typeof sig.signature === "function" ? sig.signature() : sig.signature) : sig));
});

test("a failed or rejected transaction throws instead of passing silently", async () => {
  const kp = sdk.Keypair.random();
  const failed = fakeServer(kp, { polls: [{ status: "FAILED" }] });
  await assert.rejects(actor(sdk, failed, PASS, kp).send(op()), /failed/);
  const rejected = fakeServer(kp, { sendStatus: "ERROR", polls: [] });
  await assert.rejects(actor(sdk, rejected, PASS, kp).send(op()), /rejected/);
});
