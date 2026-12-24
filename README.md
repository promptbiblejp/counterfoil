# Counterfoil

**One deposit address per invoice, on a single Soroban contract — with books that anyone can re-check.**

Built for *Stellar Hacks: Full Orbit*. Runs on Stellar testnet.

▶ **Demo video (97 seconds):** https://promptbiblejp.github.io/counterfoil/counterfoil-demo.mp4

## Try it in a minute

No wallet, no keys, no setup. Both ways create a throwaway testnet account, deploy **your own copy** of the contract from the same Wasm as the live one, and run the whole flow against it with real testnet transactions:

- **In the browser:** <https://promptbiblejp.github.io/counterfoil/try.html> — press *Run it on testnet*.
- **From a clone** (Node.js 22.12 or newer):

  ```sh
  git clone https://github.com/promptbiblejp/counterfoil && cd counterfoil
  npm install
  npm run demo
  ```

What you see, step by step, each with its transaction link:

```
 1. ok       Create a throwaway testnet account (friendbot)
 2. ok       Deploy your own copy of the contract (same Wasm as the live one)
 3. ok       Issue invoice No. 1 for 5 XLM
 4. ok       Pay it: a plain token transfer of 5 XLM to that address
 5. ok       Send 1 XLM to the contract with no invoice number (a stray deposit)
 6. ok       Recorder: read the two transfer events from the token contract and book them
 7. REFUSED  Cheat 1: book the same transfer a second time
             contract error #4 AlreadyBooked
 8. REFUSED  Cheat 2: book 1 XLM that never arrived
             contract error #5 NotBacked
 9. REFUSED  Cheat 3: owner withdraws 6 XLM although only 5 belong to an invoice
             contract error #7 NotWithdrawable
10. REFUSED  Cheat 4: “refund” a payment that settled an invoice
             contract error #9 NotRefundable
11. ok       Refund the stray deposit — it can only go back to its sender
12. ok       Owner withdraws the 5 XLM that were booked against the invoice
13. ok       Independent check: replay the public events and compare with the contract
             BOOKS MATCH · 2 transfers, 2 bookings, head e5563078daac283b…
14. ok       Now the recorder lies: 1 more XLM arrives, and it books it under a made-up transfer
             the contract accepts it: the amount is backed by real money
15. CAUGHT   Independent check again — the lie must show up
             MISMATCH, as it should be · booking #3: no transfer event cdcd…cd:0 to this contract · 1 real deposit left unbooked

RESULT: PASS
```

