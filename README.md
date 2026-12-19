# Counterfoil

**One deposit address per invoice, on a single Soroban contract — with books that anyone can re-check.**

Built for *Stellar Hacks: Full Orbit*. Runs on Stellar testnet.

▶ **Demo video (97 seconds):** https://promptbiblejp.github.io/counterfoil/counterfoil-demo.mp4

## The problem

A merchant who takes payments on Stellar has to know *which invoice* each incoming payment is for. Classic accounts solve this with memos or muxed `M...` accounts. Contracts could not: a payment to a `C...` address carried nothing that says what it was for, so a contract that collects payments needed a custom `pay(invoice_id)` function that ordinary wallets and exchanges cannot call.

Protocol 30 changed that. A contract address can now be **muxed** (`W...`, CAP-84): the same contract, plus a 64-bit number. A plain token `transfer` to a `W...` address delivers the tokens to the contract and publishes the number in the transfer event as `to_muxed_id`.

## What Counterfoil does

- The owner issues an invoice on-chain: token, amount, due ledger.
- The invoice number *is* the mux id, so every invoice has its own deposit address `W(contract, number)`. The payer just sends a normal transfer to it. No custom call, no memo.
- A token transfer does not run the receiving contract, so the contract cannot see deposits by itself. A small **recorder** reads the transfer events and books each one into the contract.
- The contract does **not** take the recorder's word for it. It enforces:

| Rule | What it stops |
| --- | --- |
| One booking per transfer event (tx hash + event index) | Booking the same payment twice |
| Booked total ≤ current balance + withdrawn + refunded, per token | Booking money that never arrived |
| Every booking extends a SHA-256 hash chain stored in the contract | Rewriting or reordering history unnoticed |
| The owner can withdraw only what was booked against an invoice | Spending money that is not the owner's yet |
| A deposit that matches no open invoice can only go back to its sender, and anyone can trigger that | Stray or mistaken payments getting stuck or taken |

- A **verifier** (CLI and the web page) needs no key and trusts nobody: it re-reads the transfer events straight from the token contracts, compares every booking field by field, replays the hash chain, and compares the result with the head stored in the contract. If the recorder ever booked a payment to the wrong invoice or with the wrong amount, it prints `MISMATCH` and says which booking.

Invoice states: `Open`, `Partial`, `Paid`, `Overpaid`, `Cancelled`. Payments that close after the due ledger are counted separately as late.

## Live on testnet