Steps 7–10 are simulations the contract rejects; nothing is sent. Step 14 is the one lie the contract cannot see by itself (see *What the contract can and cannot guarantee*), and step 15 is why the public replay exists. A run from 25 December: contract [`CAL7UYBP…GBIU`](https://stellar.expert/explorer/testnet/contract/CAL7UYBPCNF3UDMEH6TYZQY5MARDPLGQ64ZZH4FBEV4FMV6AB7ZUGBIU), deployed in [`5b598751…bc3bab`](https://stellar.expert/explorer/testnet/tx/5b598751b4641f89c07f2be616bfd08f609ab87a4fead7a002639b4083bc3bab), the made-up booking in [`de685678…47cbb6`](https://stellar.expert/explorer/testnet/tx/de68567857b39646b1b50f549bc50c36eef7c1faa9db387601d1796f8f47cbb6).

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
| Rest of invoice #2 paid by a second address, after the due ledger (booked as late) | [`4e2d311c…93136a`](https://stellar.expert/explorer/testnet/tx/4e2d311c112f85976da4293974142face9fc295cd7c861e4dc7c1d4f7893136a) |
| Invoice #3 (30 XLM) paid by two different addresses | [`534f4d23…d3d201`](https://stellar.expert/explorer/testnet/tx/534f4d23b881ff540a8890b8f170ad5d74ebcaf352d55152ebf810ba0ad3d201), [`f667815f…8b4175`](https://stellar.expert/explorer/testnet/tx/f667815fd194b3041315efe2fa7c64e41cbb437f833c0175a9441a2f708b4175) |
| Invoice #4 (12 XLM) overpaid with 15 XLM | [`93e74aa6…bc3fb7`](https://stellar.expert/explorer/testnet/tx/93e74aa6f57ed105fa010c881d9c96148c94da47bf2bc901f2c96dd082bc3fb7) |
| Invoice #5 (20 USDC) paid in testnet USDC | [`f7d17c0c…8d5e1c`](https://stellar.expert/explorer/testnet/tx/f7d17c0cc91e279b3f25e5387765ec59a3db4d5e1b18bf129765154f248d5e1c) |
| Partial payment to invoice #6 (10 of 35 USDC) | [`69a834f8…60cf14`](https://stellar.expert/explorer/testnet/tx/69a834f8e8419a5f10e44474f033cfb131d2b2d80237cc3eaf328cd08260cf14) |
| Invoice #7 cancelled, then paid anyway; refunded by a third party | [`c241b049…c9c928`](https://stellar.expert/explorer/testnet/tx/c241b049f512ab70bbe942edbc428a3fcf5ded6d32511d8760ac01e0f3c9c928), [`331ba122…726fba`](https://stellar.expert/explorer/testnet/tx/331ba122821ac961c9d5c8550dd4ef43efacc17b9db222ae0464abf245726fba) |
| XLM sent to a USDC invoice (wrong token); refunded by a third party | [`46dcf6ff…2c44bc`](https://stellar.expert/explorer/testnet/tx/46dcf6ffc6e3fedf9b1393d9d9246966e9b7a972ec1732252ebe3f6e0d2c44bc), [`9e0d1abe…e91b48`](https://stellar.expert/explorer/testnet/tx/9e0d1abec9df6f644f9b8a7ae516ff62b600e774ff34654ab4b07067a7e91b48) |
| Owner withdraws 20 USDC | [`1a3a0010…a9ba72`](https://stellar.expert/explorer/testnet/tx/1a3a001000ad47cc6d48e6c6f995c688c3e60c7e74d87918ccae07dedda9ba72) |

Today the contract holds 8 invoices and 12 bookings from 5 addresses, in XLM and testnet USDC. Every address is a testnet account of the author; nobody else has paid yet.

**Invoice #8 (5 XLM, 1 XLM paid so far) is left open for you.** Its address is `WDZRVOJQYBXYLTL4UEOSO4SSZCIQWYC4F5QA5HHCZNTXCKM2EZGTQAAAAAAAAAAABBISQ`. Pay any amount to it (see *Pay an invoice* below), open the dashboard and press *Check again*: your transfer is listed as "arrived, not booked yet" as soon as the network has it. It becomes a booking the next time the recorder runs; the recorder is not running all the time.

Deposit address of invoice #1: `WDZRVOJQYBXYLTL4UEOSO4SSZCIQWYC4F5QA5HHCZNTXCKM2EZGTQAAAAAAAAAAAAF4LS`

## Run it

Needs Node.js 22.12 or newer. `npm run demo` (above) runs the whole flow on a fresh copy. To re-check the live contract's books instead:

```sh
git clone https://github.com/promptbiblejp/counterfoil
cd counterfoil
npm install
node tools/verify.mjs
```

```
contract   CDZRVOJQYBXYLTL4UEOSO4SSZCIQWYC4F5QA5HHCZNTXCKM2EZGTRDVY
deposits   12 transfer events to the contract
bookings   12 replayed (from the first booking), 12 on-chain
head       f4ca48040f22b5c58cff59f94a157528526e1cac5783315092fdb7c2be58fe15
archive    3 deposits and 3 bookings are older than the RPC keeps; read from archive.json
RESULT     MATCH — the books agree with the public transfer events
```

The dashboard is live at <https://promptbiblejp.github.io/counterfoil/>. It is a static page, so to run it yourself serve the repository root with any static server and open it:

```sh
python3 -m http.server 5179
# http://localhost:5179/
```

It shows every invoice with its deposit address and QR code, the payments booked against it, the money totals, and the result of the same independent check, recomputed in your browser. It is read-only: it holds no key and sends no transaction. Add `?contract=C...&from=<deploy ledger>` to look at another deployment; `try.html` links to your own copy that way.

### Pay an invoice

Any token transfer to the invoice's `W...` address works. With the Stellar CLI (30 or newer), paying 1 XLM toward the open invoice #8:

```sh
stellar contract invoke --id CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC \
  --source <you> --network testnet --send=yes -- \
  transfer --from <you> \
  --to WDZRVOJQYBXYLTL4UEOSO4SSZCIQWYC4F5QA5HHCZNTXCKM2EZGTQAAAAAAAAAAABBISQ \
  --amount 10000000
```

`<you>` is any testnet identity (`stellar keys generate me --network testnet --fund` makes one). `CDLZ…CYSC` is the testnet contract of native XLM; testnet USDC is `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA`. Run `node tools/verify.mjs` afterwards: the payment shows up as `pending` until the recorder books it.

### Deploy your own

Needs the Stellar CLI (30 or newer) and Rust with the `wasm32v1-none` target.

```sh
cargo test                      # 39 contract tests, incl. 400 random steps that must keep the books equal to the money
npm test                        # 38 tests of the verifier and the tools, incl. a lying recorder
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
- `tools/flow.mjs` — the self-serve run on a fresh copy of the contract. `tools/demo.mjs` runs it in a terminal, `try.html` in the browser.
- `archive.json` — a saved copy of the events, for when the RPC has dropped them. `tools/archive.mjs` refreshes it.
- `index.html`, `try.html`, `web/` — the dashboard and the self-serve page.

Hash chain step, identical in Rust and JavaScript:

```
head' = SHA-256( head | tx_hash | event_index (u32 BE) | ledger (u32 BE)
                 | invoice_id (u64 BE) | amount (i128 BE) | XDR(token) | XDR(from) )
```

## What the contract can and cannot guarantee

- The recorder decides *which* real deposit goes to *which* invoice; the contract cannot read events, so it cannot check that part itself. That is what the verifier is for: a wrong booking is public and provable, and the total can never exceed the money that actually arrived. `npm run demo` and `try.html` show exactly this case: a booking under a made-up transfer passes the contract and turns the check red.
- The public testnet RPC keeps about seven days of events. Older ones are read from `archive.json`, a copy saved in this repository, so the replay still starts at the first booking. An altered booking in the archive cannot pass: the hash chain over the bookings has to end at the head stored in the contract, and each booking commits to its transfer's transaction hash, amount, token, sender and invoice. What the archive cannot prove by itself is that an archived transfer happened; for that, open its transaction hash in an explorer or use an archive RPC. The page and the CLI say when they used the archive. Without the file, the verifier reports that the events are outside the RPC window. `node tools/archive.mjs` saves the current events; run it at least once a week.
- One `getEvents` call on the public RPC scans only about 10,000 ledgers (some 14 hours) and can return an empty page with a cursor. Until 24 December the tools stopped at the first short page, so a payment made later than that after the oldest kept ledger was not seen by the recorder, the verifier or the page. It showed up when more invoices were paid on testnet. The tools now follow the cursor to the latest ledger, and two tests cover it.
- `try.html` and `npm run demo` use a throwaway key that plays owner, recorder and payer at once, on a private copy of the contract. That shows the rules, not a real merchant with a separate recorder; the live contract above has separate owner, recorder and payer accounts.
- The payer's wallet must be able to send to a `W...` address. Anything that can build a token `transfer` can (the Stellar CLI and SDKs do today).
- An overpayment stays on the invoice and is shown as `Overpaid`; returning the difference is up to the owner.

## License

MIT