| | |
| --- | --- |
| Dashboard | <https://promptbiblejp.github.io/counterfoil/> |
| Contract | [`CDZRVOJQYBXYLTL4UEOSO4SSZCIQWYC4F5QA5HHCZNTXCKM2EZGTRDVY`](https://stellar.expert/explorer/testnet/contract/CDZRVOJQYBXYLTL4UEOSO4SSZCIQWYC4F5QA5HHCZNTXCKM2EZGTRDVY) |
| Deploy | [`776555af…92aeea`](https://stellar.expert/explorer/testnet/tx/776555afb25382b19a7a81fcaf35a326ab1e44d0d51f4c53376ab4a7ae92aeea) |
| Invoice #1 created (25 XLM) | [`e73830db…1c9007`](https://stellar.expert/explorer/testnet/tx/e73830db57cd90cba5bf9525947d22e8d8e6955ee65243d34c634bbdb81c9007) |
| Payment to invoice #1's `W...` address | [`771e6fef…d5b50f`](https://stellar.expert/explorer/testnet/tx/771e6fef13a26af78f7f3156c86ebc3f2a4f1352304ded76a051369d13d5b50f) |
| Partial payment to invoice #2 (15 of 40 XLM) | [`9408e0b7…aedd48`](https://stellar.expert/explorer/testnet/tx/9408e0b794e41c36c80b34b98472494a726e750dcc75656c15fadc7c51aedd48) |
| Payment to a number with no invoice (999) | [`acea3fde…9d3551`](https://stellar.expert/explorer/testnet/tx/acea3fded171aeb3aab142494c2ccb33a91737e54635fb5ab68015d9939d3551) |
| That stray payment refunded to its sender, triggered by a third party | [`5ee78dfb…bf9e91`](https://stellar.expert/explorer/testnet/tx/5ee78dfbc3e5178acf08e6ab732fadcf5061378fdbdf77da0313860080bf9e91) |
| Owner withdraws the 25 XLM | [`06cc5cc7…c4b31d`](https://stellar.expert/explorer/testnet/tx/06cc5cc748ff709d4ec8623720f66bc1203321442f79e20fa6bfa19d32c4b31d) |

Deposit address of invoice #1: `WDZRVOJQYBXYLTL4UEOSO4SSZCIQWYC4F5QA5HHCZNTXCKM2EZGTQAAAAAAAAAAAAF4LS`

## Run it

Needs Node.js 22.12 or newer.

```sh
git clone https://github.com/promptbiblejp/counterfoil
cd counterfoil
npm install
node tools/verify.mjs
```

```
contract   CDZRVOJQYBXYLTL4UEOSO4SSZCIQWYC4F5QA5HHCZNTXCKM2EZGTRDVY
deposits   3 transfer events to the contract
bookings   3 replayed (from the first booking), 3 on-chain
head       1ae086949b1df6f014f96a4a2e9c349e2ab3885814e053eaf802077659117bc9
RESULT     MATCH — the books agree with the public transfer events
```

The dashboard is live at <https://promptbiblejp.github.io/counterfoil/>. It is a static page, so to run it yourself serve the repository root with any static server and open it:

```sh
python3 -m http.server 5179
# http://localhost:5179/
```

It shows every invoice with its deposit address and QR code, the payments booked against it, the money totals, and the result of the same independent check, recomputed in your browser. It is read-only: it holds no key and sends no transaction. Add `?contract=C...` to look at another deployment.

### Pay an invoice

Any token transfer to the invoice's `W...` address works. With the Stellar CLI (30 or newer), paying 25 XLM to invoice #2:

```sh
stellar contract invoke --id CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC \
  --source <you> --network testnet --send=yes -- \
  transfer --from <you> \
  --to WDZRVOJQYBXYLTL4UEOSO4SSZCIQWYC4F5QA5HHCZNTXCKM2EZGTQAAAAAAAAAAAAINYS \
  --amount 250000000
```

`CDLZ…CYSC` is the testnet contract of native XLM. Run `node tools/verify.mjs` afterwards: the payment shows up as `pending` until the recorder books it.

### Deploy your own

Needs the Stellar CLI (30 or newer) and Rust with the `wasm32v1-none` target.

```sh
cargo test                      # 13 contract tests
npm test                        # 10 tests of the verifier, incl. a lying recorder
./scripts/deploy-testnet.sh     # builds, deploys, writes counterfoil.json
```

The script creates three testnet identities (`cf-owner`, `cf-recorder`, `cf-payer`) and funds them from friendbot. Then:

```sh
# issue an invoice for 25 XLM (returns its number)
stellar contract invoke --id <contract> --source cf-owner --network testnet --send=yes -- \
  create_invoice --token CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC \
  --amount 250000000 --due_ledger <ledger> \
  --reference 0000000000000000000000000000000000000000000000000000000000000000

# run the recorder (put the recorder's secret key in .env, see .env.example)
node --env-file=.env tools/record.mjs --watch
```

## How the pieces fit

```
payer ──transfer(to = W(contract, 7))──▶ token contract ──▶ balance of the contract
                                              │
                                              └─ event: transfer … {amount, to_muxed_id: 7}
                                                        │
                        recorder (tools/record.mjs) ◀───┤───▶ verifier (tools/verify.mjs, web page)
                                 │                                    │
                                 ▼                                    ▼
                 contract.record(tx, index, ledger,        replays the events, recomputes the
                   token, from, amount, 7)                 hash chain, compares with contract.head()
```

- `contracts/counterfoil/src/lib.rs` — the contract (Rust, soroban-sdk 30). `test.rs` has the tests.
- `tools/core.mjs` — shared logic: reading events, the hash chain, the audit. Used by the CLI and the web page alike.
- `tools/record.mjs` — the recorder. `tools/verify.mjs` — the verifier.
- `archive.json` — a saved copy of the events, for when the RPC has dropped them. `tools/archive.mjs` refreshes it.
- `index.html`, `web/` — the dashboard.

Hash chain step, identical in Rust and JavaScript:

```
head' = SHA-256( head | tx_hash | event_index (u32 BE) | ledger (u32 BE)
                 | invoice_id (u64 BE) | amount (i128 BE) | XDR(token) | XDR(from) )
```

## What the contract can and cannot guarantee

- The recorder decides *which* real deposit goes to *which* invoice; the contract cannot read events, so it cannot check that part itself. That is what the verifier is for: a wrong booking is public and provable, and the total can never exceed the money that actually arrived.
- The public testnet RPC keeps about seven days of events. Older ones are read from `archive.json`, a copy saved in this repository, so the replay still starts at the first booking. An altered booking in the archive cannot pass: the hash chain over the bookings has to end at the head stored in the contract, and each booking commits to its transfer's transaction hash, amount, token, sender and invoice. What the archive cannot prove by itself is that an archived transfer happened; for that, open its transaction hash in an explorer or use an archive RPC. The page and the CLI say when they used the archive. Without the file, the verifier reports that the events are outside the RPC window. `node tools/archive.mjs` saves the current events; run it at least once a week.
- The payer's wallet must be able to send to a `W...` address. Anything that can build a token `transfer` can (the Stellar CLI and SDKs do today).
- An overpayment stays on the invoice and is shown as `Overpaid`; returning the difference is up to the owner.

## License

MIT
